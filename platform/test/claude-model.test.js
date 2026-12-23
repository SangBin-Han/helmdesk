'use strict';
// AP-74: Claude 세션의 대화 기록 끝부분에서 메인 대화의 마지막 모델 ID만 읽는지 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelReader, lastModel } = require('../claude-model');

const row = (model, extra = {}) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { model, content: [{ type: 'text', text: 'secret' }] }, ...extra });

test('메인 대화의 마지막 모델 ID를 돌려주고 <synthetic>과 사이드체인은 건너뛴다', () => {
  const text = [row('claude-opus-5'), row('claude-opus-5-5'), row('<synthetic>'), row('claude-haiku-5-5', { isSidechain: true }),
    JSON.stringify({ type: 'user', message: { content: '"model":"claude-x-1" "assistant"' } })].join('\n');
  assert.strictEqual(lastModel(text, false), 'claude-opus-5-5');
  assert.strictEqual(lastModel('{"type":"assistant","message":{"model":"claude-opus-5-5"}}\n' + row('<synthetic>'), true), null); // 잘린 첫 줄은 버린다.
  assert.strictEqual(lastModel('not json "model" "assistant"', false), null);
});

test('pid의 세션 파일로 대화 기록을 찾고, 없거나 형식이 다르면 null이다', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap74-'));
  try {
    const sid = '00000000-0000-4000-8000-000000000001', cwd = 'D:\\work\\a-b';
    fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'D--work-a-b'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '123.json'), JSON.stringify({ pid: 123, sessionId: sid, cwd }));
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '124.json'), JSON.stringify({ pid: 124, sessionId: '../x', cwd }));
    const file = path.join(home, '.claude', 'projects', 'D--work-a-b', `${sid}.jsonl`);
    fs.writeFileSync(file, row('claude-opus-5-5') + '\n' + 'x'.repeat(100 * 1024) + '\n');
    const modelOf = createModelReader(home);
    assert.strictEqual(modelOf(123), 'claude-opus-5-5'); // 64KiB 안에 없으면 512KiB까지 읽는다.
    assert.strictEqual(modelOf(124), null);
    assert.strictEqual(modelOf(999), null);
    assert.strictEqual(modelOf('1/../2'), null);
    fs.appendFileSync(file, row('claude-sonnet-5-5') + '\n');
    assert.strictEqual(modelOf(123), 'claude-sonnet-5-5'); // 파일이 바뀌면 다시 읽는다.
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
