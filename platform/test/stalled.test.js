'use strict';
// AP-78 (D293): 멈춘 작업 판정 함수 시험. 장부 줄은 장부 모양을 흉내 낸 지어낸 예시다.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const stalled = require('../stalled');

// 서버의 장부 읽기 함수(workerCtxs, leadCtxs)를 글에서 잘라 쓴다. 판정이 서버와 같은 규칙으로 ctx를 읽는지 보기 위해서다.
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = name => { const i = src.indexOf(`function ${name}(`); return src.slice(i, src.indexOf('\n}\n', i) + 3); };
const { workerCtxs, leadCtxs } = new Function(`${cut('workerCtxs')}\n${cut('leadCtxs')}\nreturn { workerCtxs, leadCtxs };`)();

const NOW = Date.parse('2026-12-17T10:00:00Z');
const MIN = 60000, HOUR = 3600000;
const cfg = { ...stalled.STALL_DEFAULTS };
const ctx = n => 'ctx_' + String(n).repeat(12).slice(0, 12);
const term = n => 'term_00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const orcaMap = (entries, extra = {}) => Object.assign(new Map(entries.map(([c, done, t]) => [c, { done, terminal: t || '' }])), extra);

// 판정 한 번. task는 parseLedger가 돌려주는 모양({ id, status, waiting, worker, lead })이다.
function run(task, o = {}) {
  const p = { name: o.project || 'demo', pm: o.pm || 'live', limit: o.limit ?? 3, tasks: [task, ...(o.others || [])], moved: new Set() };
  return stalled.judge({
    now: NOW, cfg: o.cfg || cfg, ow: o.ow === undefined ? orcaMap([]) : o.ow, workerCtxs, leadCtxs, projects: [p],
    sessions: o.sessions || [], screens: o.screens || new Map(), pmTerms: { demo: term(9) }, orchTerm: term(8),
    changed: () => o.changed === null ? undefined : { hash: 'h1', at: NOW - (o.changedMin ?? 40) * MIN },
    reportMs: () => o.reportMin == null ? null : NOW - o.reportMin * MIN,
    readyMs: () => o.readyHours == null ? null : NOW - o.readyHours * HOUR,
    prev: o.prev, unread: o.unread,
  });
}
const keys = r => r.tasks.map(f => f.key);

test('(a) 보고서가 있고 장부가 40분 그대로면 report (EX-11 모양)', () => {
  const t = { id: 'EX-11', status: '진행 중', waiting: '없음. 사용자가 D979만 보류를 풀었다', lead: '',
    worker: `없음 (마지막: ${ctx(1)} 보고서 작성 뒤 로그인 만료로 멈춤, 2026-12-17 19:10 중지 끝남)` };
  const r = run(t, { changedMin: 40, reportMin: 35 });
  assert.deepEqual(keys(r), ['report']);
  assert.equal(r.tasks[0].text, 'worker report is in runs/EX-11/report.md but the ledger has not changed for 40 min');
  assert.equal(stalled.pmMessage(r.tasks), 'Stalled: EX-11 worker report is in runs/EX-11/report.md but the ledger has not changed for 40 min. Follow the Stalled rule in pm.md.');
  assert.equal(stalled.cosItem(r.tasks[0]), 'stalled EX-11 (demo): report');
});

test('(a) 보고 뒤 20분이면 아직 없음', () => {
  const t = { id: 'EX-11', status: '진행 중', waiting: '없음', lead: '', worker: `없음 (${ctx(1)} 끝남)` };
  assert.deepEqual(keys(run(t, { changedMin: 25, reportMin: 20 })), []);
});

test('(a) 이전 단계 보고서가 있어도 수정 워커가 실행 중이면 없음 (AP-66 모양)', () => {
  const t = { id: 'AP-66', status: '진행 중', waiting: '없음', lead: '',
    worker: `${ctx(2)} (수정 2차), 수정 1차 ${ctx(3)} 2026-12-17 끝남, 계획 ${ctx(4)} 끝남` };
  assert.deepEqual(keys(run(t, { changedMin: 90, reportMin: 60, ow: orcaMap([[ctx(2), false]]) })), []);
});

test('(b) 워커 없음이어도 팀장이 실행 중이면 없음 (AP-64, AP-76 모양)', () => {
  const t = { id: 'AP-64', status: '진행 중', waiting: '없음', worker: `없음 (${ctx(5)} 2026-12-17 끝남)`, lead: `보안 ${ctx(6)}` };
  assert.deepEqual(keys(run(t, { changedMin: 60, ow: orcaMap([[ctx(6), false]]) })), []);
});

test('(b) 팀장도 끝났고 20분 그대로면 noworker', () => {
  const t = { id: 'AP-64', status: '진행 중', waiting: '없음', worker: `없음 (${ctx(5)} 2026-12-17 끝남)`, lead: `보안 ${ctx(6)}` };
  const r = run(t, { changedMin: 20, ow: orcaMap([[ctx(6), true]]) });
  assert.deepEqual(keys(r), ['noworker']);
  assert.equal(r.tasks[0].text, 'in progress but no worker or lead is running (ledger unchanged for 20 min)');
});

test('(b) 워커 칸이 비어 있으면 noworker (EX-22 모양), 15분 유예 안이면 없음', () => {
  const t = { id: 'EX-22', status: '진행 중', waiting: '없음', worker: '', lead: '' };
  assert.deepEqual(keys(run(t, { changedMin: 16 })), ['noworker']);
  assert.deepEqual(keys(run(t, { changedMin: 10 })), []);
});

test('(b) 괄호 메모 안의 끝남은 워커를 끝난 것으로 보지 않는다 (EX-38 모양)', () => {
  const t = { id: 'EX-38', status: '진행 중', waiting: '없음', lead: '', worker: `${ctx(7)} (D986 삭제 시작) (지난 3개 끝남, 이름은 runs/EX-38/report.md)` };
  assert.deepEqual(keys(run(t, { changedMin: 60, ow: orcaMap([[ctx(7), false]]) })), []);
});

test('(c) 할 수 있음, 기다리는 대상 없음, 7시간, PM 실행 중이면 idle', () => {
  const t = { id: 'EX-30', status: '할 수 있음', waiting: '없음', worker: '', lead: '' };
  const r = run(t, { readyHours: 7 });
  assert.deepEqual(keys(r), ['idle']);
  assert.equal(r.tasks[0].text, 'can start, nothing to wait on, and no worker for 7 h');
  assert.deepEqual(keys(run(t, { readyHours: 5 })), []);
  // 상태 전환 기록이 없으면 작업 줄의 마지막 변경 시각을 쓴다.
  assert.deepEqual(keys(run(t, { changedMin: 7 * 60 })), ['idle']);
});

test('(c) PM이 꺼졌거나 워커 수 제한에 걸리거나 진짜 기다리는 대상이 있으면 없음', () => {
  const t = { id: 'EX-31', status: '할 수 있음', waiting: '없음', worker: '', lead: '' };
  assert.deepEqual(keys(run(t, { readyHours: 7, pm: 'dead' })), []);
  const busy = [1, 2, 3].map(i => ({ id: 'EX-4' + i, status: '진행 중', waiting: '', worker: ctx(i), lead: '' }));
  assert.deepEqual(keys(run(t, { readyHours: 7, others: busy, changedMin: 1, ow: orcaMap([1, 2, 3].map(i => [ctx(i), false])) })), []);
  assert.deepEqual(keys(run({ ...t, waiting: 'D930 답' }, { readyHours: 7 })), []);
});

test('(d) 워커 화면 끝에 로그인 만료 문구가 있으면 login, 응답 글에만 있으면 없음', () => {
  const t = { id: 'EX-12', status: '진행 중', waiting: '없음', worker: ctx(1), lead: '' };
  const sessions = [{ handle: term(1), role: 'worker', state: 'idle', since: NOW - 5 * MIN }];
  const ow = orcaMap([[ctx(1), false, term(1)]]);
  const r = run(t, { ow, sessions, screens: new Map([[term(1), 'login']]) });
  assert.deepEqual(keys(r), ['login']);
  assert.equal(r.tasks[0].text, 'worker terminal stopped: login expired');
  // 화면 판정은 서버가 LOGIN_RE로 화면 글에서만 한다. 응답 글(said)은 screens에 들어오지 않는다.
  assert.deepEqual(keys(run(t, { ow, sessions: [{ ...sessions[0], said: 'Login reached its time limit 문구를 찾는다' }] })), []);
  assert.ok(stalled.LOGIN_RE.test('  ⎿  Login reached its time limit · Please run /login'));
});

test('(d) Orca 상태 blocked 3분이면 blocked, 1분이면 없음 (EX-35 모양)', () => {
  const t = { id: 'EX-35', status: '진행 중', waiting: '없음', worker: '', lead: `개발 ${ctx(2)}` };
  const ow = orcaMap([[ctx(2), false, term(2)]]);
  const r = run(t, { ow, sessions: [{ handle: term(2), role: 'worker', state: 'blocked', since: NOW - 3 * MIN }] });
  assert.deepEqual(keys(r), ['blocked']);
  assert.equal(r.tasks[0].text, 'lead terminal waiting at a permission prompt (Orca: blocked)');
  assert.deepEqual(keys(run(t, { ow, changedMin: 1, sessions: [{ handle: term(2), role: 'worker', state: 'blocked', since: NOW - 1 * MIN }] })), []);
});

test('(d) PM 터미널이 로그인 만료면 PM에게 보내지 않고 CoS 항목과 진행 중 카드 표시만', () => {
  const t = { id: 'EX-11', status: '진행 중', waiting: '없음', worker: '', lead: '' };
  const r = run(t, { sessions: [{ handle: term(9), role: 'pm', state: 'idle', since: NOW - 10 * MIN }], screens: new Map([[term(9), 'login']]) });
  assert.deepEqual(r.pms.map(x => x.key), ['login']);
  assert.equal(stalled.cosItem(r.pms[0]), 'stalled PM demo: login expired');
  assert.deepEqual(r.tasks.map(f => [f.key, f.notify]), [['login', false]]);
});

test('(d) CoS 터미널이 로그인 만료면 cos 값만', () => {
  const r = run({ id: 'X-1', status: '끝남', worker: '', lead: '' }, { sessions: [{ handle: term(8), role: 'orchestrator', state: 'idle', since: NOW - 10 * MIN }], screens: new Map([[term(8), 'login']]) });
  assert.equal(r.cos.key, 'login');
  assert.equal(r.tasks.length, 0);
});

test('Orca 상태를 읽지 못하거나 일부만 읽으면 (a)(b)(c)를 판정하지 않는다', () => {
  const tasks = [{ id: 'EX-22', status: '진행 중', waiting: '', worker: '', lead: '' }, { id: 'EX-30', status: '할 수 있음', waiting: '', worker: '', lead: '' }];
  for (const ow of [null, orcaMap([], { queueIncomplete: true })]) {
    assert.deepEqual(keys(run(tasks[0], { ow, others: [tasks[1]], changedMin: 600, reportMin: 500, readyHours: 10 })), []);
  }
});

test('F1: 진행 중 작업이 사용자의 행동이나 실행 중인 ctx를 기다리면 (b)를 보내지 않는다 (AP-87, EX-11 모양)', () => {
  const base = { id: 'AP-87', status: '진행 중', worker: '없음 (ctx_b0b0b0b0b0b0 2026-12-17 끝남)', lead: '' };
  assert.deepEqual(keys(run({ ...base, waiting: '사용자 — PR #28 병합 허용' }, { changedMin: 400 })), []);
  assert.deepEqual(keys(run({ ...base, waiting: '사용자의 운영 반영 요청(D954)' }, { changedMin: 400 })), []);
  // 다른 작업 줄에 적힌 병합 워커를 줄인 ctx로 기다린다.
  const merge = 'ctx_c0c0c0c0c0c01234';
  const w = { ...base, waiting: '병합 워커 ctx_c0c0c0c0c0c0… (EX-12 줄)' };
  assert.deepEqual(keys(run(w, { changedMin: 60, ow: orcaMap([[merge, false]]) })), []);
  // 그 ctx가 끝났거나 Orca에 없으면 여전히 noworker다.
  assert.deepEqual(keys(run(w, { changedMin: 60, ow: orcaMap([[merge, true]]) })), ['noworker']);
  assert.deepEqual(keys(run(w, { changedMin: 60 })), ['noworker']);
  // 그 밖의 글(날짜, 결정 id, 워커 이름)은 (b)를 멈추지 않는다. 상태를 바꿔야 한다.
  for (const waiting of ['D930 답', '12-20까지', '워커 (D987 답 선택지 1)', '개발 팀장 결과 점검 (ctx_aaaaaaaaaaaa)']) {
    assert.deepEqual(keys(run({ ...base, waiting }, { changedMin: 20 })), ['noworker'], waiting);
  }
  // 사용자 대기여도 보고서가 장부 변경보다 나중이면 (a)는 그대로 본다.
  assert.deepEqual(keys(run({ ...base, waiting: '사용자 — PR #28 병합 허용' }, { changedMin: 60, reportMin: 40 })), ['report']);
});

test('F2: Orca 목록이나 화면을 읽지 못한 점검은 지난 결과를 이어 붙이고 보낸 기록을 지우지 않는다', () => {
  const rs = { id: 'EX-22', status: '진행 중', waiting: '없음', worker: '', lead: '' };
  const n = stalled.createNotices(), sent = [];
  const sweep = r => { const f = [...r.tasks.filter(x => x.notify), ...r.pms]; n.prune(f); for (const x of f) if (!x.carried && n.due('pm', x)) { n.mark('pm', x); sent.push(x.key); } return r; };
  let prev = sweep(run(rs, { changedMin: 20 }));
  assert.deepEqual(sent, ['noworker']);
  for (const ow of [null, orcaMap([], { queueIncomplete: true })]) {
    prev = sweep(run(rs, { changedMin: 25, ow, prev }));
    assert.deepEqual(prev.tasks.map(x => [x.key, !!x.carried]), [['noworker', true]]); // 카드 표시가 남는다.
  }
  prev = sweep(run(rs, { changedMin: 30, prev }));
  assert.deepEqual(sent, ['noworker']); // 다시 읽혀도 다시 보내지 않는다.
  // 끝난 작업이나 장부 묶음이 바뀐 작업은 이어 붙이지 않는다.
  assert.equal(run({ ...rs, status: '끝남' }, { ow: null, prev }).tasks.length, 0);
  assert.equal(stalled.judge({ ...{ now: NOW, cfg, ow: null, workerCtxs, leadCtxs, sessions: [], screens: new Map(), pmTerms: {}, orchTerm: '', reportMs: () => null, readyMs: () => null },
    projects: [{ name: 'demo', pm: 'live', limit: 3, tasks: [rs], moved: new Set() }], changed: () => ({ hash: 'h2', at: NOW }), prev }).tasks.length, 0);
  // 로그인 만료 워커: 화면을 읽지 못한 점검에서는 이어 붙이고, 읽었는데 문구가 없으면 지운다.
  const mb = { id: 'EX-12', status: '진행 중', waiting: '없음', worker: ctx(1), lead: '' };
  const ow = orcaMap([[ctx(1), false, term(1)]]), sessions = [{ handle: term(1), role: 'worker', state: 'idle', since: NOW - 5 * MIN }];
  const first = run(mb, { ow, sessions, screens: new Map([[term(1), 'login']]) });
  assert.deepEqual(run(mb, { ow, sessions, prev: first, unread: new Set([term(1)]) }).tasks.map(x => [x.key, !!x.carried]), [['login', true]]);
  assert.deepEqual(keys(run(mb, { ow, sessions, prev: first, unread: new Set() })), []);
  // PM 터미널 기록도 화면을 읽지 못했을 때만 이어 붙인다.
  const pmFirst = run(rs, { sessions: [{ handle: term(9), role: 'pm', state: 'idle', since: NOW - 10 * MIN }], screens: new Map([[term(9), 'login']]) });
  assert.deepEqual(run(rs, { prev: pmFirst, unread: new Set([term(9)]) }).pms.map(x => [x.key, !!x.carried]), [['login', true]]);
  assert.deepEqual(run(rs, { prev: pmFirst }).pms, []);
});

test('보낸 기록: 장부가 그대로면 다시 보내지 않고, 바뀌면 한 번 더 보낸다', () => {
  const n = stalled.createNotices();
  const f = { project: 'demo', task: 'EX-22', key: 'noworker', stamp: 'task\0h1' };
  n.prune([f]);
  assert.equal(n.due('pm', f), true);
  n.mark('pm', f);
  n.prune([f]);
  assert.equal(n.due('pm', f), false);
  const g = { ...f, stamp: 'task\0h2' }; // PM이 장부를 고쳤는데 조건이 여전하다.
  n.prune([g]);
  assert.equal(n.due('pm', g), true);
  n.mark('pm', g);
  n.prune([]); // 조건이 풀렸다.
  n.prune([g]);
  assert.equal(n.due('pm', g), true);
  assert.equal(n.due('cos', g), true); // PM 기록과 CoS 기록은 따로다.
});

test('작업 줄 변경 시각: 처음은 파일 시각, 바뀌면 지금 시각, 다른 작업을 고쳐도 그대로', () => {
  const tr = stalled.createTracker();
  const a = '## AP-1 첫 작업\r\n- 상태: 진행 중\r\n## AP-2 둘째\n- 상태: 할 수 있음\n';
  tr.update('demo', a, NOW - HOUR, NOW);
  assert.equal(tr.get('demo', 'AP-1').at, NOW - HOUR);
  tr.update('demo', a.replace('할 수 있음', '진행 중'), NOW, NOW + MIN);
  assert.equal(tr.get('demo', 'AP-1').at, NOW - HOUR);
  assert.equal(tr.get('demo', 'AP-2').at, NOW + MIN);
  tr.update('demo', '## AP-2 둘째\n- 상태: 진행 중\n', NOW, NOW + 2 * MIN);
  assert.equal(tr.get('demo', 'AP-1'), undefined);
  assert.equal(stalled.blocks('## A-1 x\n- a\n## A-1 y\n').size, 0); // 같은 id가 두 번이면 뺀다.
});

test('설정: 범위를 벗어난 값과 틀린 형식은 기본값을 쓴다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap78-'));
  try {
    assert.deepEqual(stalled.settings(dir), stalled.STALL_DEFAULTS);
    fs.mkdirSync(path.join(dir, 'settings'));
    fs.writeFileSync(path.join(dir, 'settings', 'stalled.json'), JSON.stringify({ reportMin: 2, noWorkerMin: 20, idleHours: '7', blockedMin: 61, notifyPm: false, enabled: 'no' }));
    assert.deepEqual(stalled.settings(dir), { ...stalled.STALL_DEFAULTS, noWorkerMin: 20, notifyPm: false });
    fs.writeFileSync(path.join(dir, 'settings', 'stalled.json'), '{ broken');
    assert.deepEqual(stalled.settings(dir), stalled.STALL_DEFAULTS);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
