'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reader, measured } = require('../local-usage');
const timestamp = '2025-01-01T15:00:00Z', date = '2025-01-02';
const pair = n => ({ input_tokens: n, output_tokens: n });
const codex = (n, last) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count',
  info: { total_token_usage: pair(n), last_token_usage: last == null ? undefined : pair(last) } } });
const claude = { timestamp, type: 'assistant', message: { usage: { ...pair(1), cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } } };
const gemini = { timestamp, type: 'gemini', tokens: { input: 2, output: 3, cached: 1, thoughts: 4, total: 9 } };
function read(service, ...records) {
  const days = {}, stream = reader(service, days, new Set());
  const bytes = Buffer.from(records.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n'));
  for (let i = 0; i < bytes.length; i += 3) stream.write(bytes.subarray(i, i + 3));
  stream.end();
  return days;
}
test('누적 갱신과 중복을 제외하고 한국 날짜로 계산한다', () => {
  assert.deepEqual(read('Codex', codex(30,2), { ...codex(30,2), timestamp: '2025-01-02T00:00:00Z' }, codex(34), codex(36,2)), { [date]: 16 });
  assert.deepEqual(read('Codex', codex(100)), {});
});
test('중첩된 가짜 기록, 잘린 행, 중복 키와 잘못된 값은 제외한다', () => {
  const line = JSON.stringify(codex(5,5));
  assert.deepEqual(read('Codex', { nested: codex(5,5), content: line }, line.slice(0,-1), line+'!', line.replace('{','{"type":"event_msg",'),
    codex(-1,1), codex(1.5,1), codex(100,'10'), { ...codex(1,1), type: 'other' }), {});
  assert.deepEqual(read('Claude', { ...claude, message: { content: [claude.message] } }, { ...claude, type: 'user' }, { ...claude, timestamp:'2025-02-31T00:00:00Z' }), {});
});
test('Claude 캐시와 Gemini 추론을 한 번씩 더하고 손상된 문서를 제외한다', () => {
  assert.deepEqual(read('Claude', claude, claude), { [date]: 8 });
  const doc = JSON.stringify({ messages: [gemini, gemini, { type:'user', content: gemini }] }, null, 2);
  assert.deepEqual(read('Gemini', doc), { [date]: 9 });
  assert.deepEqual(read('Gemini', doc.slice(0,-1)), {});
});
test('측정된 0과 미확인을 구분하고 작업 연결을 만들지 않는다', () => {
  const totals = { Codex: read('Codex', codex(0,0)) };
  const [row] = measured([{service:'Codex'}], [date,'2025-01-03'], totals);
  assert.deepEqual(row.day, { state:'unknown', usage:null, median:null, n:null });
  assert.deepEqual(row.week, { state:'partial', usage:0, median:null, n:null });
});
