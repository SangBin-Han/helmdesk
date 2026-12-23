// 페이지 서버 자동 재시작 도우미 (AP-66, D263). 서버는 자기 자신을 다시 켤 수 없다(새 서버가 같은 포트를 써야 한다).
// 그래서 서버가 이 스크립트를 분리된 프로세스로 띄우고 스스로 종료한다. 이 스크립트가 나머지 순서를 맡는다.
//
//   node platform/restart.js <요청 파일>      요청 파일: reports/restart-request.json (서버가 쓴다)
//
// 순서: 받았다고 알림 → 포트가 비기를 기다림(최대 20초) → 새 decision-page 터미널에서 새 서버 시작 →
// /api/version의 실행 중 커밋이 새 커밋인지 30초 동안 확인 → 성공하면 이전 터미널을 닫는다.
// 실패하면 새 터미널을 닫고 이전 버전 폴더(worktrees/ai-team/_server-prev)의 서버를 켠다. 실패 기록은 reports/restart-failed.json에 쓴다.
// 이전 버전도 켜지지 않으면 더 시도하지 않고 CoS에 알린다. 이때는 사람이 start.sh를 실행해야 한다.
// 포트 확인과 프로세스 확인은 Node 코드로만 한다. 운영체제 명령(taskkill, kill)을 쓰지 않는다.
//
// 서버도 이 모듈을 불러 파일 이름과 읽기·쓰기 함수를 쓴다. 불러올 때는 아무것도 실행하지 않는다.
'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');
const { createLane } = require('./run-child');

const PREV_DIR = ['worktrees', 'ai-team', '_server-prev'];
const FILES = {
  request: 'restart-request.json', // 서버 → 도우미: 재시작 요청
  status: 'restart-status.json', // 도우미 → 서버: 요청을 받았다(서버는 이것을 본 뒤에 종료한다)
  last: 'restart-last.json', // 도우미 → 새 서버: 결과. 새 서버가 reports/<날짜>.jsonl에 한 줄 남기고 지운다.
  failed: 'restart-failed.json', // 새 버전이 켜지지 않은 기록. 배너와 "같은 커밋으로 다시 시도하지 않음"에 쓴다.
  state: 'server-state.json', // 서버 메모리 상태. 새 서버가 읽고 지운다. 30분이 넘으면 쓰지 않는다.
};
const STATE_MAX_MS = 30 * 60000;
// 재시작을 이만큼 넘게 기다리면 내 할 일에 "재시작 대기 중" 카드를 보인다 (AP-66, D336: 6시간 → 1시간).
const WAIT_CARD_MS = 3600000;
const waitCardDue = (state, since, now) => state === 'waiting' && !!since && now - since > WAIT_CARD_MS;
const HEX_RE = /^[0-9a-f]{40}$/;
const TERM_RE = /term_[0-9a-f-]{36}/;
// 새 서버에 넘기는 환경 변수. 서버가 받은 값만 그대로 넘긴다. AI_TEAM_CODE_ROOT는 되돌린 서버에만 넣는다.
// AI_TEAM_PAGE_SERVER: start.js의 startServer()만 넣는 표지. 이 표지가 있는 서버만 자동 재시작을 기본으로 켠다.
const PASS_ENV = ['AI_TEAM_PAGE_SERVER', 'AI_TEAM_ROOT', 'PORT', 'ORCA_EXE', 'SWEEP_MS', 'NOTIFY', 'COLLECT_AT', 'AUTO_RESTART_MS', 'AUTO_RESTART_CONFIRM_MS', 'NODE_OPTIONS'];

const file = (root, name) => path.join(root, 'reports', FILES[name]);
function readJson(p) { try { const v = JSON.parse(fs.readFileSync(p, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } }
function writeJson(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const tmp = `${p}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, p); }
function remove(p) { try { fs.unlinkSync(p); } catch { /* 없다. */ } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = h => String(h || '').slice(0, 7);

// 서버 메모리 상태 읽기. 30분이 넘었거나 깨진 파일은 쓰지 않는다. 읽은 파일은 지운다(다음 시작 때 다시 쓰지 않게).
function takeState(root, now = Date.now()) {
  const p = file(root, 'state');
  const v = readJson(p);
  remove(p);
  if (!v || !Number.isFinite(Date.parse(v.savedAt)) || now - Date.parse(v.savedAt) > STATE_MAX_MS || now < Date.parse(v.savedAt) - 60000) return null;
  return v;
}

// 이 커밋(과 설정)으로는 다시 시도하지 않는가. 실패 기록과 지금 HEAD·설정이 같으면 참이다.
function failedBefore(failed, head, configHash) {
  return !!(failed && failed.commit && failed.commit === head && (failed.configHash || '') === (configHash || ''));
}

// 장부의 `- 화면 확인: <볼 것> (커밋 <해시>)` 줄. 작업 제목(`## AP-66 ...`) 아래에 있는 줄만 그 작업의 것으로 본다.
const SCREEN_RE = /^- 화면 확인:\s*(.+?)\s*\(커밋\s+([0-9a-f]{7,40})\)\s*$/;
function screenLines(ledgerText) {
  const out = [];
  let task = '';
  for (const line of String(ledgerText || '').replace(/\r\n/g, '\n').split('\n')) {
    const h = line.match(/^##\s+([A-Z]{1,6}-\d{1,4})\b/);
    if (h) { task = h[1]; continue; }
    if (/^##\s/.test(line)) { task = ''; continue; }
    const m = line.match(SCREEN_RE);
    if (m && task) out.push({ task, what: m[1].slice(0, 300), commit: m[2], line: line.trim() });
  }
  return out;
}

// 이전 버전 폴더를 실행 중인 커밋으로 새로 만든다. 이미 있으면 지우고 만든다. 실패하면 이유를 돌려준다.
// AP-135: 페이지 서버가 부르므로 비동기다. git이 시간 안에 끝나지 않으면 실패로 돌려주고 재시작하지 않는다.
const archiveLane = createLane();
async function archivePrev(root, head) {
  const dir = path.join(root, ...PREV_DIR);
  const git = (args, cwd = root) => archiveLane.run('git', ['-C', cwd, ...args], { timeout: 60000 });
  if (fs.existsSync(dir)) {
    const cur = await git(['rev-parse', 'HEAD'], dir);
    if (cur.ok && cur.out.trim() === head) {
      try { fs.copyFileSync(path.join(root, 'platform', 'config.json'), path.join(dir, 'platform', 'config.json')); } catch { /* 없다. */ }
      return { ok: true, dir };
    }
    if (cur.timedOut) return { ok: false, dir, reason: 'git이 시간 안에 끝나지 않았습니다.' };
    const gone = await git(['worktree', 'remove', '--force', dir]);
    if (gone.timedOut) return { ok: false, dir, reason: 'git이 시간 안에 끝나지 않았습니다.' };
    if (fs.existsSync(dir)) await fs.promises.rm(dir, { recursive: true, force: true });
    await git(['worktree', 'prune']);
  }
  const r = await git(['worktree', 'add', '--detach', dir, head]);
  if (!r.ok) return { ok: false, dir, reason: r.timedOut ? 'git이 시간 안에 끝나지 않았습니다.' : `${r.out}${r.err}`.trim().slice(0, 400) };
  // platform/config.json은 git에 없다. 되돌린 서버가 같은 설정으로 켜지도록 복사한다.
  try { fs.copyFileSync(path.join(root, 'platform', 'config.json'), path.join(dir, 'platform', 'config.json')); } catch { /* 설정 파일이 없으면 기본값으로 켜진다. */ }
  return { ok: true, dir };
}

// 자동 재시작 판정 주기(ms). 0이면 끈다. AUTO_RESTART_MS를 주면 그 값을 쓴다.
// 기본값은 세 조건을 모두 만족할 때만 켠다.
// 1. start.js(start.sh)나 restart.js가 decision-page 터미널에 켠 서버다(AI_TEAM_PAGE_SERVER=1).
//    터미널에서 `node platform/server.js`로 직접 켠 서버는 이 표지가 없다. 그런 서버가 재시작하면 켠 사람의 터미널(SELF)을 닫는다.
// 2. 데이터 폴더와 지켜보는 코드 폴더가 같다.
// 3. 그 폴더가 저장소의 메인 checkout(worktree가 아님)이다.
// 그래서 워커나 팀장이 clone, worktree, 시험 데이터로 켠 서버 사본은 스스로 재시작하지 않는다(그 사본이 워커 터미널을 닫지 않게).
// 되돌린 서버는 restart.js가 표지를 넘기고 AI_TEAM_ROOT와 AI_TEAM_CODE_ROOT가 모두 실제 폴더라 계속 켜진다.
function autoInterval({ env = {}, dataRoot, watchRoot, gitDir, commonDir }) {
  if (env.AUTO_RESTART_MS != null && env.AUTO_RESTART_MS !== '') { const n = Number(env.AUTO_RESTART_MS); return Number.isFinite(n) && n > 0 ? n : 0; }
  if (env.SWEEP_MS === '0') return 0;
  if (env.AI_TEAM_PAGE_SERVER !== '1') return 0;
  const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (!same(dataRoot, watchRoot)) return 0;
  if (!gitDir || !commonDir || !same(path.resolve(watchRoot, gitDir), path.resolve(watchRoot, commonDir))) return 0;
  return 10000;
}
function gitDirs(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-dir', '--git-common-dir'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const [gitDir, commonDir] = r.status === 0 ? r.stdout.trim().split(/\r?\n/) : [];
  return { gitDir, commonDir };
}

// ---- 이하 도우미 프로세스 ----
function portBusy(port) {
  return new Promise(resolve => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.setTimeout(1500);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('timeout', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
async function waitFree(port, pid, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (!(pid && alive(pid)) && !await portBusy(port)) return true;
  return !await portBusy(port);
}
async function version(port) {
  try { const r = await fetch(`http://127.0.0.1:${port}/api/version`, { redirect: 'error', signal: AbortSignal.timeout(3000) }); return r.ok ? await r.json() : null; } catch { return null; }
}
// 새 서버가 head로 응답하면 참이다. root를 주면 head를 조상으로 가진 커밋도 받는다:
// 요청한 뒤 시작하기 전에 메인 checkout에 커밋이 더 생기면(예: 회고 워커의 커밋) 새 서버는 더 새 커밋으로 켜진다. 그것은 실패가 아니다.
function isAncestor(root, a, b) { return spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', a, b], { windowsHide: true, timeout: 5000 }).status === 0; }
async function waitHead(port, head, ms = 30000, root = '') {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    const v = await version(port);
    const h = v && v.running && v.running.head;
    if (h && (h === head || (root && HEX_RE.test(h) && isAncestor(root, head, h)))) return h;
  }
  return '';
}

async function main(reqFile) {
  const req = readJson(reqFile);
  if (!req || !HEX_RE.test(req.from || '') || !HEX_RE.test(req.to || '') || !Number.isInteger(req.port) || !req.root || !req.codeRoot) {
    console.error('재시작 요청 파일이 올바르지 않습니다.'); process.exit(2);
  }
  const root = req.root, logFile = path.join(root, 'reports', 'restart.log');
  const log = msg => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} [${req.id}] ${msg}\n`, 'utf8'); } catch { /* 기록하지 못해도 계속한다. */ } };
  writeJson(file(root, 'status'), { id: req.id, pid: process.pid, at: new Date().toISOString(), state: 'started' });
  log(`시작: ${short(req.from)} → ${short(req.to)}, 포트 ${req.port}`);

  // ORCA_EXE를 이 프로세스에서도 쓰도록 start.js보다 먼저 넣는다.
  if (req.env && req.env.ORCA_EXE) process.env.ORCA_EXE = req.env.ORCA_EXE;
  process.env.PORT = String(req.port);
  const { startServer } = require('./start');
  const { ORCA } = require('./config');
  const orca = args => { const r = spawnSync(ORCA, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 }); return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` }; };
  const close = h => { if (h) { const r = orca(['terminal', 'close', '--terminal', h, '--json']); log(`터미널 닫기 ${h}: ${r.ok ? '성공' : r.out.slice(0, 200)}`); } };
  const tail = h => {
    if (!h) return '';
    const r = orca(['terminal', 'read', '--terminal', h, '--limit', '40']);
    return r.out.split(/\r?\n/).slice(-40).join('\n').slice(-6000);
  };
  const env = {};
  for (const k of PASS_ENV) if (req.env && typeof req.env[k] === 'string' && req.env[k]) env[k] = req.env[k];
  const up = () => portBusy(req.port);
  const finish = result => { writeJson(file(root, 'last'), { id: req.id, at: new Date().toISOString(), from: req.from, to: req.to, result }); };

  // CoS에 한 번 알린다. 서버가 없을 때만 쓴다(서버가 있으면 서버가 restart-failed.json을 보고 알린다).
  const notifyCos = text => {
    const cos = ((() => { try { return fs.readFileSync(path.join(root, 'projects.md'), 'utf8'); } catch { return ''; } })()
      .split(/\r?\n/).find(l => l.startsWith('오케스트레이터 터미널:')) || '').match(TERM_RE);
    if (!cos || req.env?.NOTIFY === 'off') return false;
    const r = orca(['terminal', 'send', '--terminal', cos[0], '--text', text, '--enter', '--json']);
    log(`CoS 알림: ${r.ok ? '보냄' : r.out.slice(0, 200)}`);
    return r.ok;
  };

  if (!await waitFree(req.port, req.serverPid)) {
    // 포트가 비지 않았다. 아무것도 켜지 않는다. 이전 서버는 받았다는 알림을 본 뒤 스스로 종료하므로,
    // 그 프로세스가 끝났다면 포트는 다른 프로그램이 쓰고 있고 페이지 서버는 없다. 그때는 실패로 기록하고 CoS에 알린다.
    log('이전 서버의 포트가 20초 안에 비지 않았습니다. 새 서버를 켜지 않습니다.');
    writeJson(file(root, 'status'), { id: req.id, pid: process.pid, at: new Date().toISOString(), state: 'gave-up' });
    if (!(req.serverPid && alive(req.serverPid))) {
      const failed = { at: new Date().toISOString(), commit: req.to, configHash: req.configHash || '', prev: req.from,
        reason: `이전 서버는 종료했지만 포트 ${req.port}가 20초 안에 비지 않아 새 서버를 켜지 않았습니다.`, output: '', prevFailed: true, notified: false };
      failed.notified = notifyCos(`Page server auto-restart gave up: the old server exited but port ${req.port} stayed busy, so no page server is running. Read ${file(root, 'failed')} and tell the human to run start.sh.`);
      writeJson(file(root, 'failed'), failed);
      finish('down');
    }
    return;
  }

  // 1. 새 버전
  const fresh = await startServer(path.join(req.codeRoot, 'platform', 'server.js'), env, up);
  log(`새 서버 터미널: ${fresh.ok ? fresh.handle : '만들지 못함 ' + fresh.out.slice(0, 200)}`);
  const got = fresh.ok ? await waitHead(req.port, req.to, 30000, req.codeRoot) : '';
  if (got) {
    remove(file(root, 'failed'));
    finish('ok');
    log(got === req.to ? '성공' : `성공 (그 사이 HEAD가 ${short(got)}로 바뀌어 그 커밋으로 켜짐)`);
    if (req.oldTerm && req.oldTerm !== fresh.handle) close(req.oldTerm);
    return;
  }

  // 2. 새 버전이 켜지지 않았다. 출력을 남기고 새 터미널을 닫는다.
  const output = tail(fresh.handle) || fresh.out.slice(-6000);
  const reason = !fresh.ok ? '새 서버 터미널을 만들지 못했습니다.' : '새 서버가 30초 안에 새 커밋으로 응답하지 않았습니다.';
  close(fresh.handle);
  const failed = { at: new Date().toISOString(), commit: req.to, configHash: req.configHash || '', prev: req.from, reason, output, prevFailed: false, notified: false };
  writeJson(file(root, 'failed'), failed); // 터미널을 닫기 전에 쓴다.
  log(`실패: ${reason}`);

  // 3. 이전 버전으로 되돌린다. 데이터는 실제 폴더를 쓰고, 지켜보는 코드 폴더도 실제 폴더로 둔다.
  let back = { ok: false, out: '' };
  if (await waitFree(req.port, 0) && req.prevDir && fs.existsSync(path.join(req.prevDir, 'platform', 'server.js'))) {
    back = await startServer(path.join(req.prevDir, 'platform', 'server.js'), { ...env, AI_TEAM_ROOT: env.AI_TEAM_ROOT || root, AI_TEAM_CODE_ROOT: req.codeRoot }, up);
    log(`이전 버전 터미널: ${back.ok ? back.handle : '만들지 못함 ' + back.out.slice(0, 200)}`);
  } else log('포트가 비지 않았거나 이전 버전 폴더가 없습니다.');
  if (back.ok && await waitHead(req.port, req.from)) {
    finish('rolled-back');
    log('이전 버전으로 되돌림');
    if (req.oldTerm && req.oldTerm !== back.handle) close(req.oldTerm);
    return;
  }

  // 4. 이전 버전도 켜지지 않았다. 더 시도하지 않는다.
  close(back.handle);
  failed.prevFailed = true;
  failed.prevOutput = back.ok ? tail(back.handle) : back.out.slice(-2000);
  writeJson(file(root, 'failed'), failed);
  finish('down');
  log('이전 버전도 켜지지 않았습니다. 사람이 start.sh를 실행해야 합니다.');
  notifyCos(`Page server auto-restart failed: new commit ${short(req.to)} and previous commit ${short(req.from)} both did not start. Read ${file(root, 'failed')} and tell the human to run start.sh.`);
}

module.exports = { autoInterval, gitDirs, waitHead, FILES, PREV_DIR, STATE_MAX_MS, WAIT_CARD_MS, waitCardDue, PASS_ENV, file, readJson, writeJson, remove, takeState, failedBefore, screenLines, archivePrev };

if (require.main === module) main(process.argv[2]).catch(e => {
  try { fs.appendFileSync(path.join(path.dirname(path.dirname(process.argv[2] || '.')), 'reports', 'restart.log'), `${new Date().toISOString()} 오류: ${e && e.stack || e}\n`); } catch { /* 없다. */ }
  process.exit(1);
});
