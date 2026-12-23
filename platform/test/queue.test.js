// AP-49: server.js의 대기 순서 판정 함수(대기 순서 줄, 먼저 하기 요청, PM 줄 값)를 떼어 와 시험한다. 실행: node platform/test/queue.test.js
const fs = require('fs'); const assert = require('assert');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const grab = name => { let i = src.indexOf(`function ${name}(`); if (src.slice(i - 6, i) === "async ") i -= 6; let d = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1); } };
const LIMIT = src.match(/const WORKER_LIMIT = .*;/)[0];
(0, eval)([LIMIT, grab('workerCtxs'), grab('liveCtxs'), grab('parseQueue'), grab('countQueueAsks'), grab('queueInfo'), 'global.Q={parseQueue,countQueueAsks,queueInfo,WORKER_LIMIT};'].join('\n'));

// parseQueue: 줄 없음, 없음, 여러 작업, 첫 ## 뒤의 같은 줄
const head = '# 작업 장부: x\n\n마지막 갱신: 2026-12-11\n';
assert.strictEqual(Q.parseQueue(head + '\n## AP-01 a\n- 상태: 할 수 있음\n'), null, '줄 없음');
assert.deepStrictEqual(Q.parseQueue(head + '- 대기 순서: 없음\n\n## AP-01 a\n'), [], '없음');
assert.deepStrictEqual(Q.parseQueue(head + '- 대기 순서: AP-44, AP-42, AP-43\r\n## AP-01 a\n'), ['AP-44', 'AP-42', 'AP-43'], '여러 작업');
assert.deepStrictEqual(Q.parseQueue(head + '- 대기 순서: AP-44 → AP-42, AP-44\n'), ['AP-44', 'AP-42'], '구분 기호와 중복');
assert.strictEqual(Q.parseQueue(head + '\n## AP-01 a\n- 대기 순서: AP-01\n'), null, '첫 ## 뒤는 읽지 않음');

// countQueueAsks: 요청만, 처리됨, 두 번 눌러 하나만 처리
assert.strictEqual(Q.countQueueAsks(''), 0);
assert.strictEqual(Q.countQueueAsks('- 2026-12-11 22:40 first\n'), 1, '요청 줄만');
assert.strictEqual(Q.countQueueAsks('- 2026-12-11 22:40 first\r\n  - 처리 (PM, 2026-12-11 22:45): 맨 앞으로 옮겼다.\r\n'), 0, '처리 줄 있음');
assert.strictEqual(Q.countQueueAsks('- 2026-12-11 22:40 first\n  - 처리 (PM, 2026-12-11 22:45): 옮겼다.\n- 2026-12-11 23:00 first\n'), 1, '두 번째 요청은 남음');

// queueInfo
const tasks = [
  { id: 'AP-01', status: '진행 중', worker: 'ctx_a1' },
  { id: 'AP-02', status: '진행 중', worker: 'ctx_d0 (2026-12-11 시작)' },
  { id: 'AP-03', status: '끝남', worker: '없음 (ctx_0d 끝남)' },
  { id: 'AP-04', status: '할 수 있음', worker: '' },
  { id: 'AP-05', status: '할 수 있음', worker: '' },
  { id: 'AP-06', status: '할 수 있음', worker: '' },
];
const ow = new Map([['ctx_a1', { done: false }], ['ctx_d0', { done: true }]]);
const none = () => 0;
// Orca 상태를 모르면 live: null
assert.strictEqual(Q.queueInfo(tasks, null, null, none).live, null, 'Orca 모름');
// Orca 상태가 있으면 실행 중 워커 수. 보고를 마친 워커와 장부에 끝남으로 적힌 워커는 세지 않는다.
const a = Q.queueInfo(tasks, ['AP-01', 'AP-06', 'AP-99', 'AP-04'], ow, id => (id === 'AP-04' ? 1 : 0));
assert.strictEqual(a.live, 1);
assert.strictEqual(a.max, 3);
assert.strictEqual(a.waiting, 3, '할 수 있음 작업 수');
// 순번은 할 수 있음 작업만으로 1부터 이어진다. 시작한 AP-01과 없는 AP-99는 빠지고, 줄에 없는 AP-05는 순번이 없다.
assert.deepStrictEqual(a.order, { 'AP-06': 1, 'AP-04': 2 });
assert.deepStrictEqual(a.asks, { 'AP-04': 1 });
// 대기 순서 줄이 없으면 order: null
assert.strictEqual(Q.queueInfo(tasks, null, ow, none).order, null);
assert.deepStrictEqual(Q.queueInfo(tasks, [], ow, none).order, {});
// 끝나지 않은 ctx가 없으면 Orca 상태를 몰라도 0이다.
assert.strictEqual(Q.queueInfo([{ id: 'AP-07', status: '할 수 있음', worker: '' }], null, null, none).live, 0);
console.log('queue.test.js: 모두 통과');
