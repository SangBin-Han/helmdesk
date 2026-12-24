'use strict';
// AP-94: 새 버전 알림과 업데이트. 실행: node --test platform/test/update.test.js
// 앞부분은 순수 함수, 뒷부분은 임시 bare 원격 저장소와 임시 clone으로 확인 → 업데이트를 실제 git으로 실행한다.
// 실제 origin, 메인 checkout, 4517 서버에는 아무것도 하지 않는다.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const u = require('../update');
const { isolatedEnv } = require('./helpers/isolated-env');

const log = (...vs) => ['# 변경 기록', '', ...vs.map(v => `## [${v}] - 2026-12-18\n\n### Fixed\n- fix ${v} (AP-1, #1)\n`)].join('\n');

test('버전 비교와 CHANGELOG 항목', () => {
  assert.equal(u.cmpVersion('0.10.0', '0.9.9'), 1);
  assert.equal(u.cmpVersion('0.2.0', '0.2.0'), 0);
  assert.equal(u.cmpVersion('x', '0.2.0'), null);
  const e = u.changelogEntries(log('0.3.0', '0.2.1', '0.2.0'));
  assert.deepEqual(e.map(x => x.version), ['0.3.0', '0.2.1', '0.2.0']);
  assert.match(e[0].body, /fix 0\.3\.0/);
  assert.equal(u.topVersion('## 1.2.3\n'), '1.2.3');
});

test('내 버전보다 높은 버전만 센다', () => {
  assert.equal(u.newerEntries(log('0.2.0'), '0.2.0').length, 0, '같은 버전');
  assert.equal(u.newerEntries('# 제목 없음\n', '0.2.0').length, 0, '제목 0개');
  assert.deepEqual(u.newerEntries(log('0.4.0', '0.3.0', '0.2.0'), '0.2.0').map(x => x.version), ['0.4.0', '0.3.0'], '여러 버전');
  // 내 버전이 원격 CHANGELOG에 없어도(번호가 바뀐 경우) 높은 것만 센다.
  assert.deepEqual(u.newerEntries(log('0.4.0', '0.2.0'), '0.3.0').map(x => x.version), ['0.4.0']);
  assert.equal(u.newerEntries(log('0.4.0'), ''), null, '내 버전을 모르면 null');
  assert.equal(u.newerEntries('## [abc]\n## [1.0]\n', '0.1.0').length, 0, '형식이 틀린 제목');
});

test('CHANGELOG 본문은 길이를 자른다', () => {
  const big = `## [0.3.0] - 2026-12-18\n\n${'가'.repeat(30000)}\n## [0.2.0] - 2026-12-18\n`;
  const e = u.newerEntries(big, '0.2.0');
  assert.equal(e[0].body.length, u.CHANGELOG_MAX);
  assert.equal(e[0].cut, true);
});

test('원격 주소: 자격 증명과 낯선 형식을 거절한다', () => {
  assert.equal(u.remoteKind('https://github.com/o/r.git'), 'https');
  assert.equal(u.remoteKind('git@github.com:o/r.git'), 'ssh');
  assert.equal(u.remoteKind('ssh://git@github.com/o/r.git'), 'ssh');
  assert.equal(u.remoteKind('file:///D:/x/r.git'), 'file');
  for (const bad of ['https://user:pw@github.com/o/r', 'https://tok@github.com/o/r', 'ext::sh -c x', '-uhack', 'http://github.com/o/r', '/local/path', 'ssh://u:p@h/r', ''])
    assert.equal(u.remoteKind(bad), null, bad);
  assert.equal(u.sameRemote('https://github.com/O/r.git', 'https://github.com/o/r'), true);
  assert.equal(u.sameRemote('https://github.com/o/r', 'https://github.com/o/r2'), false);
});

test('오류 문구에서 자격 증명을 지운다', () => {
  const s = u.scrub('fatal: unable to access https://x-access-token:ghp_abcdefghijklmnop1234@github.com/o/r.git/ and github_pat_ABCDEFGHIJKL_123');
  assert.doesNotMatch(s, /ghp_|github_pat_|x-access-token/);
  assert.match(s, /https:\/\/github\.com/);
  assert.ok(u.scrub('a'.repeat(1000)).length <= 300);
});

test('git 환경은 입력 요청을 막는다', () => {
  const env = u.gitEnv({ GIT_DIR: '/x', PATH: 'p' });
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GCM_INTERACTIVE, 'never');
  assert.match(env.GIT_SSH_COMMAND, /BatchMode=yes/);
  assert.equal(env.GIT_DIR, undefined);
});

test('git 환경에서 추적 출력 변수를 지운다(대소문자 무관)', () => {
  const env = u.gitEnv({ GIT_TRACE: '1', GIT_TRACE_CURL: '1', GIT_TRACE_PACKET: '1', GIT_TRACE2_EVENT: '/tmp/x', git_curl_verbose: '1', GIT_TRACE_SETUP: '1', PATH: 'p', GIT_TERMINAL_PROMPT: '1' });
  for (const k of ['GIT_TRACE', 'GIT_TRACE_CURL', 'GIT_TRACE_PACKET', 'GIT_TRACE2_EVENT', 'git_curl_verbose', 'GIT_TRACE_SETUP']) assert.equal(env[k], undefined, k);
  assert.equal(env.PATH, 'p');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

test('harness/ 파일을 따로 묶는다', () => {
  const g = u.groupFiles(['harness/pm.md', 'platform/server.js', 'harness/worker.md', '', 'CHANGELOG.md']);
  assert.deepEqual(g.harness, ['harness/pm.md', 'harness/worker.md']);
  assert.deepEqual(g.other, ['platform/server.js', 'CHANGELOG.md']);
  assert.equal(g.total, 4);
});

test('harness/ 밖의 AI 지시 파일도 같은 묶음에 넣는다', () => {
  const ai = ['INSTALL.md', 'README.md', 'CLAUDE.md', 'AGENTS.md', 'platform/CLAUDE.md', 'x/agents.md', 'GEMINI.md', '.claude/settings.json', 'platform/.claude/commands/a.md', '.codex/config.toml', '.github/copilot-instructions.md', '.cursorrules', 'decisions/_template.md'];
  const plain = ['platform/server.js', 'CHANGELOG.md', 'platform/FEATURE-MAP.md', 'start.sh', 'docs/harness/x.md', 'platform/INSTALL.md'];
  for (const f of ai) assert.equal(u.isAiInstruction(f), true, f);
  for (const f of plain) assert.equal(u.isAiInstruction(f), false, f);
  const g = u.groupFiles(['platform/server.js', 'INSTALL.md', 'harness/pm.md', 'AGENTS.md']);
  assert.deepEqual(g.harness, ['INSTALL.md', 'harness/pm.md', 'AGENTS.md']);
  assert.deepEqual(g.other, ['platform/server.js']);
});

test('MCP 설정 파일도 AI 지시 파일로 묶는다 (AP-109)', () => {
  for (const f of ['.mcp.json', 'platform/.mcp.json', '.vscode/mcp.json']) assert.equal(u.isAiInstruction(f), true, f);
  for (const f of ['mcp.json', 'platform/mcp.json', '.vscode/settings.json', 'platform/.vscode/mcp.json']) assert.equal(u.isAiInstruction(f), false, f);
});

test('폴더와 루트 파일 이름을 대소문자 없이 비교한다 (AP-109)', () => {
  const ai = ['.Claude/settings.json', '.CLAUDE/commands/a.md', 'platform/.Codex/config.toml', 'Harness/pm.md', 'Install.md', 'readme.md', 'Decisions/_Template.md', '.CursorRules', '.GitHub/Copilot-Instructions.md', '.MCP.json', '.VSCode/MCP.json', 'x/Claude.MD'];
  const plain = ['Platform/Server.js', 'changelog.md', 'platform/Install.md', 'docs/Harness/x.md'];
  for (const f of ai) assert.equal(u.isAiInstruction(f), true, f);
  for (const f of plain) assert.equal(u.isAiInstruction(f), false, f);
});

test('origin 주소는 자격 증명을 지우고 보인다 (AP-109)', () => {
  const tok = 'ghp_' + 'A'.repeat(36);
  const cases = [
    ['https://github.com/o/r.git', 'https://github.com/o/r.git', false],
    ['https://x-access-token:' + tok + '@github.com/o/r.git', 'https://github.com/o/r.git', true],
    ['https://name@github.com/o/r.git', 'https://github.com/o/r.git', true],
    ['HTTPS://n:p@host/r', 'HTTPS://host/r', true],
    ['ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r.git', false],
    ['ssh://git:secret@host/r', 'ssh://host/r', true],
    ['https://u:secret@ss@host/r', 'https://host/r', true],
    ['ssh://u:secret@ss@host/r', 'ssh://host/r', true],
    ['ssh://git@host:22/r', 'ssh://git@host:22/r', false],
    ['git@github.com:o/r.git', 'git@github.com:o/r.git', false],
    ['file:///tmp/r.git', 'file:///tmp/r.git', false],
    ['https://github.com/o/' + tok + '.git', 'https://github.com/o/[지움].git', true],
    ['  https://github.com/o/r.git\n', 'https://github.com/o/r.git', false],
  ];
  for (const [inp, url, credentials] of cases) {
    const o = u.safeOrigin(inp);
    assert.deepEqual(o, { url, credentials }, inp);
    assert.ok(!o.url.includes(tok) && !o.url.includes('secret'), inp);
  }
});

test('node update.js origin은 토큰을 출력하지 않는다 (AP-109)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap109-'));
  try {
    fs.mkdirSync(path.join(dir, 'platform'));
    fs.copyFileSync(path.join(__dirname, '..', 'update.js'), path.join(dir, 'platform', 'update.js'));
    // 이 PC의 전역·시스템 git 설정(insteadOf 등)이 결과를 바꾸지 않게 한다.
    const empty = path.join(dir, 'empty.gitconfig');
    fs.writeFileSync(empty, '');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env });
    assert.equal(git('init', '-q').status, 0);
    const tok = 'ghp_' + 'B'.repeat(36);
    const run = () => spawnSync(process.execPath, [path.join(dir, 'platform', 'update.js'), 'origin'], { encoding: 'utf8', env });
    git('remote', 'add', 'origin', 'https://x-access-token:' + tok + '@github.com/o/r.git');
    let r = run();
    assert.equal(r.status, 2);
    assert.ok(!(r.stdout + r.stderr).includes(tok));
    assert.ok(!(r.stdout + r.stderr).includes('x-access-token'));
    assert.equal(r.stdout.split(/\r?\n/)[0], 'https://github.com/o/r.git');
    assert.match(r.stdout, /멈추고 사람에게 알리세요/);
    git('remote', 'set-url', 'origin', 'https://github.com/o/r.git');
    r = run();
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), 'https://github.com/o/r.git');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('INSTALL.md는 origin 주소를 그대로 출력하게 하지 않는다 (AP-109)', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'INSTALL.md'), 'utf8');
  const step = doc.slice(doc.indexOf('## 6단계: update'), doc.indexOf('### 업데이트를 막는 경우'));
  assert.ok(step.includes('node platform/update.js origin'));
  assert.ok(!/^\s*1\. `git remote get-url origin`을 실행/m.test(step));
});

test('막는 경우마다 이유를 낸다', () => {
  const ok = { branch: 'main', detached: false, gitOp: '', lock: false, dirty: [], ff: true, overwrite: [], remoteOk: true, failedBefore: false, safety: { safe: true, reasons: [] }, busy: false };
  assert.deepEqual(u.blockers(ok), []);
  const one = (patch, re) => { const b = u.blockers({ ...ok, ...patch }); assert.equal(b.length, 1, JSON.stringify(patch)); assert.match(b[0], re); };
  one({ dirty: ['platform/server.js'] }, /바뀐 파일이 있어.*platform\/server\.js/);
  one({ branch: 'ap-1' }, /main이 아닌 브랜치\(ap-1\)/);
  one({ branch: null, detached: true }, /브랜치 없음/);
  one({ gitOp: 'merge' }, /git merge/);
  one({ ff: false }, /원격에 없는 커밋/);
  one({ safety: { safe: false, reasons: ['워커 1명 실행 중'] } }, /워커 1명 실행 중.*작업이 끝나면/);
  one({ safety: null }, /확인하지 못했습니다/);
  one({ overwrite: ['setup/projects.md'] }, /setup\/projects\.md을 덮어씁니다/);
  one({ remoteOk: false }, /원격 주소가 바뀌어/);
  one({ failedBefore: true }, /켜지지 않았습니다/);
  one({ lock: true }, /index\.lock/);
  one({ dirty: null }, /확인하지 못했습니다/);
  one({ busy: true }, /재시작을 준비/);
});

test('되돌리기 안내는 이 기능으로 바꾼 커밋이 실패했을 때만 낸다', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  assert.equal(u.resetHint({ from: a, to: b }, b, 'D:/x').command, `git -C "D:/x" reset --keep ${a}`);
  assert.equal(u.resetHint({ from: a, to: b }, a, 'D:/x'), null);
  assert.equal(u.resetHint(null, b, 'D:/x'), null);
});

// ---- 실제 git으로 확인 → 업데이트 ----
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap94-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 서버가 아직 파일을 잡고 있다. */ } });
  const sh = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const src = path.join(base, 'src'), bare = path.join(base, 'remote.git'), dst = path.join(base, 'dst');
  fs.mkdirSync(src);
  sh(src, 'init', '-q', '-b', 'main'); sh(src, 'config', 'user.email', 't@example.com'); sh(src, 'config', 'user.name', 't');
  const commit = (files, msg) => { for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.writeFileSync(path.join(src, f), c); sh(src, 'add', f); } sh(src, 'commit', '-qm', msg); return sh(src, 'rev-parse', 'HEAD'); };
  commit({ 'CHANGELOG.md': log('0.2.0'), 'platform/a.js': '1' }, 'v0.2.0');
  spawnSync('git', ['clone', '-q', '--bare', src, bare]);
  const url = pathToFileURL(bare).href.replace(/^file:\/\/(?!\/)/, 'file:///');
  spawnSync('git', ['clone', '-q', url, dst]);
  sh(dst, 'config', 'user.email', 't@example.com'); sh(dst, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(dst, 'platform'), { recursive: true });
  fs.writeFileSync(path.join(dst, 'platform', 'config.json'), JSON.stringify({ updateRemote: url }));
  const publish = (files, msg) => { const c = commit(files, msg); sh(src, 'push', '-q', bare, 'main'); return c; };
  const safety = { v: { safe: true, reasons: [] } };
  const up = u.createUpdater({ root: () => dst, dataRoot: dst, safety: async () => safety.v, failed: () => null, busy: () => false });
  return { base, src, bare, dst, url, sh, publish, up, safety };
}

test('확인 → 업데이트: 화면에 보인 커밋으로만 fast-forward한다', async t => {
  const x = setup(t);
  let s = await x.up.check();
  assert.equal(s.error, '', s.error);
  assert.equal(s.count, 0);
  const c1 = x.publish({ 'CHANGELOG.md': log('0.3.0', '0.2.0'), 'harness/pm.md': 'rule' }, 'v0.3.0');
  s = await x.up.check();
  assert.equal(s.count, 1);
  assert.equal(s.latest, '0.3.0');
  assert.equal(s.commit, c1);
  assert.equal(s.popup, true);
  assert.deepEqual(s.files.harness, ['harness/pm.md']);
  assert.ok(s.files.other.includes('CHANGELOG.md'));
  x.up.markSeen('0.3.0');
  assert.equal(x.up.status().popup, false, '본 버전은 팝업을 다시 띄우지 않는다');
  // 확인 뒤 원격이 더 바뀌어도 화면에 보인 커밋까지만 합친다.
  const c2 = x.publish({ 'CHANGELOG.md': log('0.4.0', '0.3.0', '0.2.0') }, 'v0.4.0');
  const [bad] = await x.up.apply('f'.repeat(40));
  assert.equal(bad, 409);
  assert.equal((await x.up.apply(c1))[0],503);
  const [code, out] = await x.up.apply(c1,(root,target)=>root===x.dst && target===c1);
  assert.equal(code, 200, JSON.stringify(out));
  assert.equal(x.sh(x.dst, 'rev-parse', 'HEAD'), c1);
  assert.equal(x.up.lastUpdate().to, c1);
  const [again] = await x.up.apply(c1);
  assert.ok([409, 429].includes(again), '같은 요청을 두 번 실행하지 않는다');
  s = await x.up.check();
  assert.equal(s.latest, '0.4.0');
  assert.equal(s.commit, c2);
  assert.equal(s.popup, true, '더 새로운 버전은 팝업을 다시 띄운다');
});

test('업데이트 중에는 확인을 건너뛴다', async t => {
  const x = setup(t);
  const c1 = x.publish({ 'CHANGELOG.md': log('0.3.0', '0.2.0'), 'platform/a.js': '2' }, 'v0.3.0');
  let s = await x.up.check();
  assert.equal(s.commit, c1);
  const before = x.up.status().checkedAt;
  assert.ok(before);
  x.publish({ 'CHANGELOG.md': log('0.4.0', '0.3.0', '0.2.0') }, 'v0.4.0');
  const applying = x.up.apply(c1,(root,target)=>root===x.dst && target===c1);
  assert.equal(x.up.status().applying, true);
  s = await x.up.check();
  assert.equal(s.checking, false, '업데이트 중에 fetch를 시작하지 않는다');
  assert.equal(s.checkedAt, before);
  assert.equal(s.commit, c1, '확인 결과를 바꾸지 않는다');
  const [code, out] = await applying;
  assert.equal(code, 200, JSON.stringify(out));
  s = await x.up.check();
  assert.equal(s.latest, '0.4.0', '업데이트가 끝난 뒤에는 다시 확인한다');
});

test('커밋 번호 형식이 틀리면 거절한다', async t => {
  const x = setup(t);
  for (const c of ['HEAD', '--upload-pack=x', 'abc', 'A'.repeat(40), null]) assert.equal((await x.up.apply(c))[0], 400, String(c));
});

test('막는 경우: 바뀐 파일, 다른 브랜치, 워커 실행 중, 덮어쓸 파일, 원격에 없는 커밋', async t => {
  const x = setup(t);
  const c1 = x.publish({ 'CHANGELOG.md': log('0.3.0', '0.2.0'), 'setup/projects.md': 'seed' }, 'v0.3.0');
  await x.up.check();
  let v = await x.up.view();
  assert.deepEqual(v.blocks, []);
  // 무시 목록에 있을 파일이 이미 있다.
  fs.mkdirSync(path.join(x.dst, 'setup')); fs.writeFileSync(path.join(x.dst, 'setup', 'projects.md'), 'mine');
  v = await x.up.view();
  assert.ok(v.blocks.some(b => /setup\/projects\.md을 덮어씁니다/.test(b)), v.blocks.join('\n'));
  fs.rmSync(path.join(x.dst, 'setup'), { recursive: true });
  fs.writeFileSync(path.join(x.dst, 'CHANGELOG.md'), 'edited');
  v = await x.up.view();
  assert.ok(v.blocks.some(b => /바뀐 파일이 있어.*CHANGELOG\.md/.test(b)));
  x.sh(x.dst, 'checkout', '-q', '--', 'CHANGELOG.md');
  x.safety.v = { safe: false, reasons: ['워커 1명 실행 중'] };
  const [code, out] = await x.up.apply(c1);
  assert.equal(code, 409);
  assert.ok(out.blocks.some(b => /워커 1명/.test(b)));
  assert.notEqual(x.sh(x.dst, 'rev-parse', 'HEAD'), c1, '막히면 합치지 않는다');
  x.safety.v = { safe: true, reasons: [] };
  x.sh(x.dst, 'checkout', '-qb', 'other');
  v = await x.up.view();
  assert.ok(v.blocks.some(b => /main이 아닌 브랜치\(other\)/.test(b)));
  const off = await x.up.check();
  assert.match(off.error, /main이 아닌 브랜치\(other\)에 있어 확인하지 않습니다/);
  assert.equal(off.popup, false, '다른 브랜치에서는 팝업을 띄우지 않는다');
  x.sh(x.dst, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(x.dst, 'local.txt'), 'x'); x.sh(x.dst, 'add', 'local.txt'); x.sh(x.dst, 'commit', '-qm', 'local');
  await x.up.check();
  v = await x.up.view();
  assert.ok(v.blocks.some(b => /원격에 없는 커밋/.test(b)));
});

test('이름만 바꿔 들어오는 파일도 덮어쓸 파일로 막는다', async t => {
  const x = setup(t);
  x.publish({ 'docs/old.md': 'same content line\n'.repeat(20) }, 'add');
  await x.up.check();
  x.sh(x.dst, 'pull', '-q', '--ff-only');
  fs.renameSync(path.join(x.src, 'docs', 'old.md'), path.join(x.src, 'docs', 'seed.md'));
  x.sh(x.src, 'add', '-A', 'docs'); x.sh(x.src, 'commit', '-qm', 'mv');
  x.publish({ 'CHANGELOG.md': log('0.3.0', '0.2.0') }, 'v0.3.0');
  fs.writeFileSync(path.join(x.dst, 'docs', 'seed.md'), 'mine');
  await x.up.check();
  const v = await x.up.view();
  assert.ok(v.blocks.some(b => /docs\/seed\.md을 덮어씁니다/.test(b)), v.blocks.join('\n'));
});

test('원격 주소가 설정과 다르거나 없으면 확인하지 않는다(insteadOf 바꿔치기 포함)', async t => {
  const x = setup(t);
  x.sh(x.dst, 'config', `url.file:///nowhere/evil.git.insteadOf`, x.url);
  let s = await x.up.check();
  assert.match(s.error, /원격 주소가 바뀌어/);
  x.sh(x.dst, 'config', '--unset', `url.file:///nowhere/evil.git.insteadOf`);
  fs.writeFileSync(path.join(x.dst, 'platform', 'config.json'), JSON.stringify({}));
  s = await x.up.check();
  assert.match(s.error, /설정되지 않아/);
  fs.writeFileSync(path.join(x.dst, 'platform', 'config.json'), JSON.stringify({ updateRemote: x.url, updateCheck: 'off' }));
  s = await x.up.check();
  assert.equal(s.mode, 'off');
  assert.equal(s.error, '');
});

test('fetch가 실패하면 "확인 못 함" 이유를 보이고 입력 요청을 띄우지 않는다', async t => {
  const x = setup(t);
  const gone = 'https://127.0.0.1:9/none/repo.git';
  x.sh(x.dst, 'remote', 'set-url', 'origin', gone);
  fs.writeFileSync(path.join(x.dst, 'platform', 'config.json'), JSON.stringify({ updateRemote: gone }));
  const s = await x.up.check();
  assert.match(s.error, /새 버전을 확인하지 못했습니다/);
  assert.equal(s.count, 0);
});

// ---- 서버 전체: 요청 검사와 확인 → 업데이트 ----
// Orca는 빈 목록을 답하는 가짜로 바꾸고 git은 진짜를 쓴다. 코드 폴더(AI_TEAM_CODE_ROOT)는 임시 clone이다.
function bootServer() {
  const cp = require('child_process'), { EventEmitter } = require('events');
  const realSpawn = cp.spawn, realSync = cp.spawnSync;
  const answer = args => {
    const verb = (args || []).slice(0, 2).join(' ');
    if (verb === 'terminal list') return { ok: true, result: { terminals: [] } };
    if (verb === 'worktree ps') return { ok: true, result: { worktrees: [], totalCount: 0, truncated: false } };
    if (verb === 'orchestration worker-list') return { ok: true, result: { workers: [], scope: { source: 'all' }, page: { total: 0, limit: 100, hasMore: false } } };
    return null;
  };
  cp.spawn = (bin, args, opts) => {
    if (bin === 'git') return realSpawn(bin, args, opts);
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    const out = answer(args);
    setImmediate(() => { if (out == null) return p.emit('close', 1); p.stdout.emit('data', JSON.stringify(out)); p.emit('close', 0); });
    return p;
  };
  cp.spawnSync = (bin, args, opts) => (bin === 'git' ? realSync(bin, args, opts) : { status: 1, stdout: '', stderr: '' });
  require(process.argv[1]);
}

test('서버: 다른 출처의 POST와 백업 미설정 상태의 업데이트를 거절한다', async t => {
  const http = require('node:http');
  const { once } = require('node:events');
  const { spawn } = require('node:child_process');
  const x = setup(t);
  const data = path.join(x.base, 'data');
  fs.mkdirSync(path.join(data, 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(data, 'projects.md'), '');
  fs.mkdirSync(path.join(data, 'settings'));
  fs.writeFileSync(path.join(data, 'settings', 'device.json'), JSON.stringify({ mode: 'local' }));
  const c1 = x.publish({ 'CHANGELOG.md': log('0.3.0', '0.2.0').replace('- fix 0.3.0', '- <img src=x onerror=alert(1)> fix 0.3.0'), 'harness/pm.md': 'rule' }, 'v0.3.0');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  let logs = '';
  const child = spawn(process.execPath, ['-e', '(' + bootServer + ')()', require.resolve('../server')], { cwd: data,
    env: isolatedEnv(data, { ...process.env, AI_TEAM_ROOT: data, AI_TEAM_CODE_ROOT: x.dst, PORT: String(port), NOTIFY: 'off', SWEEP_MS: '0', AUTO_RESTART_MS: '0',
      ORCA_EXE: path.join(data, 'mock-only'), GH_EXE: path.join(data, 'mock-only'), SESSIONS_DIR: data, ALL_SESSIONS_DIR: data, AI_TEAM_PAGE_SERVER: '' }) });
  child.stdout.on('data', d => { logs += d; }); child.stderr.on('data', d => { logs += d; });
  const stop = async () => { if (child.exitCode === null && !child.signalCode) { const closed = once(child, 'exit'); process.kill(child.pid); await closed; } };
  try {
  const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => {
      let d = ''; res.on('data', c => { d += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* */ } resolve({ code: res.statusCode, body: j }); });
    });
    r.on('error', reject); if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body)); r.end();
  });
  for (let i = 0; ; i++) { try { await req('GET', '/api/update'); break; } catch (e) { if (i > 100) throw Error(logs); await new Promise(r => setTimeout(r, 200)); } }
  const good = { 'Content-Type': 'application/json', 'X-Decision-Page': '1', Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' };
  const post = (body, h = {}) => req('POST', '/api/update', body, { ...good, ...h });
  assert.equal((await post({ action: 'check' }, { Origin: 'http://evil.example' })).code, 403);
  assert.equal((await post({ action: 'check' }, { 'Sec-Fetch-Site': 'cross-site' })).code, 403);
  assert.equal((await post({ action: 'check' }, { Host: 'evil.example' })).code, 403);
  const noOrigin = { ...good }; delete noOrigin.Origin;
  assert.equal((await req('POST', '/api/update', { action: 'check' }, noOrigin)).code, 403, 'Origin이 없으면 거절한다');
  assert.equal((await post({ action: 'check' }, { 'Content-Type': 'text/plain' })).code, 415);
  assert.equal((await post({ action: 'apply', commit: '--upload-pack=x' })).code, 400);
  const checked = await post({ action: 'check' });
  assert.equal(checked.code, 200, logs);
  assert.equal(checked.body.count, 1, JSON.stringify(checked.body));
  assert.equal(checked.body.commit, c1);
  assert.match(checked.body.entries[0].body, /<img src=x onerror=alert\(1\)>/, '서버는 원문 글자를 그대로 넘기고 페이지가 글자로 넣는다');
  const view = await req('GET', '/api/update?blocks=1');
  assert.ok(Array.isArray(view.body.blocks), JSON.stringify(view.body));
  assert.deepEqual(view.body.blocks, [], '가짜 Orca는 워커 0명을 답한다');
  // AP-97의 "origin/main보다 뒤" 경고는 업데이트 확인이 켜져 있으면 업데이트 알림이 맡는다. 끄면 다시 보인다.
  assert.deepEqual((await req('GET', '/api/version')).body.checkout, []);
  assert.equal((await post({ action: 'off' })).code, 200);
  assert.ok((await req('GET', '/api/version')).body.checkout.some(w => /origin\/main보다 1커밋 뒤/.test(w)));
  assert.equal((await post({ action: 'on' })).code, 200);
  assert.deepEqual((await req('GET', '/api/version')).body.checkout, []);
  // 서버를 켜고 20초 뒤의 첫 확인과 겹치면 409(확인 중)이다. 끝나기를 기다린다.
  for (let i = 0; i < 100 && (await req('GET', '/api/update')).body.checking; i++) await new Promise(r => setTimeout(r, 200));
  assert.equal((await post({ action: 'check' })).body.commit, c1, '끄는 동안 첫 확인이 돌았어도 다시 확인하면 같은 커밋이다');
  const applied = await post({ action: 'apply', commit: c1 });
  assert.equal(applied.code, 503, JSON.stringify(applied.body));
  assert.notEqual(x.sh(x.dst, 'rev-parse', 'HEAD'), c1);
  assert.equal((await req('GET', '/api/update')).body.count, 1);
  assert.equal((await post({ action: 'apply', commit: c1 })).code, 503, '백업과 쓰기 권한 없이 재시도해도 거부한다');
  } finally { await stop(); }
});
