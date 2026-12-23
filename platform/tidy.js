// 장부·결정·runs 보관과 데이터 폴더 자동 커밋 (AP-25, D149).
// 사용: node platform/tidy.js <ledger|decisions|runs|commit|all|daily> [--apply] [--as-of YYYY-MM-DD] [--project <이름> [--self]]
//   --project는 그 장부만 다룬다. --self는 그 장부의 PM이 직접 실행할 때 쓴다(실행 중인 PM이어도 건너뛰지 않는다).
//   ledger    끝난 지 7일이 지난 장부 항목을 ledger/archive/<프로젝트>-<연월>.md로 옮긴다. 긴 "다음 행동"도 알린다.
//   decisions applied·dropped 결정 중 30일이 지난 것을 decisions/archive/로 옮긴다.
//   runs      보관된 작업의 runs/<작업>/scratch/를 scratch.zip으로 압축하고 지운다. 흩어진 임시 파일 수를 알린다.
//             report.md에 병합 커밋이 있는데 summary.md가 pr_open인 작업도 알린다(AP-121, D347). 파일은 고치지 않는다.
//   commit    데이터 폴더(ledger, decisions, runs, reports, handover, requests, standards)만 경로를 지정해 git에 커밋한다.
//   all       ledger, decisions, runs를 차례로 실행한다.
//   daily     all --apply 뒤 commit을 실행한다. 페이지 서버가 하루 한 번 부른다.
// --apply가 없으면 무엇을 할지 출력만 한다(dry-run). commit은 --apply가 없으면 커밋할 파일 목록만 출력한다.
// AI_TEAM_ROOT 환경 변수로 다른 폴더(데이터 복사본)를 대상으로 할 수 있다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'));
const taskState = require('./task-state');
const { findLinks } = require('./remove-worktree');
const LEDGER_DAYS = 7;
const DECISION_DAYS = 30;
const LONG_NEXT = 400; // "다음 행동" 글자 수 상한 (harness/pm.md)
const DATA_DIRS = ['ledger', 'decisions', 'runs', 'reports', 'handover', 'requests', 'standards']; // standards: 팀장 기준 문서 (AP-40)
const MAX_COMMIT_BYTES = 1024 * 1024;
const TASK_RE = /^[A-Za-z0-9_-]{1,40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNFINISHED_DECISION = ['open', 'answered', 'draft', 'question'];
// runs/<작업>/ 바로 아래에 두는 정식 문서 (harness/worker.md). 나머지는 scratch/에 둔다.
const OFFICIAL_RE = /^(spec[\w-]*|[\w-]*-spec[\w-]*|plan[\w-]*|report|verify[\w-]*|review|summary[\w-]*|retro[\w-]*|user-[\w-]+|pr-[\w-]+|skip-review|team-share|metrics|lead-[\w-]+)\.(md|json)$/; // lead-*.md: 팀장 점검 파일 (AP-40, 개발 기준 7절 4번)

// 작업 폴더 안의 같은 이름 실행 파일이 먼저 실행되지 않게 Windows에서는 System32의 tar를 쓴다.
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const p2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const dayNum = s => Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000);
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const ls = d => { try { return fs.readdirSync(d); } catch { return []; } };
const rel = f => path.relative(ROOT, f).replace(/\\/g, '/');

function args(argv) {
  const o = { cmd: argv[0], apply: argv.includes('--apply'), asOf: taskState.day() };
  const i = argv.indexOf('--as-of');
  if (i >= 0) o.asOf = argv[i + 1] || '';
  const j = argv.indexOf('--project');
  if (j >= 0) o.project = argv[j + 1] || '';
  o.self = argv.includes('--self');
  return o;
}

// ---- 장부 ----
// 장부를 머리말과 "## <id> <제목>" 항목으로 나눈다. 각 항목의 글은 다음 항목 머리 줄 앞까지다.
function splitLedger(text) {
  const lines = text.split(/\r?\n/);
  const head = [];
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    const h = line.match(/^##\s+(\S+)\s+(.+?)\s*$/);
    if (h) { cur = { id: h[1], title: h[2], lines: [line] }; blocks.push(cur); continue; }
    (cur ? cur.lines : head).push(line);
  }
  for (const b of blocks) {
    const f = {};
    for (const l of b.lines) { const m = l.match(/^- ([^:]+):\s*(.*)$/); if (m && !(m[1].trim() in f)) f[m[1].trim()] = m[2].trim(); }
    Object.assign(b, taskState.parse(f['상태'] || ''));
    b.next = f['다음 행동'] || '';
    b.todo = b.lines.some(l => /^- 사용자 할 일/.test(l));
    b.prLine = b.lines.some(l => /^- PR:.*https:\/\/github\.com\//.test(l));
  }
  return { head, blocks, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

function decisionMeta() {
  const out = [];
  for (const f of ls(path.join(ROOT, 'decisions')).filter(x => /^D\d{3,}\.md$/.test(x))) {
    const text = read(path.join(ROOT, 'decisions', f)) || '';
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) continue;
    const meta = { id: f.slice(0, -3) };
    for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).replace(/\s+#.*$/, '').trim(); }
    out.push(meta);
  }
  return out;
}

// projects.md에 적힌 PM 터미널과 PM 상태. 실행 중인 PM의 장부는 옮기지 않는다.
function livePms() {
  const text = read(path.join(ROOT, 'projects.md')) || '';
  const terms = {}, running = new Set();
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split('|').map(s => s.trim());
    if (cells.length < 4) continue;
    const t = line.match(/term_[0-9a-f-]{36}/);
    if (t) terms[cells[1]] = t[0];
    if (cells[5] === '실행 중') running.add(cells[1]);
  }
  let live = null;
  if (Object.keys(terms).length) {
    let ORCA = 'orca';
    try { ORCA = require('./config').ORCA; } catch { /* 기본 이름을 쓴다. */ }
    const r = spawnSync(ORCA, ['terminal', 'list', '--json'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    try { live = new Set(JSON.parse(r.stdout).result.terminals.filter(t => t.connected !== false).map(t => t.handle)); } catch { live = null; }
  }
  return name => running.has(name) || (terms[name] ? (live ? live.has(terms[name]) : true) : false);
}

function ledgerTask(o) {
  const dir = path.join(ROOT, 'ledger');
  const files = ls(dir).filter(f => f.endsWith('.md')).sort();
  const ledgers = files.map(f => {
    const file = path.join(dir, f);
    const text = read(file) || '';
    return { name: f.slice(0, -3), file, mtime: fs.statSync(file).mtimeMs, ...splitLedger(text) };
  });
  const log = taskState.history(path.join(ROOT, 'reports'), o.asOf);
  const decisions = decisionMeta();
  const openDec = new Set(decisions.filter(d => UNFINISHED_DECISION.includes(d.status)).map(d => d.task));
  const isLive = livePms();
  const asOf = dayNum(o.asOf);
  const result = { moved: [], kept: [], long: [], skippedLedgers: [], failed: [] };

  for (const L of ledgers) {
    if (o.project && L.name !== o.project) continue;
    try { archiveLedger(L); } catch (e) { result.failed.push(`${L.name}: ${e.message}`); }
  }
  return result;

  function archiveLedger(L) {
    for (const b of L.blocks) if (b.status !== '끝남' && b.next.length > LONG_NEXT) result.long.push(`${L.name} ${b.id} (${b.next.length}자)`);
    const move = [];
    for (const b of L.blocks) {
      if (b.status !== '끝남') continue;
      const { doneDay: end, dateIssue } = log.resolve(L.name, b);
      const why = !end ? dateIssue
        : asOf - dayNum(end) < LEDGER_DAYS ? null
        : !TASK_RE.test(b.id) ? '작업 번호 형식이 다름'
        : fs.existsSync(path.join(ROOT, 'runs', b.id, 'summary.md')) && !fs.existsSync(path.join(ROOT, 'runs', b.id, 'retro.md')) ? '회고가 남음'
        : b.todo ? '사용자 할 일 줄이 남음'
        : b.prLine ? 'PR 줄이 남음'
        : openDec.has(b.id) ? '끝나지 않은 결정이 있음'
        : ledgers.some(x => x !== L && x.blocks.some(y => y.id === b.id)) ? '다른 장부에도 같은 작업이 있음'
        : '';
      if (why === null) continue; // 아직 7일이 지나지 않았다.
      if (why) { result.kept.push(`${L.name} ${b.id}: ${why}`); continue; }
      move.push({ b, month: end.slice(0, 7), end });
    }
    if (!move.length) return;
    if (!(o.self && o.project === L.name) && isLive(L.name)) { result.skippedLedgers.push(`${L.name}: PM이 실행 중이라 건너뜀 (${move.map(x => x.b.id).join(', ')})`); return; }
    for (const x of move) result.moved.push(`${L.name} ${x.b.id} (끝남 ${x.end}) -> ledger/archive/${L.name}-${x.month}.md`);
    if (!o.apply) return;
    // 다시 쓰기 직전에 장부가 바뀌지 않았는지 본다. 바뀌었으면 PM이 쓰는 중이므로 이번에는 건너뛴다.
    if (fs.statSync(L.file).mtimeMs !== L.mtime) { result.skippedLedgers.push(`${L.name}: 읽은 뒤 장부가 바뀌어 건너뜀`); return; }
    const arch = path.join(dir, 'archive');
    fs.mkdirSync(arch, { recursive: true });
    const byMonth = {};
    for (const x of move) (byMonth[x.month] = byMonth[x.month] || []).push(x.b);
    for (const [month, blocks] of Object.entries(byMonth)) {
      const af = path.join(arch, `${L.name}-${month}.md`);
      let atext = read(af);
      if (atext === null) atext = `# 보관 장부: ${L.name} ${month}${L.eol}${L.eol}끝난 지 ${LEDGER_DAYS}일이 지나 \`platform/tidy.js\`가 \`ledger/${L.name}.md\`에서 옮긴 작업이다. 이 파일은 고치지 않는다.${L.eol}`;
      // 장부로 되돌렸다가 다시 끝난 작업이면 같은 달 보관 파일의 옛 항목을 빼고 새 항목을 덧붙인다.
      // 다른 달 보관 파일의 옛 항목은 남지만, 서버는 같은 id면 나중 달의 항목만 쓴다.
      const ids = new Set(blocks.map(b => b.id));
      const old = splitLedger(atext);
      const kept = [...old.head, ...old.blocks.filter(b => !ids.has(b.id)).flatMap(b => b.lines)].join(L.eol);
      const add = blocks.map(b => trimBlock(b.lines).join(L.eol)).join(L.eol + L.eol);
      fs.writeFileSync(af, kept.replace(/\s*$/, '') + L.eol + L.eol + add + L.eol, 'utf8');
    }
    const gone = new Set(move.map(x => x.b));
    const out = [...L.head, ...L.blocks.filter(b => !gone.has(b)).flatMap(b => b.lines)].join(L.eol);
    const tmp = `${L.file}.tidy-tmp`;
    fs.writeFileSync(tmp, out, 'utf8');
    fs.renameSync(tmp, L.file);
  }
}
function trimBlock(lines) { const a = lines.slice(); while (a.length && !a[a.length - 1].trim()) a.pop(); return a; }

// ---- 결정 ----
function decisionTask(o) {
  const unfinished = new Set();
  for (const f of ls(path.join(ROOT, 'ledger')).filter(x => x.endsWith('.md'))) {
    for (const b of splitLedger(read(path.join(ROOT, 'ledger', f)) || '').blocks) if (b.status !== '끝남') unfinished.add(b.id);
  }
  const asOf = dayNum(o.asOf);
  const result = { moved: [], kept: [] };
  const arch = path.join(ROOT, 'decisions', 'archive');
  for (const d of decisionMeta()) {
    if (!['applied', 'dropped'].includes(d.status)) continue;
    const date = ((d.answered_at || '').match(/^\d{4}-\d{2}-\d{2}/) || (d.asked_at || '').match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
    if (!date || asOf - dayNum(date) < DECISION_DAYS) continue;
    if (unfinished.has(d.task)) { result.kept.push(`${d.id}: 작업 ${d.task}이 장부에서 끝나지 않음`); continue; }
    if (fs.existsSync(path.join(arch, `${d.id}.md`))) { result.kept.push(`${d.id}: 보관 폴더에 같은 이름이 있음`); continue; }
    result.moved.push(`${d.id} (${d.status}, ${date}) -> decisions/archive/${d.id}.md`);
    if (o.apply) { fs.mkdirSync(arch, { recursive: true }); fs.renameSync(path.join(ROOT, 'decisions', `${d.id}.md`), path.join(arch, `${d.id}.md`)); }
  }
  return result;
}

// ---- runs ----
// 글에 나온 PR 번호: "#12", ".../pull/12", "PR 12", "gh pr merge 12"
const prRefs = text => [...text.matchAll(/(?:#|\/pull\/|\bPR\s+|\bpr merge\s+)(\d{1,6})\b/g)].map(m => m[1]);
// "병합 커밋은 `1a2b3c4`", "merge commit: 1a2b3c4", "병합했다(1a2b3c4", "병합(1a2b3c4"
const MERGE_HASH_RE = /(?:(?:병합|머지)\s*커밋|merge commit)[은는이:\s(`*]{1,6}([0-9a-f]{7,40})\b|(?:병합|머지)(?:했다|했습니다|함)?\s*\(`?([0-9a-f]{7,40})\b/gi;
// report.md에 이 작업 PR의 병합 커밋이 있는데 summary.md의 Outcome이 pr_open이면 그 줄 번호와 커밋을 돌려준다. 아니면 null.
// 다른 PR의 병합 커밋을 적은 줄은 뺀다. 커밋이 어느 PR의 것인지는 같은 문장, 같은 줄, 같은 절의 바로 앞 PR 줄 순서로 정한다.
// 어느 PR인지 알 수 없는 줄(PR 번호가 없는 절, 표의 칸)은 알리지 않는다.
function staleOutcome(summary, report) {
  const outcome = (String(summary || '').match(/^Outcome:\s*pr_open\b.*$/m) || [])[0];
  if (!outcome || !report) return null;
  const found = prRefs(outcome);
  const own = new Set(found.length ? found : prRefs(summary));
  const isOwn = n => own.has(n);
  let near = []; // 이 절에서 PR 번호가 나온 가장 가까운 앞줄의 번호
  const lines = report.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{1,6}\s/.test(line)) near = [];
    const refs = prRefs(line);
    for (const m of line.matchAll(MERGE_HASH_RE)) {
      const before = prRefs(line.slice(0, m.index).split(/[.!?]\s+/).pop());
      const after = prRefs(line.slice(m.index + m[0].length).split(/[.!?]\s+/)[0]);
      const mine = before.length ? isOwn(before[before.length - 1]) : after.length ? isOwn(after[0]) : (refs.length ? refs : near).some(isOwn);
      if (mine) return { line: i + 1, commit: m[1] || m[2] };
    }
    if (refs.length) near = refs;
  }
  return null;
}

function runsTask(o) {
  const archived = new Set();
  for (const f of ls(path.join(ROOT, 'ledger', 'archive')).filter(x => x.endsWith('.md'))) {
    for (const b of splitLedger(read(path.join(ROOT, 'ledger', 'archive', f)) || '').blocks) archived.add(b.id);
  }
  // 보관본이 남아 있어도 다시 연 작업의 실행 폴더는 그대로 둔다.
  if (archived.size) for (const f of fs.readdirSync(path.join(ROOT, 'ledger')).filter(x => x.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(ROOT, 'ledger', f), 'utf8');
    for (const b of splitLedger(text).blocks) archived.delete(b.id);
  }
  const result = { zipped: [], failed: [], loose: [], stale: [] };
  for (const id of ls(path.join(ROOT, 'runs')).filter(x => TASK_RE.test(x))) {
    const dir = path.join(ROOT, 'runs', id);
    let st; try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    const loose = ls(dir).filter(f => { try { return fs.statSync(path.join(dir, f)).isFile() && !OFFICIAL_RE.test(f); } catch { return false; } });
    if (loose.length) result.loose.push({ id, n: loose.length });
    const stale = staleOutcome(read(path.join(dir, 'summary.md')), read(path.join(dir, 'report.md')));
    if (stale) result.stale.push(`${id}: report.md ${stale.line}번째 줄에 병합 커밋 ${stale.commit}`);
    const scratch = path.join(dir, 'scratch');
    if (!archived.has(id) || !fs.existsSync(scratch)) continue;
    // AP-63: 정션·심볼릭 링크(예: 연결한 node_modules)가 있으면 압축도 삭제도 하지 않는다. 지우면 링크 대상까지 사라질 수 있다.
    let links = [];
    try { links = findLinks(scratch); } catch (e) { links = [`(확인 실패: ${e.message})`]; }
    if (links.length) { result.failed.push(`runs/${id}: scratch에 링크가 있어 건너뜀 ${links.length}개, 예: ${links[0]}`); continue; }
    let zip = 'scratch.zip';
    for (let i = 2; fs.existsSync(path.join(dir, zip)); i++) zip = `scratch-${i}.zip`;
    result.zipped.push(`runs/${id}/scratch -> runs/${id}/${zip}`);
    if (!o.apply) continue;
    const r = spawnSync(TAR, ['-a', '-cf', zip, 'scratch'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 300000 });
    // zip 파일 머리(PK)를 확인한 뒤에만 폴더를 지운다. zip을 모르는 tar는 압축하지 않은 tar를 같은 이름으로 만든다.
    let magic = '';
    try { const fd = fs.openSync(path.join(dir, zip), 'r'); const b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, 0); fs.closeSync(fd); magic = b.toString('latin1'); } catch { /* 파일이 없다. */ }
    if (r.status !== 0 || magic !== 'PK') {
      try { fs.rmSync(path.join(dir, zip), { force: true }); } catch { /* 지우지 못해도 다음 실행에서 다른 이름을 쓴다. */ }
      result.failed.push(`runs/${id}: 압축 실패 ${(r.stderr || r.error || '').toString().trim().slice(0, 200)}`); continue;
    }
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { result.failed.push(`runs/${id}: scratch 삭제 실패 ${e.message}`); }
  }
  result.loose.sort((a, b) => b.n - a.n);
  return result;
}

// ---- 자동 커밋 ----
// 값이 붙은 비밀 형식. 걸린 파일은 커밋하지 않고 이름만 남긴다. 값은 출력하지 않는다.
// SECRET_VALUE_RES: 값 자체의 형식(키, 토큰, 개인 키). server.js의 readDoc(/api/doc, AP-73)도 이 목록으로 파일을 거절한다.
const SECRET_VALUE_RES = [
  /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/, /\bsecret_[A-Za-z0-9]{30,}/, /\bntn_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /-----BEGIN [A-Z ]*(PRIVATE KEY|KEY BLOCK)/, /\bAIza[0-9A-Za-z_-]{30,}/, /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i, /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`<>]+:[^\s@/'"`<>]{3,}@/i,
];
// 비밀 값 대입 형식. 이름 앞뒤에 다른 글자가 붙은 키(DB_PASSWORD, AWS_SECRET_ACCESS_KEY, client_secret)와 표·굵은 글씨 꾸밈, 한국어 이름도 잡는다.
// 커밋·동기화는 이 형식도 막는다. readDoc은 쓰지 않는다: 보고서·명세의 설명 문장에도 걸리기 때문이다(AP-73).
const SECRET_ASSIGN_RE = /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|비밀번호|암호)[A-Za-z0-9_-]*["'`*]*\s*(?:[:=|]|=>)\s*["'`*]*[^\s"'`<>()[\]{},;*…$|]{8,}/i;
const SECRET_RES = [...SECRET_VALUE_RES, SECRET_ASSIGN_RE];
// 파일을 글자로 읽는다. NUL이 많은 파일은 UTF-16LE로 읽는다(PowerShell 5.1의 기본 출력 형식).
function readText(full) {
  let buf; try { buf = fs.readFileSync(full); } catch { return ''; }
  let nul = 0; for (let i = 0; i < Math.min(buf.length, 4096); i++) if (buf[i] === 0) nul++;
  return nul > 16 ? buf.toString('utf16le') : buf.toString('utf8');
}
function git(argv, input) {
  // 경로를 글자 그대로 읽게 한다(파일 이름의 [ ]가 glob으로 다른 파일을 가리키지 않게). 대기하는 프롬프트를 막고 시간 제한을 둔다.
  return spawnSync('git', ['-C', ROOT, ...argv], { encoding: 'utf8', input, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 120000,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' } });
}
function commitTask(o) {
  const result = { files: [], skipped: [], committed: '', note: '' };
  if (fs.existsSync(path.join(ROOT, '.git', 'index.lock'))) { result.note = '다른 git 명령이 실행 중(index.lock)이라 건너뜀'; result.failed = true; return result; }
  // --no-optional-locks: status는 lock이 필요 없다. 뒤의 add와 commit은 스스로 lock을 잡는다(AP-97).
  const st = git(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...DATA_DIRS]);
  if (st.status !== 0) { result.note = `git status 실패: ${(st.stderr || String(st.error || '')).trim().slice(0, 200)}`; result.failed = true; return result; }
  const parts = st.stdout.split('\0').filter(Boolean);
  // staged: index에서 이미 지워진 경로(git rm, git mv의 원래 이름). git add에는 넣지 않고 커밋 경로에만 넣는다.
  const paths = [];
  const staged = new Set();
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2), p = parts[i].slice(3);
    if (code[0] === 'R' || code[0] === 'C') { paths.push({ p, del: false }); const from = parts[++i]; if (code[0] === 'R') { paths.push({ p: from, del: true }); staged.add(from); } continue; }
    if (code[0] === 'D') staged.add(p);
    paths.push({ p, del: code.includes('D') });
  }
  for (const { p, del } of paths) {
    if (del) { result.files.push(p); continue; }
    const full = path.join(ROOT, p);
    let size = 0; try { size = fs.statSync(full).size; } catch { result.files.push(p); continue; }
    if (size > MAX_COMMIT_BYTES) { result.skipped.push(`${p}: 1MB보다 큼`); continue; }
    const text = readText(full);
    if (SECRET_RES.some(re => re.test(text))) { result.skipped.push(`${p}: 비밀 값 형식이 있음`); continue; }
    result.files.push(p);
  }
  if (o.apply) {
    const skipFile = path.join(ROOT, 'reports', '.autocommit-skipped.txt');
    fs.mkdirSync(path.dirname(skipFile), { recursive: true });
    fs.writeFileSync(skipFile, `${new Date().toISOString()} 커밋하지 않은 파일\n${result.skipped.map(x => `- ${x}\n`).join('')}`, 'utf8');
  }
  if (!o.apply || !result.files.length) return result;
  const list = result.files.join('\0') + '\0';
  const toAdd = result.files.filter(p => !staged.has(p));
  if (toAdd.length) {
    const add = git(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], toAdd.join('\0') + '\0');
    if (add.status !== 0) { result.note = `git add 실패: ${add.stderr.trim().slice(0, 300)}`; result.failed = true; return result; }
  }
  // 경로를 지정한 커밋은 그 경로만 커밋한다. 다른 사람이 index에 올려 둔 변경은 그대로 남는다.
  const c = git(['commit', '-q', '-m', `data: ${o.asOf} 자동 기록`, '--pathspec-from-file=-', '--pathspec-file-nul'], list);
  if (c.status !== 0) { result.note = `git commit 실패: ${(c.stderr || c.stdout).trim().slice(0, 300)}`; result.failed = true; return result; }
  result.committed = git(['rev-parse', '--short', 'HEAD']).stdout.trim();
  return result;
}

// ---- 출력 ----
function print(title, lines) {
  console.log(`\n[${title}] ${lines.length}건`);
  for (const l of lines.slice(0, 200)) console.log(`  ${l}`);
  if (lines.length > 200) console.log(`  ... ${lines.length - 200}건 더`);
}
function run(o) {
  const mode = o.apply ? '실행' : 'dry-run';
  console.log(`tidy.js ${o.cmd} (${mode}, 기준일 ${o.asOf}, 대상 ${ROOT})`);
  const out = {};
  let failed = false;
  // 한 단계가 실패해도 다음 단계(특히 커밋)는 실행한다.
  const step = (name, fn) => { try { fn(); } catch (e) { failed = true; console.log(`\n[${name}] 실패: ${e.message}`); } };
  if (['ledger', 'all', 'daily'].includes(o.cmd)) step('장부', () => {
    const r = out.ledger = ledgerTask(o);
    print(o.apply ? '장부: 옮김' : '장부: 옮길 항목', r.moved);
    print('장부: 끝났지만 옮기지 않는 항목', r.kept);
    print('장부: 건너뛴 장부', r.skippedLedgers);
    print(`장부: "다음 행동"이 ${LONG_NEXT}자를 넘는 항목 (PM이 줄인다)`, r.long);
    print('장부: 실패', r.failed);
    if (r.failed.length) failed = true;
  });
  if (['decisions', 'all', 'daily'].includes(o.cmd)) step('결정', () => {
    const r = out.decisions = decisionTask(o);
    print(o.apply ? '결정: 옮김' : '결정: 옮길 항목', r.moved);
    print('결정: 30일이 지났지만 남김', r.kept);
  });
  if (['runs', 'all', 'daily'].includes(o.cmd)) step('runs', () => {
    const r = out.runs = runsTask(o);
    print(o.apply ? 'runs: scratch 압축함' : 'runs: scratch 압축할 폴더', r.zipped);
    print('runs: 압축 실패', r.failed);
    print('runs: 정식 문서가 아닌 파일이 폴더 바로 아래에 있는 작업 (옮기지 않음)', r.loose.map(x => `${x.id}: ${x.n}개`));
    print('runs: 경고, 병합했는데 summary.md의 Outcome이 pr_open인 작업 (고치지 않음)', r.stale);
    if (r.failed.length) failed = true;
  });
  if (['commit', 'daily'].includes(o.cmd)) step('커밋', () => {
    const r = out.commit = commitTask(o);
    print(o.apply ? '커밋: 넣은 파일' : '커밋: 넣을 파일', r.files);
    print('커밋: 넣지 않은 파일', r.skipped);
    console.log(r.committed ? `\n커밋: ${r.committed}` : `\n커밋: 없음${r.note ? ` (${r.note})` : ''}`);
    if (r.failed) failed = true;
  });
  out.failed = failed;
  return out;
}

if (require.main === module) {
  const o = args(process.argv.slice(2));
  if (!['ledger', 'decisions', 'runs', 'commit', 'all', 'daily'].includes(o.cmd) || !DATE_RE.test(o.asOf)
    || (o.project !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(o.project)) || (o.self && !o.project)) {
    console.error('usage: node platform/tidy.js <ledger|decisions|runs|commit|all|daily> [--apply] [--as-of YYYY-MM-DD] [--project <이름> [--self]]');
    process.exit(2);
  }
  if (o.cmd === 'daily') o.apply = true;
  // 실패가 있으면 종료 코드 1이다. 페이지 서버는 이때 그날 다시 시도한다.
  try { if (run(o).failed) process.exitCode = 1; } catch (e) { console.error(`tidy.js 실패: ${e.message}`); process.exit(1); }
}

module.exports = { staleOutcome, splitLedger, OFFICIAL_RE, ledgerTask, decisionTask, runsTask, commitTask, SECRET_RES, SECRET_VALUE_RES, readText }; // SECRET_RES, readText: sync.js가 올리기 전 비밀 값 검사에 쓴다(AP-43). SECRET_VALUE_RES: server.js readDoc(AP-73)
