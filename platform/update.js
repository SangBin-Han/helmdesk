'use strict';
// 새 버전 알림과 업데이트 (AP-94, D307 1번: 3-A, 4-A, 5-A, 6-A, 7-A).
// 서버는 사용자의 기존 git 자격 증명으로 `git fetch`만 한다. 토큰을 읽거나 저장하지 않는다.
// 원격 주소는 platform/config.json의 updateRemote에 고정한다. 값이 없거나 origin과 다르면 확인하지 않는다.
// 업데이트는 화면에 보인 커밋(40자 16진수)으로만 `git merge --ff-only`를 실행한다. 새 서버는 자동 재시작(AP-66)이 켠다.
// 판정 함수는 순수 함수다. git과 파일을 읽는 부분은 createUpdater()에 모았고, 시험은 run(가짜 git)을 넣는다.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAIN = 'main';
const SHA_RE = /^[0-9a-f]{40}$/;
const FETCH_MS = 30000;            // 3-A: fetch 시간 제한
const READ_MS = 5000;              // 읽기 전용 git 호출의 시간 제한
const CHECK_EVERY_MS = 6 * 3600000; // 5-A: 6시간마다
const CHANGELOG_MAX = 20000;       // 보안 5번: 팝업에 넣는 CHANGELOG 글자 수 상한
const ENTRY_MAX = 30;              // 팝업에 넣는 버전 수 상한
const FILES_MAX = 300;             // 확인 창에 넣는 파일 수 상한
const ERR_MAX = 300;               // 페이지에 보이는 git 오류 글자 수 상한
const APPLY_GAP_MS = 60000;        // 보안 6번: 같은 요청을 짧은 시간에 두 번 실행하지 않는다
const SEEN_FILE = '.update-seen.json'; // reports/.*는 git에 올라가지 않는다
const LAST_FILE = '.update-last.json';

// ---- 버전과 CHANGELOG ----
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
function parseVersion(v) {
  const m = VERSION_RE.exec(String(v || '').trim());
  return m ? m.slice(1).map(Number) : null;
}
function cmpVersion(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
// `## [x.y.z] - 날짜` 제목마다 항목 하나. version.js의 readVersion처럼 `## x.y.z`도 읽는다.
const HEAD_RE = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?(?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/;
function changelogEntries(text) {
  const out = [];
  let cur = null;
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    const m = HEAD_RE.exec(line);
    if (m) { cur = { version: m[1], date: m[2] || '', body: [] }; out.push(cur); continue; }
    if (/^##\s/.test(line)) { cur = null; continue; }
    if (cur) cur.body.push(line);
  }
  return out.map(e => ({ version: e.version, date: e.date, body: e.body.join('\n').trim() }));
}
const topVersion = text => (changelogEntries(text)[0] || {}).version || '';
// 4-A: 내 버전보다 높은 원격 버전들(높은 것부터). 내 버전을 읽지 못하면 null(모름).
// 본문 전체를 CHANGELOG_MAX 글자에서 자른다. 글자로만 쓰고 HTML로 해석하지 않는 것은 페이지가 지킨다.
function newerEntries(remoteText, localVersion) {
  if (!parseVersion(localVersion)) return null;
  const list = changelogEntries(remoteText).filter(e => cmpVersion(e.version, localVersion) === 1);
  list.sort((a, b) => cmpVersion(b.version, a.version));
  let left = CHANGELOG_MAX;
  return list.slice(0, ENTRY_MAX).map(e => {
    const body = e.body.slice(0, Math.max(0, left));
    left -= body.length;
    return { version: e.version, date: e.date, body, cut: body.length < e.body.length };
  });
}

// ---- 원격 주소 (보안 2번) ----
// 허용 형식: https://host/path, ssh://[user@]host/path, git@host:path, file:///path(로컬 거울 저장소와 시험용).
// https 주소에 사용자 이름이나 비밀번호가 있으면 거절한다. ssh의 사용자 이름(git@)은 자격 증명이 아니므로 받는다.
function remoteKind(url) {
  const u = String(url || '').trim();
  if (!u || /[\s\0]/.test(u) || u.startsWith('-')) return null;
  if (/^https:\/\//i.test(u)) return /^https:\/\/[^/]*@/i.test(u) ? null : 'https';
  if (/^ssh:\/\//i.test(u)) return /^ssh:\/\/[^/]*:[^/]*@/i.test(u) ? null : 'ssh';
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/]/.test(u)) return 'ssh';
  if (/^file:\/\/\//i.test(u)) return 'file';
  return null;
}
const normRemote = u => String(u || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
const sameRemote = (a, b) => !!a && !!b && normRemote(a) === normRemote(b);

// ---- git 실행 (보안 7·8번) ----
// 셸 없이 인자 배열로 실행한다. 입력 요청을 띄우지 않는다: 터미널 입력, Git Credential Manager 창, askpass, ssh 비밀번호.
const TRACE_ENV_RE = /^(GIT_TRACE|GIT_CURL_VERBOSE$)/; // GIT_TRACE, GIT_TRACE_CURL, GIT_TRACE_PACKET, GIT_TRACE2_* 등
function gitEnv(base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; // 다른 저장소를 가리키지 않게 한다
  // 추적 출력은 요청 머리글(Authorization 포함)을 stderr에 적는다. 사용자가 켜 두었어도 끈다.
  // Windows의 환경 변수 이름은 대소문자를 가리지 않으므로 이름을 대문자로 비교한다.
  for (const k of Object.keys(env)) if (TRACE_ENV_RE.test(k.toUpperCase())) delete env[k];
  return env;
}
// 자격 증명을 지운다: URL 안의 user:pass@, 흔한 토큰 꼴. 그리고 길이를 자른다.
function scrub(text) {
  return String(text || '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, '$1')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[지움]')
    .replace(/\s+/g, ' ').trim().slice(0, ERR_MAX);
}
// 사람과 AI에게 보일 origin 주소를 만든다(INSTALL 6단계, AP-109). 주소의 자격 증명은 지우고, 지웠는지를 알린다.
// https와 그 밖의 주소는 user[:pass]@를 모두 지운다. 비밀번호에 @가 있을 수 있으므로 호스트 앞 마지막 @까지 지운다. ssh는 비밀번호가 있을 때만 지운다(git@ 같은 이름은 자격 증명이 아니다).
function safeOrigin(url) {
  const u = String(url || '').trim();
  let credentials = false;
  let shown = /^ssh:\/\//i.test(u)
    ? u.replace(/^(ssh:\/\/)[^/]*:[^/]*@/i, (m, a) => { credentials = true; return a; })
    : u.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, (m, a) => { credentials = true; return a; });
  shown = shown.replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, () => { credentials = true; return '[지움]'; });
  return { url: shown, credentials };
}
// readOnly: --no-optional-locks로 index.lock을 잡지 않는다. protocols: fetch에서 허용할 전송 방식(나머지는 막는다).
function runGit(root, args, { timeout = READ_MS, readOnly = true, protocols = null, maxBytes = 2 << 20 } = {}) {
  const pre = readOnly ? ['--no-optional-locks'] : [];
  const proto = protocols ? ['-c', 'protocol.allow=never', ...protocols.flatMap(p => ['-c', `protocol.${p}.allow=always`])] : [];
  return new Promise(resolve => {
    let out = '', err = '', size = 0, done = false, timedOut = false;
    let child;
    try { child = spawn('git', [...pre, ...proto, '-C', root, ...args], { shell: false, windowsHide: true, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, code: null, out: '', err: scrub(e.message) }); return; }
    const finish = code => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: code === 0 && !timedOut, code, out, err: timedOut ? '시간 제한을 넘었습니다.' : scrub(err), timedOut }); };
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* 이미 끝났다. */ } finish(null); }, timeout);
    child.stdout.on('data', d => { size += d.length; if (size <= maxBytes) out += d; else if (!timedOut) { try { child.kill(); } catch { /* */ } } });
    child.stderr.on('data', d => { if (err.length < 4000) err += d; });
    child.on('error', e => { err += e.message; finish(null); });
    child.on('close', code => finish(size > maxBytes ? null : code));
  });
}

// ---- 바뀌는 파일 (6-A, 보안 4번) ----
// AI가 따르는 지시 파일은 따로 묶는다: harness/, 설치할 때 AI가 읽는 INSTALL.md와 README.md,
// 결정 템플릿, 그리고 어느 폴더에 있든 AI 도구가 스스로 읽는 지시 파일(CLAUDE.md, AGENTS.md 등)과
// MCP 서버(실행 명령)를 정하는 설정 파일(.mcp.json, .vscode/mcp.json).
// Windows 파일 시스템은 대소문자를 가리지 않으므로(.Claude/도 Claude Code가 읽는다) 모두 소문자로 비교한다(AP-109).
const AI_DIRS = ['harness/', '.claude/', '.codex/', '.agents/', '.gemini/', '.cursor/', '.windsurf/'];
const AI_ROOT_FILES = new Set(['install.md', 'readme.md', 'decisions/_template.md', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md', '.vscode/mcp.json']);
const AI_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agent.md', 'gemini.md', '.mcp.json']);
function isAiInstruction(f) {
  const l = String(f).toLowerCase();
  if (AI_DIRS.some(d => l.startsWith(d)) || AI_ROOT_FILES.has(l)) return true;
  const parts = l.split('/');
  return parts.some(p => p.startsWith('.') && AI_DIRS.includes(p + '/')) || AI_NAMES.has(parts[parts.length - 1]);
}
function groupFiles(list) {
  const files = [...new Set(list)].filter(Boolean);
  const harness = files.filter(isAiInstruction);
  const other = files.filter(f => !isAiInstruction(f));
  return { harness: harness.slice(0, FILES_MAX), other: other.slice(0, FILES_MAX), total: files.length };
}

// ---- 업데이트를 막는 경우 ----
// x의 값이 null이면 모르는 것이고, 모르면 막는다. 문구는 페이지에 그대로 보인다.
function blockers(x) {
  const out = [];
  if (x.branch === null && !x.detached) out.push('git 브랜치를 읽지 못해 업데이트하지 않습니다.');
  else if (x.detached || x.branch !== MAIN) out.push(`main이 아닌 브랜치(${x.detached ? '브랜치 없음' : x.branch})에 있어 업데이트하지 않습니다.`);
  if (x.gitOp === null) out.push('진행 중인 git 작업이 있는지 읽지 못했습니다.');
  else if (x.gitOp) out.push(`진행 중인 git ${x.gitOp}이 있어 업데이트하지 않습니다.`);
  if (x.lock === null) out.push('.git/index.lock을 확인하지 못했습니다.');
  else if (x.lock) out.push('.git/index.lock이 있어 업데이트하지 않습니다. 다른 git 명령이 끝났는지 확인하세요.');
  if (x.dirty === null) out.push('바뀐 파일을 확인하지 못했습니다.');
  else if (x.dirty.length) out.push(`바뀐 파일이 있어 업데이트하지 않았습니다: ${x.dirty.slice(0, 5).join(', ')}${x.dirty.length > 5 ? ` 외 ${x.dirty.length - 5}개` : ''}. 변경을 커밋하거나 되돌린 뒤 다시 누르세요.`);
  if (x.ff === null) out.push('fast-forward가 되는지 확인하지 못했습니다.');
  else if (!x.ff) out.push('이 사본에 원격에 없는 커밋이 있어 자동으로 합칠 수 없습니다.');
  if (x.overwrite === null) out.push('새 버전이 덮어쓸 파일을 확인하지 못했습니다.');
  else if (x.overwrite.length) out.push(`새 버전이 ${x.overwrite.slice(0, 5).join(', ')}${x.overwrite.length > 5 ? ` 외 ${x.overwrite.length - 5}개` : ''}을 덮어씁니다. 파일을 옮긴 뒤 다시 누르세요.`);
  if (x.remoteOk === false) out.push(x.remoteError || '원격 주소가 바뀌어 업데이트하지 않습니다.');
  if (x.failedBefore) out.push('이 버전은 이 PC에서 켜지지 않았습니다. 고친 버전을 기다리세요.');
  if (typeof x.safety?.safe!=='boolean' || (!x.safety.safe && !Array.isArray(x.safety.reasons))) out.push('워커와 팀장 상태를 확인하지 못했습니다.');
  else if (!x.safety.safe) out.push(`${x.safety.reasons.join(' · ')}. 작업이 끝나면 다시 누르세요.`);
  if (x.busy) out.push('서버가 재시작을 준비 중입니다. 잠시 뒤 다시 누르세요.');
  return out;
}

// 7-A: 새 버전이 켜지지 않았을 때 보일 되돌리기 명령. 이 기능으로 업데이트한 커밋이 실패했을 때만 만든다.
function resetHint(last, failedCommit, root) {
  if (!last || !SHA_RE.test(last.from || '') || !SHA_RE.test(last.to || '') || last.to !== failedCommit) return null;
  return { from: last.from.slice(0, 7), command: `git -C "${root}" reset --keep ${last.from}` };
}

function readJson(p) { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } }
function writeJson(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const tmp = `${p}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, p); }

// config.json의 updateCheck(on/off)와 updateRemote. 값을 읽지 못하면 꺼짐으로 보지 않고 "설정 없음"으로 본다.
function readSettings(root) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'platform', 'config.json'), 'utf8')); } catch { cfg = null; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { mode: 'on', remote: '' };
  return { mode: cfg.updateCheck === 'off' ? 'off' : 'on', remote: typeof cfg.updateRemote === 'string' ? cfg.updateRemote.trim() : '' };
}

// ---- 서버가 쓰는 확인·업데이트 ----
// opts.root(): 코드 폴더(versionMod.watchRoot()). opts.dataRoot: reports/가 있는 폴더.
// opts.safety(fresh): restart-safety 결과({safe, reasons}) 또는 null. opts.failed(): restart-failed 기록. opts.busy(): 자동 재시작 진행 중인가.
// opts.run: 시험용 git. opts.enabled: false면 아무것도 하지 않는다(로컬 프로필, git이 없는 사본).
function createUpdater(opts) {
  const run = opts.run || runGit;
  const now = opts.now || Date.now;
  const st = { checking: false, applying: false, checkedAt: null, error: '', remoteHead: '', local: '', entries: [], files: null, lastApplyAt: 0 };
  const root = () => opts.root();
  const seenPath = () => path.join(opts.dataRoot, 'reports', SEEN_FILE);
  const lastPath = () => path.join(opts.dataRoot, 'reports', LAST_FILE);

  async function remoteCheck(settings) {
    const kind = remoteKind(settings.remote);
    if (!settings.remote) return { error: '원격 주소가 설정되지 않아 확인하지 않습니다. 설치 절차의 updateRemote 설정을 확인하세요.' };
    if (!kind) return { error: '설정한 원격 주소 형식이 틀렸거나 자격 증명이 들어 있어 확인하지 않습니다.' };
    const r = await run(root(), ['remote', 'get-url', 'origin']);
    if (!r.ok) return { error: `origin 주소를 읽지 못했습니다. ${r.err}`.trim() };
    if (!sameRemote(r.out.trim(), settings.remote)) return { error: '원격 주소가 바뀌어 확인하지 않습니다.', remoteOk: false };
    return { kind };
  }

  // 3-A: fetch 뒤 origin/main의 CHANGELOG를 읽어 내 버전보다 높은 버전을 센다.
  async function check() {
    if (opts.enabled === false) return status();
    // 업데이트 중에는 확인하지 않는다: fetch가 merge와 함께 돌면 끝난 뒤 숫자가 맞지 않을 수 있다.
    if (st.checking || st.applying) return status();
    st.checking = true;
    try {
      const settings = readSettings(root());
      st.error = ''; st.remoteHead = ''; st.entries = []; st.files = null;
      if (settings.mode === 'off') return status();
      const rc = await remoteCheck(settings);
      if (rc.error) { st.error = rc.error; return status(); }
      // 계획 "업데이트를 막는 경우": main이 아닌 브랜치(개발 PC의 작업 상태)에서는 확인도 팝업도 하지 않는다.
      const br = await run(root(), ['symbolic-ref', '--short', '-q', 'HEAD']);
      if (!br.ok || br.out.trim() !== MAIN) { st.error = `main이 아닌 브랜치(${br.ok && br.out.trim() ? br.out.trim() : '브랜치 없음'})에 있어 확인하지 않습니다.`; return status(); }
      const f = await run(root(), ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/${MAIN}:refs/remotes/origin/${MAIN}`], { timeout: FETCH_MS, readOnly: false, protocols: [rc.kind] });
      if (!f.ok) { st.error = `새 버전을 확인하지 못했습니다. ${f.err || 'git fetch 실패'}`.trim(); return status(); }
      const h = await run(root(), ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${MAIN}^{commit}`]);
      const head = h.out.trim();
      if (!h.ok || !SHA_RE.test(head)) { st.error = 'origin/main 커밋을 읽지 못했습니다.'; return status(); }
      const mine = await run(root(), ['show', `HEAD:CHANGELOG.md`]);
      const theirs = await run(root(), ['show', `${head}:CHANGELOG.md`], { maxBytes: 1 << 20 });
      const local = mine.ok ? topVersion(mine.out) : '';
      if (!theirs.ok) { st.error = '원격 CHANGELOG.md를 읽지 못했습니다.'; return status(); }
      const entries = newerEntries(theirs.out, local);
      if (entries === null) { st.error = '이 PC의 버전을 읽지 못했습니다.'; return status(); }
      let files = null;
      if (entries.length) {
        const d = await run(root(), ['diff', '--no-renames', '--name-only', '-z', 'HEAD', head, '--']);
        files = d.ok ? groupFiles(d.out.split('\0')) : null;
      }
      Object.assign(st, { remoteHead: head, local, entries, files });
      return status();
    } finally { st.checkedAt = new Date(now()).toISOString(); st.checking = false; }
  }

  // 지금 이 사본의 상태를 읽는다. 업데이트 버튼을 켜기 전과 실행 직전에 부른다.
  async function localState(target, fresh) {
    const r = root();
    const x = { branch: null, detached: false, gitOp: null, lock: null, dirty: null, ff: null, overwrite: null, remoteOk: true, failedBefore: false, safety: null, busy: false };
    const sym = await run(r, ['symbolic-ref', '--short', '-q', 'HEAD']);
    if (sym.ok && sym.out.trim()) x.branch = sym.out.trim();
    else { const hd = await run(r, ['rev-parse', '--verify', '-q', 'HEAD']); if (hd.ok) x.detached = true; }
    const gd = await run(r, ['rev-parse', '--git-dir']);
    if (gd.ok && gd.out.trim()) {
      const dir = path.resolve(r, gd.out.trim());
      const ops = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];
      const hit = ops.find(([n]) => fs.existsSync(path.join(dir, n)));
      x.gitOp = hit ? hit[1] : '';
      x.lock = fs.existsSync(path.join(dir, 'index.lock'));
    }
    const s = await run(r, ['status', '--porcelain', '-z', '--untracked-files=no']);
    if (s.ok) x.dirty = s.out.split('\0').filter(e => e.length > 3).map(e => e.slice(3));
    const ff = await run(r, ['merge-base', '--is-ancestor', 'HEAD', target]);
    x.ff = ff.code === 0 ? true : ff.code === 1 ? false : null;
    // git은 무시 목록의 파일을 경고 없이 덮어쓴다. 새 버전이 더하는 파일이 이미 디스크에 있는지 본다.
    // --no-renames: 이름만 바꾼 파일은 기본으로 R(이름 바꿈)로 나와 A 목록에서 빠진다.
    const add = await run(r, ['diff', '--no-renames', '--name-only', '-z', '--diff-filter=A', 'HEAD', target, '--']);
    if (add.ok) x.overwrite = add.out.split('\0').filter(Boolean).filter(f => { try { fs.lstatSync(path.join(r, f)); return true; } catch { return false; } });
    const settings = readSettings(r);
    const rc = await remoteCheck(settings);
    x.remoteOk = !rc.error;
    x.remoteError = rc.error || '';
    const failed = opts.failed ? opts.failed() : null;
    x.failedBefore = !!(failed && failed.commit === target);
    try { x.safety = await opts.safety(fresh); } catch { x.safety = null; }
    x.busy = !!(opts.busy && opts.busy());
    return x;
  }

  function status() {
    const settings = opts.enabled === false ? { mode: 'off', remote: '' } : readSettings(root());
    const seen = readJson(seenPath());
    const latest = st.entries.length ? st.entries[0].version : '';
    return {
      enabled: opts.enabled !== false, mode: settings.mode, pinned: !!settings.remote,
      checking: st.checking, applying: st.applying, checkedAt: st.checkedAt, error: st.error,
      local: st.local, count: st.entries.length, latest, commit: st.entries.length ? st.remoteHead : '',
      entries: st.entries, files: st.files,
      popup: !!latest && !(seen && seen.version === latest),
    };
  }

  // 업데이트 창을 열 때 부른다: 상태와 막는 이유.
  async function view() {
    const out = status();
    if (!out.commit) return out;
    out.blocks = blockers(await localState(out.commit, false));
    return out;
  }

  function markSeen(version) {
    if (!parseVersion(version)) return [400, { error: '버전 형식이 틀립니다.' }];
    writeJson(seenPath(), { version, at: new Date(now()).toISOString() });
    return [200, { ok: true }];
  }

  // 6-A: 화면에 보인 커밋으로만 fast-forward한다.
  async function apply(commit, finish) {
    if (opts.enabled === false) return [403, { error: '이 사본에서는 업데이트할 수 없습니다.' }];
    if (typeof commit !== 'string' || !SHA_RE.test(commit)) return [400, { error: '커밋 번호 형식이 틀립니다.' }];
    if (st.applying || st.checking) return [409, { error: '이미 확인하거나 업데이트하는 중입니다.' }];
    if (now() - st.lastApplyAt < APPLY_GAP_MS) return [429, { error: '방금 업데이트를 실행했습니다. 잠시 뒤 다시 누르세요.' }];
    if (!st.remoteHead || commit !== st.remoteHead || !st.entries.length) return [409, { error: '화면에 보인 버전이 지금 확인한 버전과 다릅니다. 다시 확인하세요.' }];
    st.applying = true;
    try {
      const r = root();
      const x = await localState(commit, true);
      const list = blockers(x);
      if (list.length) return [409, { error: '업데이트하지 않았습니다.', blocks: list }];
      const from = await run(r, ['rev-parse', '--verify', 'HEAD']);
      if (!from.ok || !SHA_RE.test(from.out.trim())) return [409, { error: '지금 커밋을 읽지 못했습니다.' }];
      // HEAD may have waited behind another job. Sample again, then dispatch in this turn.
      let safety;
      try { safety=await opts.safety(true); } catch { safety=null; }
      const at=now();
      if(safety?.safe!==true || opts.busy?.() || opts.failed?.()?.commit===commit ||
         root()!==r || st.remoteHead!==commit || !st.entries.length || st.checking || !st.applying)
        return [409,{error:'업데이트 직전 작업 상태나 대상이 바뀌었습니다.'}];
      const denied=[503,{error:'업데이트 권한이나 백업을 확인하지 못했습니다.'}];
      try { if(finish(r,commit)!==true) return denied; } catch { return denied; }
      st.lastApplyAt = at;
      const m = await run(r, ['merge', '--ff-only', '--no-edit', commit], { readOnly: false, timeout: FETCH_MS });
      if (!m.ok) return [409, { error: `업데이트하지 못했습니다. ${m.err}`.trim() }];
      const to = await run(r, ['rev-parse', '--verify', 'HEAD']);
      if (to.out.trim() !== commit) return [409, { error: '업데이트 뒤 커밋이 예상과 다릅니다. git 상태를 확인하세요.' }];
      try { writeJson(lastPath(), { at: new Date(now()).toISOString(), from: from.out.trim(), to: commit }); } catch { /* 기록 실패는 업데이트를 막지 않는다. */ }
      st.entries = []; st.files = null; st.remoteHead = '';
      return [200, { ok: true, from: from.out.trim().slice(0, 7), to: commit.slice(0, 7) }];
    } finally { st.applying = false; }
  }

  const lastUpdate = () => readJson(lastPath());
  return { check, status, view, apply, markSeen, lastUpdate, state: st };
}

module.exports = {
  createUpdater, isAiInstruction, parseVersion, cmpVersion, changelogEntries, topVersion, newerEntries, remoteKind, sameRemote, scrub, safeOrigin, gitEnv,
  runGit, groupFiles, blockers, resetHint, readSettings, SHA_RE, CHECK_EVERY_MS, CHANGELOG_MAX, FETCH_MS, MAIN,
};

// node platform/update.js origin: origin 주소를 자격 증명을 지우고 보인다(INSTALL 6단계 1번, AP-109).
// 자격 증명이 있었으면 그 사실을 적고 종료 코드 2로 끝난다. 지우기 전 주소는 어디에도 적지 않는다.
if (require.main === module && process.argv[2] === 'origin') {
  const root = require('node:path').resolve(__dirname, '..');
  runGit(root, ['remote', 'get-url', 'origin']).then(r => {
    if (!r.ok) { console.error('origin 주소를 읽지 못했습니다.'); process.exitCode = 1; return; }
    const o = safeOrigin(r.out);
    console.log(o.url);
    if (o.credentials) { console.log('주소에 사용자 이름이나 토큰이 들어 있어 지웠습니다. 멈추고 사람에게 알리세요.'); process.exitCode = 2; }
  });
}
