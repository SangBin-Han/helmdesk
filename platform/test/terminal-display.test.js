'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { isolatedEnv } = require('./helpers/isolated-env');
const { replaceFileSync } = require('./helpers/replace-file');
const addr = i => 'term_00000000-0000-0000-0000-' + String(i).padStart(12, '0');
const dispatch = i => 'ctx_' + String(i).padStart(12, '0');
const marker = 'SYNTHETIC_PRIVATE_MARKER';
const title = '같은 이름으로 시작하는 아주 긴 한글 작업 이름으로 터미널을 구분하는 방법을 확인합니다';

const waitEpoch = Date.now() - 700000;
function fixture(ids = [1, 2]) {
  const model = { agents: [], tabs: [], workers: [], screens: {}, status: '진행 중', pm: 9, pmState: '실행 중',
    field: ids.map(dispatch).join(', ') || '없음', delay: 0 };
  for (const i of [...ids, 9]) {
    const address = addr(i);
    model.agents.push({ address, orcaSessionId: 'session' + i, taskTitle: i === 9 ? 'PM' : 'MC-7 ' + marker,
      hasLivePty: true, state: 'idle', stateStartedAt: waitEpoch,
      prompt: i === 9 ? 'You are the PM for project demo. ' + marker :
        'You are working inside Orca, a multi-agent IDE.\nYour task ID is: task_' + i +
        '\norca orchestration send --from ' + address + ' --type worker_done --task-id task_' + i +
        ' --dispatch-id ' + dispatch(i) + '\n=== TASK ===\n# MC-7 ' + marker,
      lastAssistantMessage: i === 9 ? 'PM control' : 'Quick safety check ' + marker });
    model.tabs.push({ handle: address, connected: true, orphaned: false, executionHostId: 'local',
      worktreeId: 'tree', incarnationId: 'inc' + i, preview: marker });
    if (i === 9) continue;
    model.workers.push({ dispatchId: dispatch(i), runId: 'run_' + i, taskId: 'task_' + i, terminalState: 'active',
      agentTerminalHandle: address, workerState: 'ready', dispatchStatus: 'dispatched',
      projection: { role: 'worker', host: { kind: 'local', id: 'local' }, liveness: { verdict: 'live' } },
      resource: { ownerDispatchId: dispatch(i), terminalHandle: address, worktreeId: 'tree', ownershipState: 'owned', releaseState: 'not_requested' } });
    model.screens[address] = { handle: address, status: 'running', source: 'screen', tail: ['Quick safety check:', 'Do you trust the files in this folder?', '❯ 1. Yes, I trust this folder', '  2. No, exit', '', 'Enter to confirm · Esc to cancel'], truncated: false, limited: false };
  }
  return model;
}

// Run the real HTTP handler in a disposable process. Never resolve or invoke the real CLI.
function boot() {
  const fs = require('fs'), cp = require('child_process'), { EventEmitter } = require('events');
  const model = () => JSON.parse(fs.readFileSync('fixture.json', 'utf8'));
  const log = x => fs.appendFileSync('calls', JSON.stringify(x) + '\n');
  const original = Date.now;
  Date.now = () => original() + (model().offset || 0);
  function answer(args) {
    const m = model(), verb = args.slice(0, 2).join(' '), value = flag => args[args.indexOf(flag) + 1];
    const page = (k, rows) => ({ [k]: rows, totalCount: rows.length, truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: [] } });
    if (verb === 'worktree ps') return { ...page('worktrees', [{ worktreeId: 'tree', hostId: 'local', agents: m.agents }]), ...m.ps };
    if (verb === 'terminal list') return { ...page('terminals', m.tabs), ...m.list };
    if (verb === 'terminal read') return { terminal: m.screens[value('--terminal')] };
    if (verb === 'orchestration worker-list') {
      const st = value('--terminal-state'), workers = m.workers.filter(w => w.terminalState === st);
      return { workers, scope: { source: 'all' }, page: { total: workers.length, limit: 100, hasMore: false }, ...m[st] };
    }

    throw Error('Unexpected mock command');
  }
  const realRead = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    if (/[\\/]zzz\.md$/.test(String(file)) && fs.existsSync('inject')) {
      fs.appendFileSync('trace', 'EIO\n');
      throw Object.assign(Error('synthetic'), { code: 'EIO' });
    }
    const data = realRead.call(this, file, ...args);
    if (fs.existsSync('inject') && /[\\/](projects|demo)\.md$/.test(file) &&
        /PM_OFF|종료|워커: 없음/.test(String(data))) fs.appendFileSync('trace', 'changed\n');
    return data;
  };
  let reads = 0;
  cp.spawn = (bin, args) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    const m = model(), result = answer(args);
    log({ args });
    const hold = args.includes('--full') || args[0] !== 'orchestration';
    const blocked = hold && fs.existsSync('arm') && ++reads >= Number(fs.readFileSync('arm', 'utf8') || 1);
    if (blocked) { reads = 0; fs.renameSync('arm', 'held'); }
    setImmediate(function deliver() {
      if (blocked && fs.existsSync('held')) return setTimeout(deliver, 3);
      try {
        if (args.includes('retained') && m.queryFail) throw Error();
        p.stdout.emit('data', args[1] === 'read' ? result.terminal.tail.join('\n') : JSON.stringify({ ok: true, result }));
        p.emit('close', 0);
      } catch { p.emit('close', 1); }
    });
    return p;
  };
  cp.spawnSync = () => ({ status: 1, stdout: '', stderr: '' });
  // Exercise the original two-sample algorithm explicitly, including overlapping generations.
  // Only this child has a sampling endpoint. Real reads use the separately tested collector.
  const http=require('http'),proto=http.Server.prototype,emit=proto.emit;
  const api=require(require('path').join(require('path').dirname(process.argv[1]),'state-collector'));
  let sample;
  const make=api.collector;
  api.collector=opts=>{
    sample=opts.sample;
    return make({...opts,enabled:false});
  };
  proto.emit=function(event,...args){
    if(event==='request' && args[0].url==='/test-observe'){
      const res=args[1];
      sample().then(({sessions,verifiedSessions})=>res.end(JSON.stringify({sessions,verifiedSessions})),
        ()=>res.end(JSON.stringify({sessions:[],verifiedSessions:false})));
      return true;
    }
    return emit.call(this,event,...args);
  };
  require(process.argv[1]);
}

async function isolated(t, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc7-'))) {
  const write = (file, data) => {
    // AP-116: 서버 자식이 같은 파일을 읽는 중이면 Windows rename이 EPERM을 낸다. helper가 짧게 기다렸다 다시 시도한다.
    replaceFileSync(path.join(dir, file), data);
  };
  const read = f => fs.readFileSync(path.join(dir, f), 'utf8');
  function set(m) {
    write('projects.md', '| demo | `ledger/demo.md` | Demo | `' + addr(m.pm) + '` | ' + m.pmState + ' | 없음 |\n' + (m.extra || ''));
    write('ledger/demo.md', '## MC-7 ' + title + '\n- 상태: ' + m.status + '\n- 워커: ' + m.field + '\n- 팀장: ' + (m.lead || '없음') + '\n' + (m.more || ''));
    write('settings/device.json', JSON.stringify({ mode: m.mode || 'local' }));
    write('decisions/D999.md', 'test only');
    write('fixture.json', JSON.stringify(m));
  }
  set(fixture());
  write('calls', '');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const url = 'http://127.0.0.1:' + port;
  let child, logs = '';
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'exit'); child.kill(); await closed;
    }
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
    assert.ok(!logs.includes(marker));
  });
  async function start() {
    await stop();
    child = spawn(process.execPath, ['-e', '(' + boot + ')()', require.resolve('../server')], { cwd: dir,
      env: isolatedEnv(dir, { PATH: dir, AI_TEAM_ROOT: dir, PORT: String(port), NOTIFY: 'off', SWEEP_MS: '0', ORCA_EXE: path.join(dir, 'mock-only'), SESSIONS_DIR: dir, ALL_SESSIONS_DIR: dir }) });
    child.stdout.on('data', d => { logs += d; });
    child.stderr.on('data', d => { logs += d; });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('exit', () => reject(Error(logs)));
    });
  }
  await start();
  const calls = () => read('calls').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { url, dir, set, calls, start, stop, read, write };
}

module.exports = { fixture, isolated, addr, dispatch };

async function state(h, status = 200, partial = false) {
  const observation=await (await fetch(h.url+'/test-observe')).json();
  const r = await fetch(h.url + '/api/state');
  assert.equal(r.status, status);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const raw = await r.text();
  assert.ok(!/SYNTHETIC_PRIVATE_MARKER|PM control|ctx_|task_\d|run_\d|term_|Quick safety check|session\d|inc\d|"said"|"doing"|"prompt"/.test(raw));
  const page = JSON.parse(raw);
  if (partial) {
    assert.equal(page.verifiedSessions, false);
    assert.equal(page.completed, null);
    assert.ok(page.dependencies.failures.some(f => f.source === 'ledger'));
    assert.ok(!page.projects.some(p => p.name === 'zzz'));
  }
  assert.deepEqual(page.sessions,[]);
  assert.equal(page.verifiedSessions,false);
  assert.ok(!/SYNTHETIC_PRIVATE_MARKER|PM control|ctx_|task_\d|run_\d|term_|Quick safety check|session\d|inc\d|"said"|"doing"|"prompt"/.test(JSON.stringify(observation)));
  const rows = observation.sessions;
  for (const row of rows) assert.match(row.terminalTag, /^[a-f0-9]{8}$/);
  assert.equal(new Set(rows.map(x => x.terminalTag)).size, rows.length);
  assert.ok(h.calls().every(c => ['terminal list','terminal read','worktree ps','orchestration worker-list'].includes(c.args.slice(0,2).join(' '))));
  return rows;
}
const tags = (rows, role) => rows.filter(x => x.role === role).map(x => x.terminalTag);
async function absent(h, action) {
  const r = await fetch(h.url + '/api/terminal/' + action, { method: 'POST',
    headers: { Origin: h.url, 'X-Decision-Page': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ task: 'MC-7', project: 'demo', surface: 'card', key: marker }) });
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: 'not found' });
}
if (require.main === module) {
  test('two current workers, PM, privacy, no actions, stable reorder and process restart', async t => {
    const h = await isolated(t), m = fixture();
    m.agents[2].state = 'working';
    m.agents[2].programStatus = { message: marker };
    h.set(m);
    const rows = await state(h);
    assert.equal(tags(rows, 'worker').length, 2);
    assert.equal(tags(rows, 'pm').length, 1);
    assert.equal(rows.filter(x => x.stop?.key === 'start').length, 2);
    m.agents.reverse(); m.tabs.reverse(); m.workers.reverse(); h.set(m);
    assert.deepEqual(await state(h), rows);
    await absent(h, 'switch'); await absent(h, 'candidates');
    await h.start();
    const next = await state(h);
    assert.equal(next.length, 3);
    assert.ok(next.every(x => !rows.some(y => x.terminalTag === y.terminalTag)));
  });

  // AP-78(D293 세부 항목 4): Orca가 blocked(권한 확인 창)로 알리는 워커도 멈춘 워커 줄로 보인다.
  test('AP-78: blocked worker is shown with the permission-prompt reason', async t => {
    const h = await isolated(t), m = fixture([1]);
    m.agents[0].state = 'blocked';
    m.screens[addr(1)].tail = ['Running a command'];
    h.set(m);
    const w = (await state(h)).filter(x => x.role === 'worker');
    assert.equal(w.length, 1);
    assert.equal(w[0].state, 'blocked');
    assert.deepEqual(w[0].stop, { key: 'permission', label: '권한 확인 창' });
  });

  test('partial, unknown, ended, disputed and changed assignments clear cached labels', async t => {
    const h = await isolated(t);
    const valid = fixture([1]);
    h.set(valid);
    const [tag] = tags(await state(h), 'worker');
    assert.ok(tag);
    for (const change of [
      m => m.ps = { truncated: true }, m => m.list = { totalCount: 99 },
      m => m.active = { page: { hasMore: true } }, m => m.queryFail = true,
      m => m.tabs[0].connected = false, m => m.tabs[0].orphaned = true,
      m => m.agents[0].state = 'unknown', m => m.status = '끝남',
      m => m.field += ' 끝남', m => m.field = '없음', m => m.field = '',
      m => m.more = '- 워커: 없음', m => m.more = '- 팀장: 개발 ' + dispatch(1),
      m => m.workers[0].projection.liveness.verdict = 'unknown',
      m => m.workers[0].resource.terminalHandle = addr(9), m => m.workers[0].workerState = 'succeeded',
      // AP-82: Orca가 이 워커를 다른 작업(MC-8)으로 알면 보이지 않는다. 제목에 다른 번호가 덧붙은 것만으로는 빼지 않는다(아래).
      m => { m.agents[0].taskTitle = m.agents[0].conversationName = 'MC-8'; m.agents[0].prompt = m.agents[0].prompt.replace('# MC-7', '# MC-8'); },
      m => m.agents[0].prompt += '\n--dispatch-id ' + dispatch(8),
      m => m.tabs.push(m.tabs[0]), m => m.workers.push(m.workers[0]), m => m.pm = 1,
    ]) {
      const m = fixture([1]); change(m); h.set(m);
      assert.deepEqual(tags(await state(h), 'worker'), [], String(change));
    }
    // AP-77: 이력 메모와 끝의 쉼표는 장부에서 흔한 모양이다. 끝나지 않은 ctx는 그대로 이 워커다.
    for (const field of [dispatch(1) + ', ', dispatch(1) + ' (2026-12-17 시작)', '병합 ' + dispatch(1) + ' (계획 ' + dispatch(7) + ' 2026-12-17 끝남)']) {
      h.set({ ...fixture([1]), field });
      assert.deepEqual(tags(await state(h), 'worker'), [tag], field);
    }
    // AP-77: 다른 작업의 이력 메모(장부 줄 모양의 예시)는 이 워커 줄을 지우지 않는다.
    for (const note of ['없음 (ctx_aaaa00000001, ctx_aaaa00000002, ctx_aaaa00000003, ctx_aaaa00000004 끝남)',
      '없음 (ctx_aaaa00000005 2026-12-17 끝남, 브랜치 옮기기 ctx_aaaa00000002 끝남)']) {
      h.set({ ...fixture([1]), more: '## MC-8 Old\n- 상태: 끝남\n- 워커: ' + note });
      assert.deepEqual(tags(await state(h), 'worker'), [tag], note);
    }
    // AP-82: 한 프로젝트에서 워커 하나가 여러 진행 중 작업에 적혀 있으면(EX-12/EX-13) 작업마다 한 줄씩 보인다.
    // 제목에 그 작업 번호가 둘 다 있어도, 하나만 있어도 같다.
    const shared = '## MC-8 Merge\n- 상태: 진행 중\n- 워커: 병합 ' + dispatch(1) + ' (계획 ' + dispatch(7) + ' 끝남)';
    const byTask = rows => rows.filter(x => x.role === 'worker').map(x => x.task).sort();
    h.set({ ...fixture([1]), more: shared });
    assert.deepEqual(byTask(await state(h)), ['MC-7', 'MC-8']);
    const both = fixture([1]);
    both.agents[0].taskTitle = 'MC-7 + MC-8 merge';
    h.set({ ...both, more: shared });
    const two = await state(h);
    assert.deepEqual(byTask(two), ['MC-7', 'MC-8']);
    assert.equal(new Set(two.map(x => x.terminalTag)).size, two.length);
    // AP-82: 제목에 장부와 상관없는 다른 작업 번호가 있어도(`(AP-77 follow-up)`) 이 워커다.
    const other = fixture([1]);
    other.agents[0].taskTitle = 'MC-7 Session display (MC-3 follow-up)';
    h.set(other);
    assert.deepEqual(byTask(await state(h)), ['MC-7']);
    // 제목에 장부의 작업 번호가 하나도 없으면 보이지 않는다.
    other.agents[0].taskTitle = 'MC-3 follow-up';
    other.agents[0].conversationName = '워커 MC-3';
    other.agents[0].prompt = other.agents[0].prompt.replace('# MC-7', '# MC-3');
    h.set(other);
    assert.deepEqual(tags(await state(h), 'worker'), []);
    // AP-82: 장부 줄 모양의 예시. 뒤 괄호 메모의 `끝남`(EX-38)과 괄호 안 다른 ctx의 `끝남`(AP-66)은 이 워커를 끝내지 않는다.
    for (const field of [dispatch(1) + ' (D986 삭제, 12-17 19:10 시작) (지난 3개 끝남, 이름은 `runs/EX-38/report.md`)',
      dispatch(1) + ' (중단 ' + dispatch(7) + ' 2026-12-17 로그인 만료 중지 끝남, 계획 ' + dispatch(8) + ' 끝남)',
      dispatch(1) + ' (2026-12-17 19:12 시작, MC-8 함께)']) {
      h.set({ ...fixture([1]), field });
      assert.deepEqual(tags(await state(h), 'worker'), [tag], field);
    }
    // 괄호 밖에 끝남이 있으면 끝난 워커다(`ctx (review) 끝남`, `ctx 회고 끝남`, `ctx (끝남)`).
    for (const field of [dispatch(1) + ' (review) 끝남', dispatch(1) + ' 회고 끝남', dispatch(1) + ' (끝남)']) {
      h.set({ ...fixture([1]), field });
      assert.deepEqual(tags(await state(h), 'worker'), [], field);
    }
    h.set(valid);
    assert.deepEqual(tags(await state(h), 'worker'), [tag]);
  });

  test('R6 issued, lookup and submit across changed bytes then EIO, 12 obsolete POSTs', async t => {
    const h = await isolated(t);
    h.write('ledger/zzz.md', '## ZZ-1 Other\n- 상태: 끝남\n- 워커: 없음');
    let count = 0;
    for (const target of [1,2,9]) for (const phase of ['issued','lookup','submit']) {
      const m = fixture(target === 9 ? [] : [target]);
      h.set(m);
      const before = await state(h);
      assert.equal(tags(before, target === 9 ? 'pm' : 'worker').length, 1);
      let pending;
      if (phase !== 'issued') {
        h.write('arm', '');
        pending = state(h);
        const end = Date.now() + 3000;
        while (!fs.existsSync(path.join(h.dir, 'held')) && Date.now() < end) await new Promise(r => setTimeout(r, 5));
        assert.ok(fs.existsSync(path.join(h.dir, 'held')));
      }
      h.write('trace', ''); h.write('inject', '');
      h.set({ ...m, offset: 15000, ...(target === 9 ? { pmState: '종료' } : { field: '없음' }) });
      assert.deepEqual(await state(h, 200, true), []);
      assert.match(h.read('trace'), /changed\nEIO/);
      fs.unlinkSync(path.join(h.dir, 'inject'));
      h.set(m);
      if (phase === 'lookup') assert.deepEqual(await state(h), before);
      if (pending) {
        fs.unlinkSync(path.join(h.dir, 'held'));
        assert.deepEqual(await pending, []);
      }
      for (let i = 0; i < (phase === 'lookup' ? 2 : 1); i++) {
        await absent(h, 'switch'); count++;
      }
      assert.deepEqual(await state(h), before);
    }
    assert.equal(count, 12);
    assert.ok(!h.calls().some(c => c.args[1] === 'switch'));
  });

  test('R6 unrelated historical owners, grouped and individual closure, PM and CoS', async t => {
    const h = await isolated(t);
    const m = fixture([]);
    m.extra = '오케스트레이터 터미널: ' + addr(4) + '\n| other | ledger/other.md | Other | ' + addr(8) + ' | 실행 중 | 없음 |\n';
    m.agents.push({ ...m.agents[0], address: addr(4), prompt: 'You are the orchestrator.', taskTitle: 'CoS', orcaSessionId: 'session4' });
    m.tabs.push({ ...m.tabs[0], handle: addr(4), incarnationId: 'inc4' });
    const history = field => h.write('ledger/other.md', '## ZZ-1 Neighbor\n- 상태: 끝남\n- ' + field);
    history('워커: ' + dispatch(333) + ' 끝남');
    h.set(m);
    const clean = await state(h);
    assert.deepEqual(clean.map(x => x.role).sort(), ['orchestrator', 'pm']);
    for (const offset of [0,15000,21000]) {
      h.set({ ...m, offset });
      for (const field of ['워커: 없음','워커: ' + dispatch(333) + ' 끝남','팀장: 개발 ' + dispatch(333) + ' 끝남',
        '워커: ' + dispatch(333) + ' 취소']) {
        history(field);
        assert.deepEqual(await state(h), clean);
      }
    }
    for (const sep of [', ', ' 끝남, ']) {
      const w = fixture();
      w.agents.slice(0,2).forEach(a => { a.prompt = a.prompt.replace('MC-7','MC-8'); a.taskTitle = 'MC-8'; });
      h.set({ ...w, extra: m.extra, agents: [...w.agents.slice(0,2),...m.agents], tabs: [...w.tabs.slice(0,2),...m.tabs],
        field: '없음', more: '## MC-8 Next\n- 상태: 진행 중\n- 워커: ' + w.field });
      assert.equal(tags(await state(h), 'worker').length, 2);
      h.set({ ...m, offset: 21000, more: '## MC-8 Next\n- 상태: 끝남\n- 워커: ' + dispatch(1) + sep + dispatch(2) + ' 끝남' });
      assert.deepEqual(await state(h), clean);
    }
  });

  // AP-82: Orca가 실제로 돌려주는 PM·CoS 모양. prompt는 마지막 입력, 제목은 null, 응답을 마친 상태는 done이다.
  test('PM and CoS rows come from the registry, not from the last input', async t => {
    const h = await isolated(t);
    const m = fixture([1]);
    m.extra = '오케스트레이터 터미널: ' + addr(4) + '\n';
    const pm = m.agents.find(a => a.address === addr(9));
    Object.assign(pm, { state: 'done', taskTitle: null, conversationName: 'PM demo',
      prompt: 'You have 1 orchestration message. Run `orca orchestration check --run run_0123456789ab --terminal ' + addr(9) + '`' });
    m.agents.push({ ...pm, address: addr(4), orcaSessionId: 'session4', prompt: '', conversationName: '★ CoS' });
    m.tabs.push({ ...m.tabs.at(-1), handle: addr(4), incarnationId: 'inc4' });
    h.set(m);
    const rows = await state(h);
    assert.deepEqual(rows.map(x => x.role + ':' + (x.task || x.project)).sort(), ['orchestrator:', 'pm:demo', 'worker:MC-7']);
    assert.equal(rows.find(x => x.role === 'pm').state, 'done');
    // 등록되지 않은 터미널, 꺼진 PM, 워커로 맡겨진 터미널은 PM 줄이 아니다.
    for (const change of [x => x.pm = 8, x => x.pmState = '종료',
      x => { x.workers[0].agentTerminalHandle = addr(9); x.workers[0].resource.terminalHandle = addr(9); }]) {
      const n = JSON.parse(JSON.stringify(m)); change(n); h.set(n);
      assert.deepEqual(tags(await state(h), 'pm'), [], String(change));
    }
    // 워커는 지금처럼 done 상태를 받지 않는다.
    const w = JSON.parse(JSON.stringify(m));
    w.agents[0].state = 'done';
    h.set(w);
    assert.deepEqual(tags(await state(h), 'worker'), []);
  });

  test('read between samples cannot bridge a changed worker, PM or registry', async t => {
    const h = await isolated(t);
    for (const change of [
      m => m.agents[0].orcaSessionId = 'new-worker',
      m => m.tabs[1].incarnationId = 'new-pm',
      m => m.pmState = '종료',
      m => m.extra = '| demo | x | x | ' + addr(9) + ' | 실행 중 | 없음 |',
      m => m.field = '없음',
      m => m.status = '끝남',
    ]) {
      const m = fixture([1]);
      h.set(m);
      h.write('arm', '7');
      const pending = state(h);
      const end = Date.now() + 3000;
      while (!fs.existsSync(path.join(h.dir, 'held')) && Date.now() < end) await new Promise(r => setTimeout(r, 5));
      assert.ok(fs.existsSync(path.join(h.dir, 'held')));
      change(m); h.set(m);
      fs.unlinkSync(path.join(h.dir, 'held'));
      assert.deepEqual(await pending, []);
    }
  });

  test('R5 ambiguous manager promotions fail closed across restarts and field order', async t => {
    const h = await isolated(t);
    const m = fixture([]);
    m.pm = 1; m.agents[0].address = addr(1); m.tabs[0].handle = addr(1);
    m.agents[0].taskTitle = ''; m.agents[0].lastAssistantMessage = marker;
    const open = '- 워커: ' + dispatch(1), closed = open + ' 끝남';
    // AP-82: 실제 PM은 제목이 비어 있다. 등록된 PM은 장부에 주인 없는 진행 중 ctx가 있거나 같은 ctx가 두 번 적혔을 때만 빠진다.
    for (const [fields, shown] of [['', 1], [open, 0], [open + '\n' + closed, 0], [closed + '\n' + open, 0], [closed, 1]]) {
      h.set({ ...m, more: '## MC-8 Next\n- 상태: 진행 중\n' + fields });
      await h.start();
      assert.equal(tags(await state(h), 'pm').length, shown, fields);
    }
  });

  test('four post-observation swaps with late callbacks invalidate on next observation', async t => {
    const h = await isolated(t);
    for (const [target, change] of [[2,'dismiss'],[2,'replace'],[1,'replace'],[9,'replace']]) {
      const m = fixture(target === 9 ? [] : [1,2]);
      h.set(m);
      const before = await state(h);
      // Hold the final callback after both samples have captured the original rows.
      h.write('arm', target === 9 ? '14' : '16');
      const pending = state(h);
      const end = Date.now() + 3000;
      while (!fs.existsSync(path.join(h.dir, 'held')) && Date.now() < end) await new Promise(r => setTimeout(r, 5));
      assert.ok(fs.existsSync(path.join(h.dir, 'held')));
      if (change === 'dismiss') m.screens[addr(target)].tail = ['Done'];
      else {
        m.agents.find(a => a.address === addr(target)).orcaSessionId = 'replacement' + target;
        m.tabs.find(a => a.handle === addr(target)).incarnationId = 'replacement' + target;
      }
      h.set(m);
      const after = await state(h);
      fs.unlinkSync(path.join(h.dir, 'held'));
      assert.deepEqual(await pending, []);
      assert.equal(after.length, before.length);
      if (change === 'dismiss') assert.equal(after.filter(r => r.stop).length, 1);
      else assert.equal(after.filter(r => !before.some(b => b.terminalTag === r.terminalTag)).length, 1);
      await absent(h, 'switch');
    }
  });

  test('public projection drops current and archived assignments after internal calculations', () => {
    const src = fs.readFileSync(require.resolve('../server'), 'utf8');
    const project = require('node:vm').runInNewContext('(' + src.match(/function publicProjects[^]*?\n}/)[0] + ')');
    const task = { id: 'MC-7', worker: dispatch(1), lead: addr(5), checks: [] };
    const p = { name: 'demo', tasks: [task], doneArchived: [{ ...task, archived: true }] };
    Object.defineProperty(p, 'ledgerText', { value: marker });
    const output = JSON.parse(JSON.stringify(project([p])))[0];
    assert.deepEqual(output.tasks, [{ id: 'MC-7', checks: [] }]);
    assert.deepEqual(output.doneArchived, [{ ...output.tasks[0], archived: true }]);
    assert.equal(task.worker, dispatch(1));
    assert.equal(task.lead, addr(5));
    assert.ok(!('ledgerText' in output));
  });

  test('late final inventory cannot revive an assignment after temporary ledger or registry changes', async t => {
    const h = await isolated(t);
    const m = fixture();
    m.agents.forEach(a => { a.state = 'working'; });
    m.lead = '보안 ' + dispatch(4) + ' 끝남';
    m.extra = '| other | ledger/other.md | Other | ' + addr(8) + ' | 실행 중 | 없음 |';
    m.agents.push({ ...m.agents.at(-1), address: addr(8), orcaSessionId: 'session8', prompt: 'You are the PM for project other.' });
    m.tabs.push({ ...m.tabs.at(-1), handle: addr(8), incarnationId: 'inc8' });
    h.write('ledger/other.md', '## ZZ-1 Other\n- 상태: 끝남\n- 워커: ' + dispatch(6) + ' 끝남');
    h.set(m);
    const original = await state(h);
    assert.equal(tags(original, 'pm').length, 2);
    assert.equal(tags(original, 'worker').length, 2);
    // AP-77: 다른 프로젝트 장부의 이력 메모는 어느 줄도 지우지 않는다.
    h.write('ledger/other.md', '## ZZ-1 Other\n- 상태: 끝남\n- 워커: ' + dispatch(6) + ' 끝남\n\n## ZZ-2 Old\n- 상태: 끝남\n' +
      '- 워커: 없음 (ctx_aaaa00000005 2026-12-17 끝남, 브랜치 옮기기 ctx_aaaa00000002 끝남)');
    h.set(m);
    assert.deepEqual(await state(h), original);
    for (const change of [{ field: dispatch(3) }, { field: '없음' }, { field: m.field + ' 끝남' },
      { field: dispatch(1) + ' 끝남, ' + dispatch(2) }, { field: addr(5) },
      { pm: 7 }, { pmState: '종료' }, { extra: m.extra.replace(addr(8), addr(9)) }]) {
      h.write('arm', '14');
      const late = state(h);
      const end = Date.now() + 3000;
      while (!fs.existsSync(path.join(h.dir, 'held')) && Date.now() < end) await new Promise(r => setTimeout(r, 5));
      assert.ok(fs.existsSync(path.join(h.dir, 'held')));
      h.set({ ...m, ...change });
      const changed = await state(h);
      // AP-77: 장부 한 곳이 바뀌어도 다른 프로젝트(other)의 PM 줄은 남는다. 남는 줄은 모두 원래 줄과 같다.
      const shape = changed.map(r => r.role + ':' + r.project).sort();
      assert.ok(changed.every(r => original.some(o => JSON.stringify(o) === JSON.stringify(r))));
      if (change.pm || change.pmState) {
        assert.deepEqual(changed, original.filter(r => r.role !== 'pm' || r.project !== 'demo'));
      } else if (change.field === dispatch(3)) {
        assert.deepEqual(shape, ['pm:other']);
      } else if (change.field === dispatch(1) + ' 끝남, ' + dispatch(2)) {
        assert.deepEqual(shape, ['pm:demo', 'pm:other', 'worker:demo']);
      } else if (change.extra) {
        // 등록 표에 같은 PM 터미널이 두 번 있으면 누구의 PM인지 모르므로 전체를 비운다.
        assert.deepEqual(changed, []);
      } else assert.deepEqual(shape, ['pm:demo', 'pm:other'], JSON.stringify(change));
      h.set(m);
      fs.unlinkSync(path.join(h.dir, 'held'));
      assert.deepEqual(await late, []);
      assert.deepEqual(await state(h), original);
    }
  });

  test('현재·보관 작업에서 명시된 PR만 표시한다', async t => {
    const h = await isolated(t);
    h.write('settings/tabs.json', JSON.stringify({workTypes:['development'],start:'',hidden:[],order:[]}));
    h.write('settings/integrations.json', JSON.stringify({code:'github'}));
    const day = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const first = 'https://github.com/example/first/pull/1';
    const second = 'https://github.com/example/second/pull/2';
    const record = (id, status, field) => [
      '## MC-' + id + ' Sample', '- 상태: ' + status, '- PR: ' + first,
      '- ' + field + ': https://github.com/example/' + marker + '/pull/3',
      '  - ' + field + ' ： https://github.com/example/' + marker + '/pull/4',
      '- 다음 행동: ' + second, '',
    ].join('\r\n');
    h.write('ledger/demo.md', record(1, '진행 중', '워커') + record(2, '진행 중', '팀장'));
    h.write('ledger/archive/demo-' + day.slice(0, 7) + '.md',
      record(3, '끝남 (' + day + ')', '워커') + record(4, '끝남 (' + day + ')', '팀장'));
    const response = await fetch(h.url + '/api/state');
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.ok(!raw.includes(marker));
    const [project] = JSON.parse(raw).projects;
    assert.equal(project.tasks.length, 2);
    assert.equal(project.doneArchived.length, 2);
    for (const task of [...project.tasks, ...project.doneArchived]) assert.deepEqual(task.prs, [first]);
  });
}
