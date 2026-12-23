// PM 시작 스크립트. CoS가 실행한다: node platform/start-pm.js <project>
// 프로젝트마다 Orca 워크스페이스(workspaces/<project>)를 두고 그 안에서 PM을 켠다.
// PM이 시작하는 워커도 같은 워크스페이스에 생기므로, Orca 사이드바가 프로젝트별로 세션을 묶어 보여 준다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { AGENTS, launchArgs } = require('./config');
const TERM_RE = /term_[0-9a-f-]{32,36}/;
const HANDLE_RE = /^term_[0-9a-f-]{32,36}$/;
const MAX_PMS = 6;
// 작업이 끝나도 터미널은 남을 수 있다. server.js의 readOrcaWorkers와 같은 상태를 조회한다.
const WORKER_STATES = ['active', 'reclaimable', 'retained', 'release_pending', 'release_unknown'];
// 워커 탭 제목: worker.md가 붙이는 "워커 <id>"와 Orca 기본 제목 "worker-task_…".
const WORKER_TITLE_RE = /^\s*(워커|worker[-_ ])/i;
// launch가 핸들을 돌려주지 않았을 때 새 터미널을 찾는 횟수와 간격. 대기는 모두 합쳐 25초다(마지막 확인 뒤에는 기다리지 않는다).
// launch 시간 초과(60초)와 합쳐도 호출하는 쪽의 명령 시간 제한(보통 120초) 안에 끝나게 짧게 둔다.
const ADOPT_TRIES = 6;
const ADOPT_WAIT_MS = 5000;

// 작업 공간의 PM과 워커가 쓰지 않는 claude.ai 커넥터를 끈다. 커넥터의 도구 정의는 호출마다 컨텍스트에 실린다(약 5천 토큰).
// Notion은 남긴다(작업 문서를 읽는 워커가 있다). 파일이 이미 있으면 건드리지 않으므로, 프로젝트마다 이 파일을 고쳐서 조절한다.
const OFF_CONNECTORS = ['Claude_Data', 'Claude_Docs', 'Meetings', 'Google_Slides', 'Google_Sheets', 'Google_Docs', 'Google_Calendar', 'Google_Drive', 'Gmail', 'Figma', 'Slack',
  'monday_com', 'Linear', 'Intercom', 'HubSpot', 'Canva', 'Box', 'Atlassian', 'Asana'];
function writeWorkspaceSettings(dir) {
  const file = path.join(dir, '.claude', 'settings.json');
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ permissions: { deny: OFF_CONNECTORS.map(n => 'mcp__claude_ai_' + n) } }, null, 2) + '\n');
}

// 워커가 시작 확인 창에서 멈출 수 있는 이유를 찾는다 (AP-35, D157). 알리기만 하고 설정 파일은 고치지 않는다.
// 신뢰 기록은 ~/.claude.json의 projects다. 폴더나 상위 폴더 하나가 hasTrustDialogAccepted면 신뢰된 것으로 본다(AP-35 시험).
// 이 파일은 세션들이 자주 다시 쓰므로 읽기만 하고, 키 이름과 그 값 하나 말고는 보지 않는다.
function trustWarnings(dir, home) {
  const out = [];
  let projects = {};
  // 못 읽으면(Claude Code가 다시 쓰는 중일 수 있다) 신뢰 점검은 건너뛴다.
  try { projects = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects || {}; } catch { projects = null; }
  const norm = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const ok = new Set(Object.keys(projects || {}).filter(k => projects[k] && projects[k].hasTrustDialogAccepted === true).map(norm));
  let trusted = !projects;
  for (let d = path.resolve(dir); ; d = path.dirname(d)) { if (ok.has(norm(d))) { trusted = true; break; } if (path.dirname(d) === d) break; }
  if (!trusted) out.push(`${dir}와 상위 폴더가 Claude Code에서 신뢰되지 않았습니다. 워커가 시작 확인 창에서 멈춥니다. 사람이 그 폴더에서 claude를 한 번 열어 직접 수락하세요.`);
  if (fs.existsSync(path.join(dir, '.claude', 'settings.local.json'))) out.push(`${dir}에 .claude/settings.local.json이 있습니다. 규칙을 settings.json으로 옮기세요. 이 파일이 있으면 워커가 시작 확인 창에서 멈출 수 있습니다.`);
  return out;
}

function samePath(a, b) {
  return !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// 워크스페이스 폴더에 붙은, 연결된 터미널. orphaned 값은 살아 있는 터미널에도 true로 나오므로 보지 않는다.
function workspaceTerminals(terminals, dir) {
  return (terminals || []).filter(t => t && t.connected !== false && HANDLE_RE.test(t.handle || '') && samePath(t.worktreePath, dir));
}

// 정확히 "PM <name>" 제목인가. 이 스크립트가 붙이는 이름이다.
function isPmTitle(title, name) { return String(title || '').trim() === `PM ${name}`; }

// worker-list에서 확인한 워커를 먼저 제외한다. 제목과 paneTitle은 보조 기준으로 유지한다.
function pmCandidates(terminals, dir) {
  return workspaceTerminals(terminals, dir).filter(t => t.agentIdentity === AGENTS.pm && !WORKER_TITLE_RE.test(t.title || '') && !WORKER_TITLE_RE.test(t.paneTitle || ''));
}
const byPmTitle = name => (a, b) => isPmTitle(b.title, name) - isPmTitle(a.title, name);

// 워크스페이스에 이미 떠 있는 PM 터미널. "PM <name>"인 것을 앞에 둔다.
function findLivePms(terminals, dir, name) {
  return pmCandidates(terminals, dir).sort(byPmTitle(name));
}

// 터미널 제목을 출력에 넣을 때 제어 문자를 뺀다.
function show(t) { return `${t.handle} (${String(t.title || '제목 없음').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 80)})`; }

// launch 전 목록(before: 핸들 Set)에 없던 PM 후보를 고른다.
// 결과: { handle } 하나로 정해짐, { ambiguous: [...] } 여럿이라 정할 수 없음, { none: true } 없음.
function pickLaunched(before, terminals, dir, name) {
  const fresh = pmCandidates(terminals, dir).filter(t => !before.has(t.handle));
  if (fresh.length === 1) return { handle: fresh[0].handle };
  if (fresh.length === 0) return { none: true };
  const pms = fresh.filter(t => isPmTitle(t.title, name));
  if (pms.length === 1) return { handle: pms[0].handle };
  return { ambiguous: fresh.map(show) };
}

// projects.md에서 그 프로젝트 줄의 PM 터미널과 PM 상태 칸을 고친다.
function setPmHandle(file, name, handle) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex(l => l.split('|').map(s => s.trim())[1] === name);
  if (at < 0) return false;
  const cells = lines[at].split('|');
  if (cells.length < 7) return false;
  cells[4] = ` \`${handle}\` `; cells[5] = ' 실행 중 '; lines[at] = cells.join('|');
  fs.writeFileSync(file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
  return true;
}

function listTerminals(orca) {
  return JSON.parse(orca(['terminal', 'list', '--json']).out).result.terminals;
}

// terminal list는 모든 프로젝트를 포함하므로 특정 Run이나 첫 페이지만 보면 워커를 놓친다.
function listWorkerHandles(orca) {
  const handles = new Set();
  for (const state of WORKER_STATES) {
    const seen = new Set();
    let cursor;
    do {
      const args = ['orchestration', 'worker-list', '--terminal-state', state, '--limit', '100', '--json'];
      if (cursor) args.push('--cursor', cursor);
      const r = orca(args);
      if (!r.ok) throw new Error('worker-list');
      const { workers, nextCursor, scope } = JSON.parse(r.out).result;
      if (!Array.isArray(workers) || (scope?.source && scope.source !== 'all')) throw new Error('worker-list scope');
      for (const w of workers) {
        if (!HANDLE_RE.test(w.terminal)) throw new Error('worker-list terminal');
        handles.add(w.terminal);
      }
      cursor = nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor))) throw new Error('worker-list cursor');
      seen.add(cursor);
    } while (cursor);
  }
  return handles;
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// 반환값: 종료 코드. 메시지는 log로 낸다.
function main(name, deps) {
  const { root, orca, log, home, sleep = sleepMs, tries = ADOPT_TRIES, waitMs = ADOPT_WAIT_MS } = deps;
  const fail = msg => { log(msg); return 1; };

  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) return fail('사용법: node platform/start-pm.js <project>  (프로젝트 이름은 소문자, 숫자, 하이픈)');
  const ledger = path.join(root, 'ledger', `${name}.md`);
  if (!fs.existsSync(ledger)) return fail(`장부가 없습니다: ${ledger}`);

  const file = path.join(root, 'projects.md');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const rowAt = lines.findIndex(l => l.split('|').map(s => s.trim())[1] === name);
  if (rowAt < 0) return fail(`projects.md에 ${name} 줄이 없습니다. 먼저 프로젝트를 등록하세요.`);

  const dir = path.join(root, 'workspaces', name);
  const rename = h => orca(['terminal', 'rename', '--terminal', h, '--title', `PM ${name}`, '--json']);

  // 이미 켜져 있으면 다시 켜지 않는다.
  let terminals;
  try { terminals = listTerminals(orca); } catch { return fail('Orca에 연결하지 못했습니다.'); }
  let workers;
  try { workers = listWorkerHandles(orca); } catch {
    return fail('Orca 워커 목록을 확인하지 못해 PM 시작을 보류했습니다.');
  }
  // 기존 등록, 미등록 PM 탐색, 정원 계산에 같은 기준을 쓴다.
  terminals = terminals.filter(t => !workers.has(t.handle));
  const live = new Set(terminals.filter(t => t.connected !== false).map(t => t.handle));
  const cur = (lines[rowAt].match(TERM_RE) || [])[0];
  if (cur && live.has(cur)) return fail(`${name} PM이 이미 실행 중입니다: ${cur}`);
  // projects.md에 핸들이 없어도 워크스페이스에 PM 탭이 떠 있으면 그 PM을 적고 새로 켜지 않는다.
  const running = findLivePms(terminals, dir, name);
  if (running.length) {
    const h = running[0].handle;
    if (!setPmHandle(file, name, h)) log(`projects.md의 ${name} 줄에 핸들을 적지 못했습니다. 직접 적으세요: ${h}`);
    rename(h);
    const extra = running.length > 1 ? `\n같은 워크스페이스에 PM으로 보이는 터미널이 더 있습니다: ${running.slice(1).map(show).join(', ')}` : '';
    return fail(`${name} PM이 이미 실행 중입니다: ${h} (projects.md에 적었습니다)${extra}`);
  }
  const others = lines.filter((l, i) => i !== rowAt && l.includes('|')).map(l => (l.match(TERM_RE) || [])[0]).filter(h => h && live.has(h));
  if (others.length >= MAX_PMS) return fail(`PM이 이미 ${others.length}개 실행 중입니다. 최대 ${MAX_PMS}개입니다.`);
  const agentArgs = launchArgs('pm');

  // 워크스페이스. 이미 등록된 폴더를 다시 등록해도 Orca는 같은 것을 돌려준다.
  fs.mkdirSync(dir, { recursive: true });
  writeWorkspaceSettings(dir);
  for (const w of trustWarnings(dir, home || require('os').homedir())) log(w);
  const add = orca(['repo', 'add', '--path', dir, '--kind', 'folder', '--json']);
  if (!add.ok) return fail(`워크스페이스를 등록하지 못했습니다.\n${add.out.slice(0, 400)}`);
  orca(['repo', 'unhide', '--repo', `path:${dir}`, '--json']); // 숨겨 둔 적이 있으면 다시 보이게 한다.

  // 새 터미널을 가리는 기준 목록은 launch 바로 앞에서 다시 받는다.
  try { terminals = listTerminals(orca); } catch { return fail('Orca에 연결하지 못했습니다.'); }
  const before = new Set(workspaceTerminals(terminals, dir).map(t => t.handle));
  const prompt = `You are the PM for project ${name}. Read ${path.join(root, 'harness', 'pm.md')} and follow it exactly. Your ledger is ${ledger}. Dispatch every worker and lead through ${path.join(root, 'platform', 'start-worker.js')} using the role rules in pm.md. Do your first turn now.`;
  const r = orca(['agent', 'launch', ...agentArgs, '--surface', 'terminal', '--worktree', `path:${dir}`, '--prompt', prompt, '--json']);
  // 명시적인 거절은 즉시 중단한다. 오류 메시지에 포함된 핸들은 등록하지 않는다.
  if (!r.ok && !r.timedOut && r.out) return fail(`PM을 시작하지 못했습니다.\n${r.out.slice(0, 400)}`);
  let handle = r.ok && (r.out.match(TERM_RE) || [])[0];
  if (workers.has(handle)) return fail('launch가 기존 워커 핸들을 반환해 PM으로 등록하지 않았습니다.');
  let adopted = false;

  // 응답이 없거나 시간 초과인 경우에는 새로 생긴 터미널만 확인한다.
  if (!handle) {
    let pick = { none: true };
    for (let i = 0; i < tries; i++) {
      let current;
      try { current = listTerminals(orca); } catch { current = []; }
      // launch 도중 같은 워크스페이스에 새 워커가 뜰 수 있다.
      if (workspaceTerminals(current, dir).some(t => !before.has(t.handle))) {
        try { workers = listWorkerHandles(orca); } catch {
          return fail('시작 요청 후 Orca 워커 목록을 확인하지 못해 PM 등록을 보류했습니다.');
        }
        pick = pickLaunched(before, current.filter(t => !workers.has(t.handle)), dir, name);
      }
      if (pick.handle || pick.ambiguous) break;
      if (i < tries - 1) sleep(waitMs);
    }
    if (pick.ambiguous) return fail(`PM을 시작했는지 판단하지 못했습니다. ${dir}에 새 claude 터미널이 여럿 있습니다. 하나만 남기고 닫은 뒤 다시 실행하세요.\n${pick.ambiguous.join('\n')}\nlaunch 출력: ${r.out.slice(0, 400)}`);
    if (!pick.handle) return fail(`PM을 시작하지 못했습니다.\n${r.out.slice(0, 400)}`);
    handle = pick.handle;
    adopted = true;
  }

  if (!setPmHandle(file, name, handle)) log(`projects.md의 ${name} 줄에 핸들을 적지 못했습니다. 직접 적으세요: ${handle}`);
  rename(handle);

  if (adopted) log(`launch 결과에 터미널 핸들이 없어서 워크스페이스에 새로 뜬 터미널을 PM으로 적었습니다.\nlaunch 출력: ${r.out.slice(0, 400)}`);
  log(`PM ${name} 시작: ${handle}`);
  log(`워크스페이스: ${dir}`);
  log('시작 확인 창(권한 우회 등)이 뜨면 수락하지 말고 그 터미널을 닫으세요.');
  return 0;
}

module.exports = { trustWarnings, samePath, workspaceTerminals, show, isPmTitle, pmCandidates, findLivePms, pickLaunched, setPmHandle, main };

if (require.main === module) {
  const { ORCA } = require('./config');
  const orca = args => {
    const r = spawnSync(ORCA, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    const why = r.error ? `\n(${r.error.code || r.error.message})` : r.signal ? `\n(signal ${r.signal})` : '';
    return { ok: r.status === 0, timedOut: r.error?.code === 'ETIMEDOUT', out: `${r.stdout || ''}${r.stderr || ''}${why}` };
  };
  const root = process.env.AI_TEAM_ROOT || path.resolve(__dirname, '..');
  process.exit(main(process.argv[2] || '', { root, orca, log: m => console.log(m) }));
}
