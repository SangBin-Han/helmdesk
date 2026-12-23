'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { daily, sleepIntervals, sampler, observe } = require('../report-time');

const date = '2026-12-13';
const midnight = Date.parse(date + 'T00:00:00+09:00') / 1000;
const at = n => midnight + n;
const change = (t, from, to, id = 'DM-3') => ({ t, kind: 'task', id, project: 'demo-app', from, to });
const running = '진행 중', done = '끝남';
function fixture(t, previous = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '2026-12-12.jsonl'), previous.map(x => JSON.stringify(x)).join('\n'));
  return dir;
}
const worker = (toolInput, address = 'one') => ({
  prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_123 === TASK === # DM-3 Example',
  taskTitle: 'DM-3 Example', hasLivePty: true, state: 'working', address, toolName: 'Bash', toolInput
});

test('전날 시작한 DM-3의 10:00까지를 따로 집계한다. 중간 날짜에 상태 변화가 없어도 이어진다', t => {
  const dir = fixture(t, [change('15:00', '결정 대기', running)]);
  const before = fs.readFileSync(path.join(dir, '2026-12-12.jsonl'));
  const power = sleepIntervals([
    '2026-12-12 23:30:00 +0900 Sleep  Entering Sleep state',
    '2026-12-12 23:30:02 +0900 Wake Requests',
    '2026-12-13 00:20:00 +0900 DarkWake  DarkWake from Deep Idle',
    '2026-12-13 00:20:03 +0900 Sleep  Entering Sleep state',
    '2026-12-13 09:50:00 +0900 Wake  Wake from Deep Idle'
  ].join('\n'));
  const events = [change('10:00', running, '외부 대기'), change('10:05', '외부 대기', running)];
  const row = daily(dir, date, events, at(38000), power).tasks.get('DM-3');
  assert.deepEqual(row.periods[0], { start: 0, end: 36000, status: running, work: 0, wait: 35397, unknown: 603, elapsed: 36000, worker: 0 });
  assert.equal(row.periods[1].wait, 300);
  assert.equal(row.elapsed, 38000);
  assert.equal(daily(dir, date, [], at(90000), []).totals.unknown, 86400);
  assert.deepEqual(fs.readFileSync(path.join(dir, '2026-12-12.jsonl')), before);
});

test('재시작·긴 공백·끊긴 세션을 연결하지 않고 같은 구간은 한 번만 센다', t => {
  const dir = fixture(t);
  const events = [change('00:00', null, running)];
  const agent = worker('npm run build --private-value');
  const sample = sampler(dir);
  sample([agent], at(0)); sample([agent], at(30));
  const restart = sampler(dir);
  restart([agent], at(45)); restart([agent], at(75));
  restart([agent], at(200)); restart([], at(220)); restart([agent], at(230));
  const file = path.join(dir, '.activity', date + '.jsonl');
  const original = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(original, /private-value|Bash|Example|"one"/);
  fs.appendFileSync(file, 'corrupt\n' + original);
  assert.deepEqual(daily(dir, date, events, at(250), []).totals,
    { work: 60, worker: 60, wait: 0, unknown: 190, elapsed: 250 });
  assert.equal(fs.readFileSync(file, 'utf8'), original + 'corrupt\n' + original);
});

test('두 워커의 빌드와 테스트, 과업 간 중복, 잠자기를 구분한다', t => {
  const dir = fixture(t);
  const sample = sampler(dir);
  const a = worker('npm run build'), b = worker('npm test', 'two');
  const c = { ...worker('pytest', 'three'), taskTitle: 'DM-4 second', prompt: b.prompt.replace('DM-3', 'DM-4') };
  sample([a, b], at(0)); sample([a, b, c], at(30)); sample([b, c], at(60));
  const out = daily(dir, date, [change('00:00', null, running), change('00:00', null, running, 'DM-4')],
    at(90), [{ start: at(20), end: at(25) }]);
  assert.deepEqual(out.totals, { work: 55, worker: 110, wait: 5, unknown: 30, elapsed: 90 });
  assert.equal(out.tasks.get('DM-3').worker, 80);
  assert.equal(out.tasks.get('DM-4').work, 30);
});

test('입력·승인·한도·sleep 대기와 근거 없는 working, 일반 PM을 작업에서 제외한다', t => {
  const dir = fixture(t);
  const sample = sampler(dir);
  for (const tool of ['waiting for input', 'waiting for approval', 'usage limit reached', 'sleep 60']) {
    const a = worker(tool);
    sample([a], at(0)); sample([a], at(30));
    assert.equal(observe(a).kind, 'wait');
  }
  assert.equal(observe({ ...worker(''), toolName: '' }), null);
  assert.equal(observe({ ...worker('npm test'), prompt: 'You are the PM' }), null);
  assert.equal(observe({ ...worker('npm test'), hasLivePty: false }), null);
  assert.equal(observe({ ...worker(''), state: 'waiting_for_input' }).kind, 'wait');
  const out = daily(dir, date, [change('00:00', null, running), change('00:01', running, '결정 대기')], at(120), []);
  assert.deepEqual(out.totals, { work: 0, worker: 0, wait: 90, unknown: 30, elapsed: 120 });
});

test('표본을 KST 자정에서 나누고 종료 시각은 다음 구간에 포함한다', t => {
  const dir = fixture(t, [change('23:59', null, running)]);
  const sample = sampler(dir);
  sample([worker('pytest')], at(-15)); sample([worker('pytest')], at(15));
  assert.equal(daily(dir, '2026-12-12', [change('23:59', null, running)], at(60), []).totals.work, 15);
  const events = [change('00:01', running, done), change('00:01', running, done)];
  assert.deepEqual(daily(dir, date, events, at(100), []).totals,
    { work: 15, worker: 15, wait: 0, unknown: 45, elapsed: 60 });
  assert.equal(daily(dir, date, [change('00:00', running, done)], at(100), []).totals.elapsed, 0);
});
