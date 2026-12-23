'use strict';
// AP-78 (D293): 가짜 Orca로 서버 전체를 띄워 멈춘 작업 감지의 알림과 카드 표시를 본다.
// 서버는 임시 폴더, 다른 포트로 뜨고, Orca 호출은 같은 프로세스 안에서 가짜로 바꾼다. 실제 Orca, PM, 4517 서버에는 아무것도 보내지 않는다.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { isolatedEnv } = require('./helpers/isolated-env');

const addr = i => 'term_00000000-0000-0000-0000-' + String(i).padStart(12, '0');
const ctx = i => 'ctx_' + String(i).repeat(12).slice(0, 12);

// 시험 프로세스 안에서 실행한다. child_process를 가짜로 바꾸고 첫 점검(15초 뒤)을 앞당긴 뒤 server.js를 읽는다.
function boot() {
  const fs = require('fs'), cp = require('child_process'), { EventEmitter } = require('events');
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms === 15000 ? 300 : ms, ...a);
  const model = () => JSON.parse(fs.readFileSync('fixture.json', 'utf8'));
  function answer(args) {
    const m = model(), verb = args.slice(0, 2).join(' '), value = f => args[args.indexOf(f) + 1];
    if (verb === 'terminal list') return { ok: true, result: { terminals: m.tabs } };
    if (verb === 'worktree ps') return { ok: true, result: { worktrees: [{ worktreeId: 'tree', hostId: 'local', agents: m.agents }], totalCount: 1, truncated: false } };
    if (verb === 'terminal read') return (m.screens || {})[value('--terminal')] || 'screen of ' + value('--terminal');
    if (verb === 'terminal send' || verb === 'terminal rename') return { ok: true, result: {} };
    if (verb === 'orchestration worker-list') {
      if (m.failWorkerList) return null; // Orca 목록 읽기 실패(시간 초과 등)

      const workers = m.workers.filter(w => w.terminalState === value('--terminal-state'));
      return { ok: true, result: { workers, scope: { source: 'all' }, page: { total: workers.length, limit: 100, hasMore: false } } };
    }
    return null;
  }
  const fake = args => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    fs.appendFileSync('calls', JSON.stringify({ args }) + '\n');
    const out = answer(args || []);
    setImmediate(() => {
      if (out == null) return p.emit('close', 1);
      p.stdout.emit('data', typeof out === 'string' ? out : JSON.stringify(out));
      p.emit('close', 0);
    });
    return p;
  };
  // AP-135: 서버는 git도 spawn으로 읽는다. 시작할 때처럼 실패로 답하고 Orca 호출 기록에는 넣지 않는다.
  cp.spawn = (bin, args) => { if (bin === 'git') throw Error('git 없음'); return fake(args); };
  cp.spawnSync = () => ({ status: 1, stdout: '', stderr: '' });
  require(process.argv[1]);
}

test('멈춘 작업을 PM과 CoS에 한 번씩 알리고 카드에 표시한다. 재시작·종료·워커 시작 명령은 없다', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap78-sweep-'));
  const write = (f, data) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), data); };
  const hourAgo = (Date.now() - 3600000) / 1000;
  write('projects.md', '오케스트레이터 터미널: `' + addr(8) + '`\n\n| demo | `ledger/demo.md` | Demo | `' + addr(9) + '` | 실행 중 | 없음 |\n');
  write('ledger/demo.md', [
    '## EX-11 보고를 마친 작업', '- 상태: 진행 중', '- 기다리는 대상: 없음', `- 워커: 없음 (마지막: ${ctx(1)} 보고서 작성 뒤 로그인 만료로 멈춤 끝남)`, '',
    '## EX-22 워커 칸이 빈 작업', '- 상태: 진행 중', '- 기다리는 대상: 없음', '- 워커:', '',
    '## AP-64 팀장이 점검 중인 작업', '- 상태: 진행 중', '- 기다리는 대상: 없음', `- 워커: 없음 (${ctx(2)} 끝남)`, `- 팀장: 보안 ${ctx(3)}`, '',
    '## EX-35 확인 창에서 멈춘 워커', '- 상태: 진행 중', '- 기다리는 대상: 없음', `- 워커: ${ctx(4)}`, '',
    '## EX-12 로그인이 끊긴 워커', '- 상태: 진행 중', '- 기다리는 대상: 없음', `- 워커: ${ctx(5)}`, '',
  ].join('\n'));
  fs.utimesSync(path.join(dir, 'ledger/demo.md'), hourAgo, hourAgo);
  write('runs/EX-11/report.md', '# 보고\n');
  const repAt = (Date.now() - 40 * 60000) / 1000;
  fs.utimesSync(path.join(dir, 'runs/EX-11/report.md'), repAt, repAt);
  write('settings/device.json', JSON.stringify({ mode: 'local' }));
  write('fixture.json', JSON.stringify({
    tabs: [addr(8), addr(9), addr(3), addr(4), addr(5)].map(handle => ({ handle, connected: true })),
    // Orca의 prompt는 마지막 입력이다(AP-82). 워커 머리말이 아니어도 터미널 핸들로 찾아야 한다.
    agents: [{ address: addr(9), prompt: 'You are the PM for project demo.', state: 'idle', stateStartedAt: Date.now() - 60000, hasLivePty: true },
      { address: addr(4), prompt: 'You have 1 orchestration message', state: 'blocked', stateStartedAt: Date.now() - 3 * 60000, hasLivePty: true },
      { address: addr(5), prompt: 'You are a worker started by Orca', state: 'idle', stateStartedAt: Date.now() - 5 * 60000, hasLivePty: true,
        lastAssistantMessage: 'Login reached its time limit 문구는 응답 글에만 있으면 판정에 쓰지 않는다' },
      { address: addr(3), prompt: 'You have 1 orchestration message', state: 'idle', stateStartedAt: Date.now() - 5 * 60000, hasLivePty: true }],
    screens: { [addr(5)]: '  ⎿  Login reached its time limit · Please run /login\n> ' },
    workers: [3, 4, 5].map(i => ({ dispatchId: ctx(i), state: 'running', terminal: addr(i), terminalState: 'active' })),
  }));
  write('calls', '');

  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  let logs = '';
  const child = spawn(process.execPath, ['-e', '(' + boot + ')()', require.resolve('../server')], { cwd: dir,
    env: isolatedEnv(dir, { PATH: dir, AI_TEAM_ROOT: dir, PORT: String(port), NOTIFY: 'on', SWEEP_MS: '1500',
      ORCA_EXE: path.join(dir, 'mock-only'), GH_EXE: path.join(dir, 'mock-only'), SESSIONS_DIR: dir, ALL_SESSIONS_DIR: dir }) });
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  t.after(async () => {
    // 이 시험이 띄운 서버만 PID로 끈다.
    if (child.exitCode === null && !child.signalCode) { const closed = once(child, 'exit'); process.kill(child.pid); await closed; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l).args);
  const sends = to => calls().filter(a => a[0] === 'terminal' && a[1] === 'send' && a[a.indexOf('--terminal') + 1] === to).map(a => a[a.indexOf('--text') + 1]);
  const sweeps = () => calls().filter(a => a[0] === 'terminal' && a[1] === 'list').length;
  const until = async (ok, ms = 20000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw Error('시간 초과\n' + logs); await new Promise(r => setTimeout(r, 100)); } };

  // 첫 점검: PM에게 한 줄, CoS sweep 줄에 항목 두 개.
  await until(() => sends(addr(8)).length >= 1);
  const pm = sends(addr(9));
  assert.deepEqual(pm, ['Stalled: EX-11 worker report is in runs/EX-11/report.md but the ledger has not changed for 60 min; ' +
    'EX-22 in progress but no worker or lead is running (ledger unchanged for 60 min); ' +
    'EX-35 worker terminal waiting at a permission prompt (Orca: blocked); EX-12 worker terminal stopped: login expired. Follow the Stalled rule in pm.md.']);
  assert.match(sends(addr(8))[0], /stalled EX-11 \(demo\): report; stalled EX-22 \(demo\): noworker; stalled EX-35 \(demo\): blocked; stalled EX-12 \(demo\): login/);
  assert.doesNotMatch(sends(addr(8))[0], /AP-64/);

  // 두 번 더 점검해도 같은 메시지를 다시 보내지 않는다.
  const n = sweeps();
  await until(() => sweeps() >= n + 2);
  assert.equal(sends(addr(9)).length, 1);
  assert.equal(sends(addr(8)).filter(x => x.includes('stalled ')).length, 1);

  // 카드 표시.
  const state = () => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/api/state' }, res => {
    let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve(JSON.parse(d)));
  }).on('error', reject));
  const body = await state();
  const tasks = Object.fromEntries(body.projects.find(p => p.name === 'demo').tasks.map(x => [x.id, x.stalled]));
  assert.equal(tasks['EX-11'].key, 'report');
  assert.equal(tasks['EX-11'].label, '보고 후 장부 그대로');
  assert.equal(tasks['EX-22'].label, '워커 없음');
  assert.equal(tasks['AP-64'], undefined);
  assert.equal(tasks['EX-35'].label, '확인 창 대기');
  assert.equal(tasks['EX-12'].label, '로그인 만료');
  assert.equal(body.lifecycle.stall.count, 4);
  // 화면 글은 페이지로 보내지 않는다.
  assert.doesNotMatch(JSON.stringify(body), /Please run \/login/);

  // F2: Orca 워커 목록을 읽지 못한 점검은 판정하지 못한 것이다. 표시와 보낸 기록을 그대로 두고, 다시 읽히면 같은 알림을 또 보내지 않는다.
  const fx = JSON.parse(fs.readFileSync(path.join(dir, 'fixture.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify({ ...fx, failWorkerList: true }));
  const m = sweeps();
  await until(() => sweeps() >= m + 2);
  const during = await state();
  assert.equal(during.lifecycle.stall.count, 4);
  assert.equal(during.projects.find(p => p.name === 'demo').tasks.find(x => x.id === 'EX-22').stalled.label, '워커 없음');
  fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify(fx));
  const k = sweeps();
  await until(() => sweeps() >= k + 2);
  assert.equal(sends(addr(9)).length, 1);
  assert.equal(sends(addr(8)).filter(x => x.includes('stalled ')).length, 1);

  // 가짜 Orca가 받은 명령은 읽기, 탭 이름, 메시지 보내기뿐이다. 다시 시작·종료·워커 시작이 없다.
  const allowed = new Set(['terminal list', 'terminal read', 'terminal send', 'terminal rename', 'orchestration worker-list', 'worktree ps']);
  const bad = calls().filter(a => !allowed.has(a.slice(0, 2).join(' ')) && a[0] !== 'pr' && a[0] !== 'api' && a[0] !== 'auth');
  assert.deepEqual(bad, []);
});
