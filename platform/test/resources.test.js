// 리소스 API의 운영 서버를 띄우지 않고 실제 수집 분기와 캐시를 시험한다.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const block = src.slice(src.indexOf('let lastSample = null;'), src.indexOf('// ---- 구조:', src.indexOf('let lastSample = null;')));
const handle = 'term_11111111-1111-1111-1111-111111111111';
const sample = { at: 10000, sessions: [{ cpuPct: null, memMB: 10 }] };
const psList = require('../ps-list');
// ps-list.js의 줄 형식으로 바꾼다. null이면 잘못된 출력을 흉내 낸다.
const b64 = v => Buffer.from(String(v ?? ''), 'utf8').toString('base64');
const psOut = rows => rows ? ['PSLIST 1', ...rows.map(r => [r.i, r.p, r.w, r.c, b64(r.n), b64(r.l)].join(' ')), 'END', ''].join('\n') : 'not a list';
function mock(platform, rows, mac = async () => sample, projects) {
  let now = 100000;
  const calls = [];
  const context = {
    require: id => { if (id === './ps-list') return psList; assert.equal(id, './macos-resources'); return { collect: mac }; },
    process: { platform }, AGENTS: { worker: 'codex' }, Date: class extends Date { static now() { return now; } },
    os: { cpus: () => Array(4).fill({ times: { idle: now / 2, user: now / 2 } }), totalmem: () => 2 ** 30, freemem: () => 2 ** 29 },
    projectState: () => context.state(),
    state: () => ({ projects: projects || [{ name: 'example', tasks: [{ id: 'XX-1', title: '검사', worker: 'ctx_ab' }] }] }),
    allTasks: p => p.tasks, pmTerminals: () => ({}), orchestratorTerminal: () => null, ORCA: 'orca',
    orca: async () => ({ ok: true, out: JSON.stringify({ result: { workers: [{ dispatchId: 'ctx_ab', terminal: handle, state: 'ready' }] } }) }),
    spawn: (file, args) => {
      calls.push([file, args]);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(psOut(rows)));
        child.emit('close', 0);
      });
      return child;
    },
    setTimeout, clearTimeout, Buffer,
  };
  vm.runInNewContext(block, context);
  return { get: () => context.resources(), advance: () => { now += 10000; }, calls, context };
}

test('macOS에서 미지원 오류 대신 수집기를 실행하고 동시 호출을 병합한다', async () => {
  let n = 0;
  const api = mock('darwin', [], async () => { n++; return sample; });
  const [one, two] = await Promise.all([api.get(), api.get()]);
  assert.equal(one.error, undefined);
  assert.equal(one.sessions[0].memMB, 10);
  assert.equal(two.sessions.length, 1);
  assert.equal(n, 1);
  assert.equal(api.calls.length, 0);
});

test('Windows PowerShell의 단위와 역할, 장부, 캐시, 세션 외 프로그램을 유지한다', async () => {
  const rows = [
    { i: 1, p: 0, n: 'codex.exe', w: 2 ** 20, c: 1e7, l: 'You are a worker started by Orca ctx_ab SYNTHETIC_PRIVATE' },
    { i: 2, p: 1, n: 'node.exe', w: 2 ** 21, c: 2e7 },
    { i: 3, p: 0, n: 'codex.exe', w: 0, c: 0, l: 'You are the PM for project example' },
    { i: 4, p: 0, n: 'codex.exe', w: 0, c: 0, l: 'You are the orchestrator. Read' },
    { i: 5, p: 0, n: 'other.exe', w: 0, c: 0 },
  ];
  const api = mock('win32', rows);
  const first = await api.get();
  assert.equal(first.sessions.length, 3);
  const w = first.sessions.find(x => x.role === 'worker');
  assert.deepEqual([w.task, w.ledger, w.orcaDone, w.cpuSec, w.memMB, w.procs, w.cpuPct], ['XX-1', 'ok', false, 3, 3, 2, null]);
  assert.ok(first.sessions.some(x => x.role === 'pm' && x.project === 'example'));
  assert.ok(first.sessions.some(x => x.role === 'orchestrator'));
  assert.equal(JSON.stringify(first).includes('SYNTHETIC_PRIVATE'), false);
  assert.equal(await api.get(), first);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0][0], psList.POWERSHELL);
  assert.match(api.calls[0][0], /^[A-Za-z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  rows[1].c += 4e7;
  rows[4].c += 2e7;
  api.advance();
  const second = await api.get();
  assert.equal(second.sessions[0].cpuPct, 10);
  assert.equal(second.systemCpu, 50);
  assert.equal(second.others[0].cpuPct, 5);
  assert.equal(second.others[0].name, 'other.exe');
});

test('Windows 조회 실패와 미지원 OS를 구분한다', async () => {
  assert.match((await mock('win32', null).get()).error, /읽지 못/);
  assert.match((await mock('linux', null).get()).error, /이 OS/);
});

const { collect, seconds, aggregate, identify } = require('../macos-resources');
const start = 'Sun Dec 13 11:00:00 2026';
const agent = { role: 'worker', ctx: 'ctx_ab' };
const root = { pid: 1, parent: 0, started: start, handle, cpu: 1, rss: 1024 };
const roots = new Map([[1, agent]]);
const child = { pid: 2, parent: 1, started: start, cpu: 3, rss: 512 };
const rows = (...items) => new Map(items.map(x => [x.pid, x]));
const previous = { at: 1000, sample: aggregate(rows(root, child), roots, null, 1000, 4).sample };

test('누적 CPU 시간을 초로 환산하고 잘못된 값과 0을 구분한다', () => {
  assert.equal(seconds('0:00.00'), 0);
  assert.equal(seconds('130:30.25'), 7830.25);
  assert.equal(seconds('2:03:04.50'), 7384.5);
  assert.equal(seconds('1-02:03:04'), 93784);
  for (const t of ['?', '', '3:60.00', '0:00junk', '1:90:10']) assert.equal(seconds(t), null);
});

test('중첩·순환·중복 PID를 한 번씩만 계산하고 세션 밖 PID를 제외한다', () => {
  const nested = { ...child, handle: 'other' };
  const data = rows({ ...root, parent: 3 }, nested, { ...child, pid: 3, parent: 2 }, child, { ...child, pid: 4, parent: 0 });
  const ids = new Map([[1, agent], [2, { role: 'pm' }]]);
  for (const order of [ids, new Map([...ids].reverse())]) {
    const r = aggregate(data, order, null, 1000, 4);
    assert.equal(r.sample.size, 3);
    assert.deepEqual(r.sessions.map(x => [x.pid, x.procs, x.cpuSec, x.memMB, x.cpuPct]).sort(),
      [[1, 1, 1, 1, null], [2, 2, 6, 1, null]]);
  }
});

test('논리 코어로 나누고 종료·생성·재사용한 자식의 누적 CPU가 비율을 왜곡하지 않는다', () => {
  const pct = (...items) => aggregate(rows(...items), roots, previous, 11000, 4).sessions[0].cpuPct;
  assert.equal(pct(root, child), 0);
  assert.equal(pct({ ...root, cpu: 2 }, { ...child, cpu: 6 }), 10);
  assert.equal(pct({ ...root, cpu: 2 }), 2.5);
  assert.equal(pct({ ...root, cpu: 2 }, { ...child, pid: 3, cpu: 100 }), 2.5);
  assert.equal(pct({ ...root, cpu: 2 }, { ...child, started: 'later', cpu: 100 }), 2.5);
  assert.equal(pct({ ...root, started: 'later' }, child), null);
  assert.equal(pct({ ...root, handle: 'other' }), null);
  assert.equal(pct({ ...root, cpu: 0 }), null);
  assert.equal(aggregate(rows(root), roots, previous, 1000, 4).sessions[0].cpuPct, null);
  const bad = aggregate(rows(root, { ...child, rss: null, cpu: null }), roots, previous, 11000, 4).sessions[0];
  assert.deepEqual([bad.cpuPct, bad.cpuSec, bad.memMB], [null, null, null]);
});

const worker = { terminal: handle, done: false };
const options = { agents: { worker: 'codex' }, orca: 'orca', workers: async () => new Map([['ctx_ab', worker]]),
  pms: {}, byCtx: { ctx_ab: { task: 'XX-1', project: 'example', ended: false } }, cores: 4, at: 1000 };
const local = { handle, connected: true, executionHostId: 'local', preview: 'SYNTHETIC_PRIVATE' };
const ps = [
  '1 0 501 ttys001 1024 0:01.00 ' + start + ' codex',
  '2 1 501 ?? 512 0:03.00 ' + start + ' node',
  '3 0 502 ttys002 1024 0:01.00 ' + start + ' codex',
  '4 0 501 ?? 1024 0:01.00 ' + start + ' codex',
].join('\n');
const argsText = '1 501 ' + start + " codex codex ORCA_TERMINAL_HANDLE='" + handle + "' --prompt SYNTHETIC_PRIVATE /private/file";
function fixture({ terminals = [local], listing = ps, argv = argsText } = {}) {
  return async (file, args) => {
    if (file === 'orca') return JSON.stringify({ result: { terminals } });
    assert.equal(file, '/bin/ps');
    if (args[0] === '-axo') {
      assert.doesNotMatch(args[1], /args|command|env/);
      return listing;
    }
    assert.deepEqual(args.slice(0, 3), ['-ww', '-p', '1']);
    return argv;
  };
}

test('로컬 터미널만 연결하고 API 및 표본에 원문과 경로를 남기지 않는다', async () => {
  const r = await collect(options, fixture(), 501);
  const s = r.sessions[0];
  assert.deepEqual([s.role, s.task, s.ledger, s.procs, s.memMB, s.cpuSec], ['worker', 'XX-1', 'ok', 2, 2, 4]);
  assert.doesNotMatch(JSON.stringify([r, [...r.sample]]), /SYNTHETIC_PRIVATE|ORCA_|--prompt|\/private\/file/);
  assert.doesNotMatch(JSON.stringify(r.sessions), /term_|args|preview|handle/);
  for (const terminal of [{ ...local, executionHostId: 'remote' }, { ...local, connected: false }, { ...local, orphaned: true }]) {
    const result = await collect(options, fixture({ terminals: [terminal] }), 501);
    assert.equal(result.sessions.length, 0);
    assert.ok(result.warning);
  }
});

test('중복 배정·재사용·불명확한 연결을 추정하지 않고 종료 상태를 구분한다', async () => {
  const live = new Set([handle]);
  const workers = await options.workers();
  const resolve = (data, map) => identify(data, live, map, options);
  assert.equal(resolve(rows(root, { ...child, handle }), workers).roots.size, 1);
  assert.equal(resolve(rows(root, { ...child, parent: 0, handle }), workers).roots.size, 0);
  assert.equal(resolve(rows(root), new Map([...workers, ['ctx_bc', worker]])).roots.size, 0);
  assert.equal(resolve(rows(root), null).incomplete, true);
  const ended = identify(rows(root), live, new Map([['ctx_ab', { ...worker, done: true }]]),
    { ...options, byCtx: { ctx_ab: { ...options.byCtx.ctx_ab, ended: true } } }).roots.get(1);
  assert.deepEqual([ended.orcaDone, ended.ledger, ended.task], [true, 'ended', '']);
  for (const argv of [argsText.replace('11:00', '11:01'), argsText.replace('501', '502'), argsText.replace('ORCA_', 'OTHER_')]) {
    const r = await collect(options, fixture({ argv }), 501);
    assert.equal(r.sessions.length, 0);
    assert.ok(r.warning);
  }
});

test('잘못된 표본과 조회 실패는 오류로, 확인된 빈 결과는 빈 목록으로 반환한다', async () => {
  for (const listing of [null, '', 'bad row', ps + '\n' + ps]) assert.equal(await collect(options, fixture({ listing }), 501), null);
  const empty = await collect({ ...options, workers: async () => new Map() },
    fixture({ listing: '2 1 501 ?? 512 0:03.00 ' + start + ' node', terminals: [] }), 501);
  assert.equal(empty.sessions.length, 0);
  assert.equal(empty.warning, undefined);
  const api = mock('darwin', [], async () => { throw Error('timeout SYNTHETIC_PRIVATE'); });
  const failure = await api.get();
  assert.match(failure.error, /조회하지 못/);
  assert.doesNotMatch(JSON.stringify(failure), /SYNTHETIC_PRIVATE/);
});

test('연결을 확인하지 못한 다른 터미널과 임의 장부 텍스트를 세션에서 제외한다', () => {
  const data = rows(root, { ...child, handle: 'other' }, { ...child, pid: 3, parent: 2 });
  const result = aggregate(data, roots, previous, 11000, 4);
  assert.equal(result.sessions[0].procs, 1);
  assert.equal(result.sessions[0].memMB, 1);
  const info = identify(rows(root), new Set([handle]), new Map([['ctx_ab', worker]]),
    { ...options, byCtx: { ctx_ab: { task: 'SYNTHETIC_PRIVATE', project: '/private/file' } } });
  assert.equal(info.roots.get(1).ledger, 'missing');
  assert.doesNotMatch(JSON.stringify([...info.roots]), /SYNTHETIC_PRIVATE|\/private/);
});

test('표식이 없거나 충돌한 하위 에이전트와 그 자손은 상위 세션의 표본에서 제외한다', async () => {
  const other = handle.replaceAll('1', '2');
  const mark = id => "ORCA_TERMINAL_HANDLE='" + id + "'";
  const input = (tick, marks, prior) => {
    const listing = [
      '1 0 501 ttys001 1024', '2 1 501 ttys002 1024', '3 2 501 ?? 1024', '4 1 501 ?? 1024',
    ].map((line, i) => line + ' 0:0' + tick + '.00 ' + start + (i < 2 ? ' codex' : ' node')).join('\n');
    const run = async (file, args) => {
      if (file === 'orca') return JSON.stringify({ result: { terminals: [local, { ...local, handle: other }] } });
      if (args[0] === '-axo') return listing;
      assert.equal(args[2], '1,2');
      return argsText + '\n2 501 ' + start + ' codex codex ' + marks;
    };
    const workers = async () => new Map([['ctx_ab', worker], ['ctx_bc', { ...worker, terminal: other }]]);
    return collect({ ...options, workers, at: tick * 10000, previous: prior && { at: (tick - 1) * 10000, sample: prior.sample } }, run, 501);
  };
  for (const marks of ['', mark(handle) + ' ' + mark(other)]) {
    const one = await input(1, marks);
    const two = await input(2, marks, one);
    for (const result of [one, two]) {
      assert.ok(result.warning);
      assert.deepEqual([...result.sample.keys()].sort(), [1, 4]);
      assert.equal(result.sessions[0].memMB, 2);
    }
    assert.deepEqual([two.sessions[0].cpuSec, two.sessions[0].cpuPct], [4, 5]);
    const recovered = await input(3, mark(other), two);
    assert.equal(recovered.warning, undefined);
    assert.deepEqual(recovered.sessions.map(x => [x.pid, x.procs, x.cpuPct]), [[1, 2, 5], [2, 2, null]]);
    const next = await input(4, mark(other), recovered);
    assert.deepEqual(next.sessions.map(x => x.cpuPct), [5, 5]);
  }
  const inherited = await input(1, mark(handle));
  assert.equal(inherited.sessions[0].procs, 4);
  assert.equal((await input(2, mark(handle), inherited)).sessions[0].cpuPct, 10);
});

test('Mac에서 서로 다른 활성 작업이 한 배정을 공유하면 장부 순서와 관계없이 작업을 비운다', async () => {
  const task = (id, ended = false) => ({ id, title: '검사', worker: ended ? 'ctx_ab 끝남' : 'ctx_ab' });
  const a = task('XX-1'), b = task('XX-2');
  const project = (...tasks) => ({ name: 'example', tasks });
  const get = projects => mock('darwin', [], opts => collect(opts, fixture(), 501), projects).get();
  const cross = [project(a), { name: 'another', tasks: [a] }];
  for (const projects of [[project(a, b)], [project(b, a)], [project(a, b, a)], cross, [...cross].reverse()]) {
    const r = await get(projects);
    const s = r.sessions[0];
    assert.deepEqual([s.task, s.project, s.ledger], ['', '', 'conflict']);
    assert.doesNotMatch(s.label, /XX-/);
    assert.match(r.warning, /작업/);
  }
  for (const tasks of [[a, a], [a, task('XX-2', true)], [task('XX-2', true), a]]) {
    const r = await get([project(...tasks)]);
    assert.equal(r.warning, undefined);
    assert.equal(r.sessions[0].task, 'XX-1');
  }
  const tasks = [a];
  const api = mock('darwin', [], opts => collect(opts, fixture(), 501), [{ name: 'example', tasks }]);
  await api.get();
  tasks.push(b);
  api.advance();
  assert.equal((await api.get()).sessions[0].cpuPct, null);
  assert.equal(vm.runInNewContext('lastSample.sample.size', api.context), 0);
  tasks.pop();
  api.advance();
  assert.equal((await api.get()).sessions[0].cpuPct, null);
  api.advance();
  assert.equal((await api.get()).sessions[0].cpuPct, 0);
  const win = await mock('win32', [{ i: 1, p: 0, n: 'codex.exe', w: 0, c: 0, l: 'You are a worker started by Orca ctx_ab' }],
    undefined, [project(a, b)]).get();
  assert.equal(win.sessions[0].task, 'XX-1');
});

test('장부 조회 예외는 경로를 노출하지 않고 캐시와 CPU 기준 표본을 지운다', async () => {
  const api = mock('darwin', [], opts => collect(opts, fixture(), 501));
  const state = api.context.state;
  await api.get();
  api.advance();
  assert.equal((await api.get()).sessions[0].cpuPct, 0);
  api.advance();
  api.context.state = () => { throw Error('ENOENT /private/SYNTHETIC_PRIVATE'); };
  const failure = await api.get();
  assert.match(failure.error, /조회하지 못/);
  assert.doesNotMatch(JSON.stringify(failure), /private|SYNTHETIC_PRIVATE/);
  assert.equal(vm.runInNewContext('lastSample === null && lastResources === null', api.context), true);
  api.context.state = state;
  assert.equal((await api.get()).sessions[0].cpuPct, null);
  api.advance();
  assert.equal((await api.get()).sessions[0].cpuPct, 0);
});

test('Mac은 실패한 명령의 출력과 한 배정의 상충하는 터미널을 사용하지 않는다', async () => {
  const other = handle.replaceAll('1', '2');
  for (const mode of ['실패', '일부 실패', '정방향', '역방향']) {
    const api = mock('darwin', [], opts => collect(opts, fixture(), 501));
    const original = api.context.orca;
    await api.get();
    api.advance();
    api.context.orca = async args => {
      const active = args[3] === 'active';
      const terminal = mode.includes('실패') || active === (mode === '정방향') ? handle : other;
      const ok = mode !== '실패' && !(mode === '일부 실패' && active);
      const workers = active || (args[3] === 'retained' && !mode.includes('실패'))
        ? [{ dispatchId: 'ctx_ab', state: 'ready', terminal }] : [];
      return { ok, out: JSON.stringify({ result: { workers } }) };
    };
    const invalid = await api.get();
    assert.equal(invalid.sessions.length, 0);
    assert.ok(invalid.warning);
    api.context.orca = original;
    api.advance();
    assert.equal((await api.get()).sessions[0].cpuPct, null);
    api.advance();
    assert.equal((await api.get()).sessions[0].cpuPct, 0);
  }
});

// 첫 세션에 일반 자식과 별도 터미널을 쓰는 중첩 세션을 두고, 세 번째 세션은 독립적으로 둔다.
function ownershipFixture() {
  const handles = [handle, handle.replaceAll('1', '2'), handle.replaceAll('1', '3')];
  const listing = ['1 0 501 ttys001 1024 0:01.00', '2 1 501 ?? 8192 0:07.00',
    '3 1 501 ttys002 2048 0:02.00', '4 0 501 ttys003 4096 0:04.00']
    .map((line, i) => line + ' ' + start + (i === 1 ? ' node' : ' codex')).join('\n');
  const argv = handles.map((h, i) => [1, 3, 4][i] + ' 501 ' + start + " codex codex ORCA_TERMINAL_HANDLE='" + h + "'").join('\n');
  const run = async (file, args) => {
    if (file === 'orca') return JSON.stringify({ result: { terminals: handles.map(h => ({ ...local, handle: h })) } });
    return args[0] === '-axo' ? listing : argv;
  };
  const tasks = ['a', 'b', 'c'].map((id, i) => ({ id: 'XX-' + (i + 1), worker: 'ctx_' + id }));
  const api = mock('darwin', [], opts => collect(opts, run, 501), [{ name: 'example', tasks }]);
  async function poll(active, retained = [], ok = true) {
    api.advance();
    api.context.orca = async args => {
      const claims = { active, retained }[args[3]] || [];
      const workers = claims.map(claim => typeof claim === 'string'
        ? { dispatchId: 'ctx_' + claim[0], terminal: handles[claim[1] - 1], state: 'ready' } : claim);
      return { ok: true, out: JSON.stringify({ ok, result: { workers } }) };
    };
    const r = await api.get();
    const ids = [...vm.runInNewContext('lastSample.sample.keys()', api.context)].sort();
    return { ...r, ids };
  }
  return { poll, tasks };
}

test('여러 배정과 터미널이 동시에 충돌하면 모든 분쟁 터미널을 제외하고 무관한 워커만 유지한다', async () => {
  const { poll } = ownershipFixture();
  const clean = ['a1', 'b2', 'c3'];
  assert.equal((await poll(clean, clean)).warning, undefined);
  for (const [active, retained] of [
    [['a1', 'b1'], ['b2']], [['b1'], ['b2', 'a1']], [['a2', 'b1'], ['a1']],
    [['a1', 'b2'], ['b1', 'b2']], [['a2', 'b2'], ['a1', 'a2']],
  ]) {
    const r = await poll([...active, 'c3'], [...retained, 'c3']);
    assert.ok(r.warning);
    assert.deepEqual(r.sessions.map(x => x.task), ['XX-3']);
    assert.deepEqual(r.ids, [4]);
    assert.equal(r.sessions[0].cpuPct, 0);
  }
  for (const pct of [null, 0]) {
    const r = await poll(['b1', 'a2', 'c3'], ['b1']);
    assert.equal(r.warning, undefined);
    assert.equal(r.sessions.find(x => x.task === 'XX-2').cpuPct, pct);
    assert.deepEqual(r.ids, [1, 2, 3, 4]);
  }
});

test('배정 ID가 없거나 잘못된 레코드가 같은 터미널을 주장하면 해당 세션의 귀속과 CPU 기준을 지운다', async () => {
  const { poll } = ownershipFixture();
  const clean = ['a1', 'b2', 'c3'];
  await poll(clean);
  for (const id of [undefined, 'ctx_invalid', null, ['ctx_ab'], {}, 'ctx_' + 'a'.repeat(65)]) {
    const bad = { terminal: handle, state: 'ready' };
    if (id !== undefined) bad.dispatchId = id;
    for (const [active, retained] of [[clean, [bad]], [[bad], clean]]) {
      const warm = await poll(clean, clean);
      assert.equal(warm.warning, undefined);
      assert.equal(warm.sessions.find(x => x.pid === 1).cpuPct, 0);
      const r = await poll(active, retained);
      assert.ok(r.warning);
      assert.deepEqual(r.sessions.map(x => [x.task, x.cpuPct]).sort(), [['XX-2', 0], ['XX-3', 0]]);
      assert.deepEqual(r.ids, [3, 4]);
      for (const pct of [null, 0]) {
        const recovered = await poll(clean);
        assert.equal(recovered.warning, undefined);
        const a = recovered.sessions.find(x => x.task === 'XX-1');
        assert.deepEqual([a.procs, a.memMB, a.cpuPct], [2, 9, pct]);
      }
    }
  }
});

test('장부 충돌 중에도 일반 자식의 사용량을 합산하되 중첩 세션과 CPU 기준은 분리한다', async () => {
  const { poll, tasks } = ownershipFixture();
  const claims = ['a1', 'b2', 'c3'];
  await poll(claims);
  tasks.push({ id: 'XX-4', worker: 'ctx_a' });
  for (let n = 0; n < 2; n++) {
    tasks.reverse();
    const r = await poll(claims);
    const s = r.sessions.find(x => x.pid === 1);
    assert.deepEqual([s.task, s.ledger, s.procs, s.memMB, s.cpuSec, s.cpuPct], ['', 'conflict', 2, 9, 8, null]);
    assert.equal(r.sessions.find(x => x.pid === 3).memMB, 2);
    assert.deepEqual(r.ids, [3, 4]);
  }
  tasks.pop();
  for (const pct of [null, 0]) assert.equal((await poll(claims)).sessions.find(x => x.pid === 1).cpuPct, pct);
});

test('명령 종료 코드가 0이어도 JSON이 실패를 명시하면 배정과 이전 CPU 기준을 버린다', async () => {
  const { poll } = ownershipFixture();
  const claims = ['a1', 'b2', 'c3'];
  await poll(claims);
  const r = await poll(claims, [], false);
  assert.ok(r.warning);
  assert.deepEqual(r.ids, []);
  assert.equal(r.sessions.length, 0);
  for (const pct of [null, 0]) assert.deepEqual((await poll(claims)).sessions.map(x => x.cpuPct), [pct, pct, pct]);
  const run = fixture();
  const invalid = await collect(options, (file, args) => file === 'orca'
    ? JSON.stringify({ ok: false, result: { terminals: [local] } }) : run(file, args), 501);
  assert.equal(invalid, null);
});

function resourceView() {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const start = html.indexOf('function resourceHelp(');
  const code = html.slice(start, html.indexOf('\n}', html.indexOf('async function loadResources()', start)) + 2);
  const el = (tag, attrs, ...items) => ({
    tag, attrs, items, classList: { add() {} }, append(...v) { this.items.push(...v); }, replaceChildren(...v) { this.items = v; },
    get firstChild() { return this.items[0]; },
    get text() { return this.items.map(x => x?.text ?? x).join('|'); },
  });
  const box = el('div');
  const context = {
    document: { getElementById: () => box }, fetch: async () => ({ json: async () => context.response }),
    el, hint: x => x, bot: () => '', cpuLine: () => '', chartCard: (...args) => el('div', null, ...args), ROLE_NAME: {},
    resourcePosition: () => () => {}, resourcesChanged: () => {}, // AP-74: 세션 목록·배지 다시 그리기는 이 시험 밖이다.
  };
  vm.runInNewContext(code, context);
  return { context, box };
}

test('늦게 도착한 성공·오류 응답은 최신 표와 그래프 데이터를 덮지 않는다', async () => {
  const data = n => ({ sessions: [{ label: 'Test-' + n, cpuPct: n, memMB: 1, cpuSec: 1, procs: 1 }], systemCpu: 30, freeMemMB: 1024 });
  for (const older of [data(1), { error: '이전 오류' }, null]) {
    const { context, box } = resourceView();
    const delayed = Promise.withResolvers();
    context.fetch = async () => ({ json: () => delayed.promise });
    const pending = context.loadResources();
    context.fetch = async () => ({ json: async () => data(2) });
    await context.loadResources();
    if (older) delayed.resolve(older); else delayed.reject(Error('연결 중단'));
    await pending;
    assert.match(box.text, /Test-2/);
    assert.equal(context.lastRes.sessions[0].cpuPct, 2);
    context.fetch = async () => ({ json: async () => data(3) });
    await context.loadResources();
    assert.match(box.text, /Test-3/);
    assert.equal(context.lastRes.sessions[0].cpuPct, 3);
  }
});

test('화면은 누락된 메모리와 CPU를 0으로 합산하지 않고, 실제 0과 조회 실패도 구분한다', async () => {
  const { context, box } = resourceView();
  context.response = { sessions: [{ cpuPct: null, memMB: null, cpuSec: null, procs: 1 }], systemCpu: 30, freeMemMB: 1024 };
  await context.loadResources();
  assert.match(box.text, /메모리를 측정하지 못/);
  assert.doesNotMatch(box.text, /null|0\.0GiB|\|0%\||0MiB|실행 중인 세션이 없/);
  context.response.sessions = [{ cpuPct: 0, memMB: 0, cpuSec: 0, procs: 1 }];
  await context.loadResources();
  assert.match(box.text, /0%\|0MiB\|0초/);
  context.response = { error: 'Mac 프로세스 또는 Orca 터미널을 조회하지 못했습니다.', sessions: [] };
  await context.loadResources();
  function checkFailure(reason) {
    assert.equal(box.firstChild.attrs.role, 'status');
    assert.ok(box.text.startsWith(reason));
    assert.match(box.text, /탭을 열어 두면.*10초.*자동으로 다시 시도/);
    assert.doesNotMatch(box.text, /0MiB|0%|세션이 없/);
  }
  checkFailure(context.response.error);
  context.fetch = async () => ({ ok: false, json: async () => ({ error: 'ENOENT /private/SYNTHETIC_PRIVATE' }) });
  await context.loadResources();
  checkFailure('리소스를 조회하지 못했습니다.');
  assert.doesNotMatch(box.text, /private|SYNTHETIC_PRIVATE/);
  context.fetch = async () => ({ ok: true, json: async () => ({ error: 'ENOENT /private/SYNTHETIC_PRIVATE' }) });
  await context.loadResources();
  checkFailure('리소스를 조회하지 못했습니다.');
  assert.doesNotMatch(box.text, /private|SYNTHETIC_PRIVATE/);
  assert.equal(context.lastRes, null);
  context.fetch = async () => { throw Error('SYNTHETIC_PRIVATE'); };
  await context.loadResources();
  checkFailure('리소스를 조회하지 못했습니다.');
  assert.doesNotMatch(box.text, /SYNTHETIC_PRIVATE/);
});
