// 시작 스크립트. PC를 켠 뒤나 서버가 꺼졌을 때 실행한다: node platform/start.js
// 이미 켜져 있는 것은 건너뛴다. 순서: Orca → 페이지 서버 → CoS. PM은 CoS가 시작한다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
function profile(root) {
  const { overlaps, portOk } = require('./sync-check');
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root ||
      (root !== ROOT && overlaps(root, ROOT))) {
    throw Error('서로 분리된 실제 폴더의 절대 경로가 필요합니다.');
  }
  // 대소문자 구분이 없는 볼륨에서도 조상 폴더의 실제 식별자를 비교한다.
  function contains(parent, child) {
    const target = fs.statSync(parent, { bigint: true });
    for (;;) {
      const here = fs.statSync(child, { bigint: true });
      if (target.dev === here.dev && target.ino === here.ino) return true;
      const next = path.dirname(child);
      if (next === child) return false;
      child = next;
    }
  }
  if (root !== ROOT && (contains(ROOT, root) || contains(root, ROOT))) {
    throw Error('개인 폴더와 분리된 회사 폴더가 필요합니다.');
  }
  // 로컬 조회에서 쓰는 깊이까지만 검사한다. runs/<작업>/scratch 내부는 읽지 않는다.
  function inspect(file, depth) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      if (depth) for (const name of fs.readdirSync(file)) inspect(path.join(file, name), depth - 1);
    } else if (!st.isFile() || st.nlink !== 1) {
      throw Error('로컬 자료에 링크나 특수 파일이 있습니다. 경로를 확인하세요.');
    }
  }
  for (const dir of ['ledger','decisions','runs','reports','requests','settings','harness']) inspect(path.join(root, dir), 2);
  for (const dir of ['handover','worktrees']) inspect(path.join(root, dir), 1);
  inspect(path.join(root, 'standards'), 3);
  for (const dir of ['platform', 'settings', 'ledger']) {
    if (!fs.lstatSync(path.join(root, dir)).isDirectory()) throw Error('프로필 폴더를 확인하세요.');
  }
  for (const rel of ['projects.md', 'platform/config.json', 'settings/device.json']) {
    const stat = fs.lstatSync(path.join(root, rel));
    if (!stat.isFile() || stat.nlink !== 1) throw Error('프로필 파일을 확인하세요.');
  }
  const device = JSON.parse(fs.readFileSync(path.join(root, 'settings/device.json'), 'utf8'));
  const port = root === ROOT && !Array.isArray(device) && typeof device === 'object' && device.port == null ? 4517 : device.port;
  if (!portOk(port)) throw Error('device.json의 port를 확인하세요.');
  return {device,port};
}
if (require.main === module) {
  const requested = process.env.AI_TEAM_ROOT;
  const args = process.argv.slice(2);
  if (args.includes('--register-local') || args.includes('--workspace')) {
    const register = args.length === 1 && args[0] === '--register-local';
    const select = args.length === 3 && args[0] === '--local' && args[1] === '--workspace' && args[2];
    if ((!register && !select) || requested !== undefined || Object.hasOwn(process.env,'AI_TEAM_PROFILE')) {
      throw Error('시작 인자와 환경 설정을 확인하세요.');
    }
    require('./workspaces').command(select || null,profile,launch).catch(() => {
      console.error('작업 공간을 열거나 변경하지 못했습니다. 폴더·설정·권한·중복과 잠금을 확인하고 다시 시도하기 전에 목록에서 ID를 확인하세요.');
      // AP-91: Windows에서 거부되는 원인(소유자·ACL·PowerShell)을 알린다.
      if (process.platform === 'win32') console.error('Windows에서는 PowerShell로 홈 폴더와 .mission-control 폴더의 소유자·ACL을 확인합니다. 관리자 권한으로 실행했거나, 다른 사용자가 만든 폴더이거나, 다른 사용자에게 권한이 있거나, PowerShell을 실행할 수 없으면 거부됩니다.');
      process.exitCode = 1;
    });
    return;
  }
  const local = process.argv[2] === '--local';
  if (process.argv.length > (local ? 3 : 2) || Object.hasOwn(process.env, 'AI_TEAM_PROFILE') ||
      (requested !== undefined && !requested.trim())) throw Error('시작 인자와 AI_TEAM_ROOT를 확인하세요.');

  // 로컬 전환은 현재 프로세스에서만 실행한다. 이전 서버나 Orca 터미널을 재사용하지 않는다.
  if (local || (requested && requested !== ROOT && !(requested === '.' && path.resolve(requested) === ROOT))) {
    const root = requested ?? ROOT;
    launch(root,profile(root).port);
    return;
  }
  function launch(root,port) {
    Object.assign(process.env, { AI_TEAM_ROOT: root, AI_TEAM_LOCAL: '1', PORT: String(port), NOTIFY: 'off', SWEEP_MS: '0' });
    require('./server');
  }
}
// 포트: PORT → settings/device.json의 port(AP-43) → 4517. server.js와 같은 순서다.
const devicePort = () => { try { const p = JSON.parse(fs.readFileSync(path.join(process.env.AI_TEAM_ROOT || ROOT, 'settings', 'device.json'), 'utf8')).port; return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 0; } catch { return 0; } };
const urlBase = () => `http://127.0.0.1:${process.env.PORT || devicePort() || 4517}`;
const workspaceTerminals = (...args) => require('./start-pm').workspaceTerminals(...args);
const show = t => require('./start-pm').show(t);
const TERM_RE = /term_[0-9a-f-]{36}/;
// CoS는 이 폴더의 위 폴더에서 실행한다. 맥에서는 Orca에 등록한 ai-team 폴더에서 페이지 서버와 CoS를 함께 실행한다.
const WORKTREE_DIR = process.platform === 'darwin' ? ROOT : path.resolve(ROOT, '..');
const WORKTREE = `path:${WORKTREE_DIR}`;
// projects.md는 데이터 폴더에서 읽고 쓴다. 사본 폴더로 시험할 수 있게 AI_TEAM_ROOT를 따른다(AP-59, 개발 기준 4.3).
const DATA = process.env.AI_TEAM_ROOT || ROOT;
const PROJECTS = path.join(DATA, 'projects.md');
const ORCH_LINE_RE = /^오케스트레이터 터미널:.*$/m;
// launch 결과에 번호가 없을 때 새로 뜬 CoS를 찾는 횟수와 간격. 모두 합쳐 25초다. start-pm.js와 같다(AP-59).
const ADOPT_TRIES = 6;
const ADOPT_WAIT_MS = Number(process.env.COS_ADOPT_WAIT_MS) || 5000; // 테스트만 줄여 쓴다.
const PROMPT = `You are the orchestrator. Read ${path.join(ROOT, 'harness', 'orchestrator.md')} and follow it exactly. Do your first turn now.`;

// 서버는 이 스크립트를 실행한 Node로 켠다(AP-42, D168). 설치 스크립트가 사본 폴더(runtime/node)에 넣은 Node도 PATH 없이 쓸 수 있다.
// 두 경로를 따옴표로 감싼다. C:\Program Files\nodejs\node.exe처럼 빈칸이 있으면 터미널 셸이 명령을 자르기 때문이다.
// Orca 터미널의 기본 셸은 PC마다 다르다(Git Bash 또는 PowerShell). PowerShell은 따옴표로 시작하는 줄을 명령으로 실행하지 않는다.
// 그래서 Windows에서는 셸을 powershell.exe로 정하고 호출 연산자 &를 붙인다. 맥은 기본 셸(sh 계열)이 따옴표 경로를 그대로 실행한다.
// 작은따옴표를 쓴다. 큰따옴표 안에서는 폴더 이름의 $나 `를 셸이 해석한다. 경로 안의 작은따옴표는 PowerShell은 ''로, sh는 '\''로 바꾼다.
const slash = p => p.replace(/\\/g, '/');
const SERVER_JS = path.join(ROOT, 'platform', 'server.js');
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;
// 페이지 서버를 켜는 명령의 Orca 인자. env는 명령 앞에 붙여 넘긴다(orca terminal create는 환경 변수를 따로 받지 않는다).
// 자동 재시작(restart.js, AP-66)이 이전 버전 폴더의 server.js와 AI_TEAM_ROOT 같은 값을 넘길 때 쓴다.
function serverArgs(serverJs = SERVER_JS, env = {}) {
  const pairs = Object.entries(env || {}).filter(([k, v]) => ENV_RE.test(k) && v != null && v !== '');
  if (process.platform === 'win32') {
    const q = v => `'${String(v).replace(/'/g, "''")}'`;
    const pre = pairs.map(([k, v]) => `$env:${k}=${q(k.endsWith('ROOT') ? slash(String(v)) : v)}; `).join('');
    return ['--shell', 'powershell.exe', '--command', `${pre}& ${[process.execPath, serverJs].map(p => q(slash(p))).join(' ')}`];
  }
  const q = v => `'${String(v).replace(/'/g, "'\\''")}'`;
  const pre = pairs.map(([k, v]) => `${k}=${q(v)} `).join('');
  return ['--command', pre + [process.execPath, serverJs].map(q).join(' ')];
}
const SERVER_ARGS = serverArgs();
// Orca가 --shell을 받지 않으면(오래된 버전) AP-42 전 형식으로 한 번 더 켠다. 이때는 PATH의 node를 쓰고 env는 넘기지 못한다.
const serverArgsOld = (serverJs = SERVER_JS) => ['--command', `node ${serverJs.replace(/\\/g, '/')}`];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function orca(args) {
  const r = spawnSync(require('./config').ORCA, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}
async function get(p) {
  let data;
  try { const r = await fetch(urlBase() + p, { redirect:'error', signal: AbortSignal.timeout(4000) }); data = r.ok ? await r.json() : null; } catch { return null; }
  if (data?.localProfile) throw Error('이 포트는 로컬 프로필이 사용 중입니다.');
  return data;
}
async function until(fn, tries, ms) {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(ms); }
  return null;
}
// 새 decision-page 터미널을 만들고 그 안에서 페이지 서버를 켠다. 서버가 응답하는지는 부르는 쪽이 확인한다.
// 돌려주는 값: { ok, out, handle } — handle은 만든 터미널 번호(모르면 null).
// AI_TEAM_PAGE_SERVER=1은 이 함수로 켠 서버라는 표지다. 자동 재시작(AP-66)은 이 표지가 있는 서버에서만 기본으로 켜진다.
// 오래된 Orca용 형식(serverArgsOld)은 환경 변수를 넘기지 못하므로 그 서버는 자동 재시작이 꺼진 채로 켜진다.
const pageServerEnv = (env = {}) => ({ ...env, AI_TEAM_PAGE_SERVER: '1' });
function registerWorktree() {
  const add = orca(['repo', 'add', '--path', WORKTREE_DIR, '--kind', 'folder', '--json']);
  if (add.ok) orca(['repo', 'unhide', '--repo', WORKTREE, '--json']);
  return add.ok;
}
async function startServer(serverJs = SERVER_JS, env = {}, isUp = () => get('/api/load')) {
  const create = args => orca(['terminal', 'create', '--worktree', WORKTREE, '--title', 'decision-page', ...args, '--json']);
  let r = create(serverArgs(serverJs, pageServerEnv(env)));
  if (!r.ok && /selector_not_found/i.test(r.out) && !await isUp() && registerWorktree()) {
    r = create(serverArgs(serverJs, pageServerEnv(env)));
  }
  // --shell을 거부한 경우에만 다시 시도한다. 다른 실패(시간 초과 등)에서 다시 만들면 서버 터미널이 두 개 생길 수 있다.
  if (!r.ok && process.platform === 'win32' && /shell/i.test(r.out) && !await isUp()) {
    const first = r.out;
    r = create(serverArgsOld(serverJs));
    if (!r.ok) r.out = `${first.slice(0, 300)}\n${r.out}`;
  }
  return { ok: r.ok, out: r.out, handle: (r.out.match(TERM_RE) || [])[0] || null };
}

// ---- 3단계 CoS 판단 (AP-59) ----
// Orca는 다시 켜질 때 이전 CoS 탭을 이전 대화로 되살리고(claude --resume) 새 터미널 번호를 준다.
// 되살린 CoS는 첫 턴을 다시 하지 않으므로 자기 번호를 적지 않는다. 그래서 start.js가 Orca 목록을 직접 보고 그 번호를 적는다.

// 살아 있는 터미널: 연결된 것. orphaned 값은 살아 있는 터미널에도 true로 나오므로 보지 않는다(start-pm.js와 같다, AP-59 리뷰).
const isLive = t => !!t && t.connected !== false;

// Orca 터미널 목록. 읽지 못하면(명령 실패, 시간 초과, 깨진 JSON) null이다. null은 "모름"이다(개발 기준 1.10).
function readTerminals(orca) {
  try {
    const r = orca(['terminal', 'list', '--json']);
    if (!r.ok) return null;
    const list = JSON.parse(r.out).result.terminals;
    return Array.isArray(list) ? list : null;
  } catch { return null; }
}

// projects.md의 오케스트레이터 터미널 줄에 적힌 번호.
function orchHandle(text) {
  const line = String(text || '').split(/\r?\n/).find(l => l.startsWith('오케스트레이터 터미널:'));
  return ((line || '').match(TERM_RE) || [])[0] || null;
}

// CoS 후보: CoS 폴더의 살아 있는 CoS용 AI 터미널 가운데 탭 제목이 정확히 "CoS" 또는 "★ CoS"인 것.
// 서버가 붙이는 이름과 Remote Control 이름이다. "fix CoS sweep"처럼 대화 주제로 붙은 제목은 고르지 않는다(AP-59 리뷰).
const COS_TITLE_RE = /^(★\s*)?CoS$/;
const isCosTitle = t => COS_TITLE_RE.test(String(t.title || '').trim()) || COS_TITLE_RE.test(String(t.paneTitle || '').trim());
function cosCandidates(terminals, dir) {
  return workspaceTerminals(terminals, dir).filter(t => isLive(t) && t.agentIdentity === require('./config').AGENTS.orchestrator && isCosTitle(t));
}

// 결과: { live } 적힌 번호가 살아 있음, { adopt } 되살린 CoS 하나, { ambiguous: [...] } 후보 여럿, { launch: true, others: [...] } 후보 없음.
// others는 같은 폴더의 다른 CoS용 AI 터미널이다. 사용자가 CoS 탭 이름을 바꿨을 수 있어 알리기만 한다.
function decideCos(terminals, cur, dir) {
  if (cur && terminals.some(t => t.handle === cur && isLive(t))) return { live: cur };
  const cands = cosCandidates(terminals, dir);
  if (cands.length === 1) return { adopt: cands[0].handle };
  if (cands.length > 1) return { ambiguous: cands.map(show) };
  const others = workspaceTerminals(terminals, dir).filter(t => isLive(t) && t.agentIdentity === require('./config').AGENTS.orchestrator).map(show);
  return { launch: true, others };
}

// launch 전 목록(before: 번호 Set)에 없던 CoS용 AI 터미널. start-pm.js의 pickLaunched와 같은 방식이다.
function pickLaunchedCos(before, terminals, dir) {
  const fresh = workspaceTerminals(terminals, dir).filter(t => isLive(t) && t.agentIdentity === require('./config').AGENTS.orchestrator && !before.has(t.handle));
  if (fresh.length === 1) return { handle: fresh[0].handle };
  if (fresh.length === 0) return { none: true };
  return { ambiguous: fresh.map(show) };
}

// 오케스트레이터 터미널 줄을 고친다. 임시 파일에 쓴 뒤 바꾼다. CoS가 같은 파일을 고치는 중일 수 있다.
// 줄바꿈은 파일이 쓰던 것을 그대로 둔다(.은 \r에 맞지 않는다). 줄이 없으면 false다.
function writeOrch(file, handle) {
  const text = fs.readFileSync(file, 'utf8');
  if (!ORCH_LINE_RE.test(text)) return false;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text.replace(ORCH_LINE_RE, `오케스트레이터 터미널: \`${handle}\``), 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

function orcaRunning() {
  try { return JSON.parse(orca(['status', '--json']).out).result.app.running === true; } catch { return false; }
}

module.exports = { profile, startServer, serverArgs, pageServerEnv, SERVER_JS, SERVER_ARGS, WORKTREE, isLive, readTerminals, orchHandle, cosCandidates, decideCos, pickLaunchedCos, writeOrch };

if (require.main === module) (async () => {
  const { AGENTS, launchArgs } = require('./config');
  // 1. Orca
  if (orcaRunning()) console.log('1. Orca: 이미 켜져 있습니다.');
  else {
    console.log('1. Orca를 켭니다.');
    orca(['open']);
    if (!await until(async () => orcaRunning(), 30, 2000)) { console.log('   Orca가 켜지지 않았습니다. Orca를 직접 켠 뒤 다시 실행하세요.'); process.exit(1); }
  }

  // 2. 페이지 서버. Orca 터미널 안에서 실행해야 서버가 PM과 CoS에 메시지를 보낼 수 있다.
  if (await get('/api/load')) console.log('2. 페이지 서버: 이미 켜져 있습니다.');
  else {
    const r = await startServer();
    if (!r.ok || !await until(() => get('/api/load'), 20, 1500)) {
      console.log(`2. 페이지 서버를 켜지 못했습니다.\n${r.out.slice(0, 600)}`);
      if (/selector_not_found/i.test(r.out)) console.log(`   Orca에 폴더가 등록되지 않았습니다. 아래 명령으로 먼저 등록하세요:\n   orca repo add --path "${WORKTREE_DIR}" --kind folder`);
      process.exit(1);
    }
    console.log('2. 페이지 서버를 켰습니다.');
  }

  // 3. CoS. Orca 목록을 직접 읽는다. 서버 점검은 projects.md의 번호만 보므로 Orca가 되살린 CoS를 모른다(AP-59).
  const terminals = readTerminals(orca);
  if (!terminals) { console.log('3. Orca 터미널 목록을 읽지 못해 CoS 상태를 모릅니다. CoS를 켜지 않고 projects.md도 고치지 않았습니다. 잠시 뒤 다시 실행하세요.'); process.exit(1); }
  let text;
  try { text = fs.readFileSync(PROJECTS, 'utf8'); } catch (e) { console.log(`3. ${PROJECTS}를 읽지 못했습니다. (${e.code || e.message})`); process.exit(1); }
  const d = decideCos(terminals, orchHandle(text), WORKTREE_DIR);
  let orch = null;
  const record = h => {
    let ok = false;
    try { ok = writeOrch(PROJECTS, h); } catch (e) { console.log(`   projects.md를 고치지 못했습니다. (${e.code || e.message})`); }
    if (!ok) console.log(`   ${PROJECTS}의 오케스트레이터 터미널 줄에 직접 적으세요: ${h}`);
  };
  if (d.live) {
    console.log('3. CoS: 이미 실행 중입니다.');
    orch = d.live;
  } else if (d.adopt) {
    record(d.adopt);
    console.log(`3. CoS: Orca가 되살린 CoS를 찾아 번호를 적었습니다. (${d.adopt})`);
    orch = d.adopt;
  } else if (d.ambiguous) {
    console.log(`3. CoS로 보이는 터미널이 여럿입니다. 하나만 남기고 닫은 뒤 다시 실행하세요. projects.md는 고치지 않았습니다.\n   ${d.ambiguous.join('\n   ')}`);
    process.exit(1);
  } else {
    if (d.others.length) console.log(`   참고: ${WORKTREE_DIR}에 제목이 CoS가 아닌 ${AGENTS.orchestrator} 터미널이 있습니다. CoS 탭 이름을 바꿨다면 새 CoS를 닫으세요.\n   ${d.others.join('\n   ')}`);
    const before = new Set(workspaceTerminals(terminals, WORKTREE_DIR).map(t => t.handle));
    const args = launchArgs('orchestrator');
    // macOS에서는 Orca가 추가하는 권한 우회 옵션 없이 agy를 실행한다.
    const direct = process.platform === 'darwin' && AGENTS.orchestrator === 'antigravity';
    const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
    const launchCos = () => direct
      ? orca(['terminal', 'create', '--worktree', WORKTREE, '--title', 'CoS',
          '--command', 'agy --model ' + quote(args[3] + '-' + args[5]) + ' --prompt-interactive ' + quote(PROMPT), '--json'])
      : orca(['agent', 'launch', ...args, '--surface', 'terminal', '--worktree', WORKTREE, '--prompt', PROMPT, '--json']);
    let r = launchCos();
    if (!r.ok && /selector_not_found/i.test(r.out) && registerWorktree()) r = launchCos();
    // 실패한 launch의 출력에 있는 번호는 믿지 않는다. 오류 문구 속 번호일 수 있다. 그때는 아래에서 새 터미널을 찾는다(AP-59 리뷰).
    let handle = r.ok ? (r.out.match(TERM_RE) || [])[0] : undefined;
    // launch가 실패나 시간 초과로 끝나도 Orca 쪽에서는 CoS가 떠 있을 수 있다. 실패로 끝내기 전에 새 터미널을 찾는다.
    // 목록을 읽지 못하면 "후보 없음"으로 본다. 다시 launch하지 않는다(AP-59).
    if (!handle) {
      let pick = { none: true };
      for (let i = 0; i < ADOPT_TRIES; i++) {
        const list = readTerminals(orca);
        pick = list ? pickLaunchedCos(before, list, WORKTREE_DIR) : { none: true };
        if (pick.handle || pick.ambiguous) break;
        if (i < ADOPT_TRIES - 1) await sleep(ADOPT_WAIT_MS);
      }
      if (pick.ambiguous) { console.log(`3. CoS를 시작했는지 판단하지 못했습니다. ${WORKTREE_DIR}에 새 터미널이 여럿 있습니다. 하나만 남기고 닫은 뒤 projects.md에 직접 적으세요.\n   ${pick.ambiguous.join('\n   ')}\nlaunch 출력: ${r.out.slice(0, 400)}`); process.exit(1); }
      if (!pick.handle) { console.log(`3. CoS를 시작하지 못했습니다.\n${r.out.slice(0, 400)}`); process.exit(1); }
      handle = pick.handle;
      console.log(`   launch 결과에 터미널 번호가 없어서 새로 뜬 터미널을 CoS로 적습니다.\n   launch 출력: ${r.out.slice(0, 400)}`);
    }
    // 터미널 번호를 바로 적어 둔다. 이 스크립트를 다시 실행해도 CoS가 두 개 생기지 않는다.
    record(handle);
    console.log(`3. CoS를 시작했습니다. (${handle})`);
    console.log('   시작 확인 창(권한 우회 등)이 뜨면 수락하지 말고 그 터미널을 닫으세요.');
    orch = handle;
    // 탭 제목을 CoS로 정한다. AI 서비스와 무관하게 Orca가 붙이는 이름이라, Orca가 되살린 CoS를 다음 실행에서 제목으로 찾을 수 있다.
    orca(['terminal', 'rename', '--terminal', handle, '--title', 'CoS', '--json']);
    // 휴대폰이나 브라우저에서 CoS에 지시할 수 있게 Remote Control을 켠다. REMOTE_CONTROL=off이면 켜지 않는다.
    // Remote Control은 Claude Code의 기능이다. CoS가 다른 AI 서비스이면 보내지 않는다.
    if (process.env.REMOTE_CONTROL !== 'off' && AGENTS.orchestrator === 'claude') {
      await sleep(8000);
      // 이름을 붙여 보내면 Claude Code 버전에 따라 이름이 CoS에 일반 메시지로 전달된다. 명령만 보낸다.
      const rc = orca(['terminal', 'send', '--terminal', handle, '--text', '/remote-control', '--enter', '--json']);
      console.log(rc.ok
        ? '   CoS에 Remote Control을 켜는 명령을 보냈습니다. Claude 앱의 Code 탭이나 claude.ai/code에서 이 세션을 엽니다.'
        : '   Remote Control을 켜는 명령을 보내지 못했습니다. CoS 탭에 /remote-control 을 직접 입력하세요.');
    }
  }
  // 사용자가 지시를 입력할 수 있게 Orca 창에서 CoS 탭을 보여 준다.
  if (orch && orca(['terminal', 'switch', '--terminal', orch, '--json']).ok) console.log('   Orca 창에 CoS 탭을 열어 두었습니다. 새 작업은 그 탭에 입력합니다.');

  // 4. 지금 상태
  const s = await get('/api/state');
  if (s) {
    const running = [];
    s.projects.forEach(p => p.tasks.filter(t => t.status === '진행 중').forEach(t => running.push(`${t.id} ${t.title} (${p.name})`)));
    const open = s.decisions.filter(d => d.status === 'open').map(d => d.id);
    console.log(`\n답할 결정: ${open.length ? open.join(', ') : '없음'}`);
    console.log(`장부에 진행 중으로 남은 작업: ${running.length ? '\n  - ' + running.join('\n  - ') : '없음'}`);
    if (running.length) console.log('  워커가 없는 작업은 PM이 첫 턴에 보고서를 읽고 다시 배정합니다.');
  }
  console.log(`\n페이지: ${urlBase()}`);
  console.log('PM은 서버의 자동 점검이 CoS에 알린 뒤 시작됩니다. 5분 안에 진행됩니다.');
})();
