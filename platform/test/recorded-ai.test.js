'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const code = require('node:fs').readFileSync(require.resolve('../server.js'),'utf8');
const parse = Function('taskState', code.slice(code.indexOf('function parseLedger('),code.indexOf('function leadCtxs('))+';return parseLedger')(require('../task-state'));
const row = fields => '## T-1 Test\n- 상태: 끝남\n- 배정 확인: '+fields;
const read = text => parse(text)[0].recordedAI;
test('one explicit assignment, no inferred fields',()=>{
  assert.deepEqual(read(row('agent=codex model=gpt-6.3-astra effort=high')), {service:'codex',model:'gpt-6.3-astra',effort:'high'});
  assert.deepEqual(read(row('서비스: Claude · 추론 강도: medium')), {service:'claude',effort:'medium'});
  assert.deepEqual(read(row('Gemini')), {service:'antigravity'});
});
test('reject unsupported, ambiguous and unrelated evidence',()=>{
  for(const fields of ['model=opus','agent=other','agent=codex model=<img>','agent=codex effort=high effort=low','agent=codex model=sk-secret','Claude model=gpt-5','agent=codex '+ 'x'.repeat(600),'agent=codex\n- 배정 확인: model=gpt-5','agent=codex\n'+row('Claude')])
    assert.equal(read(row(fields)),undefined,fields);
  for(const prefix of ['~~~','<!--','### Other'])
    assert.equal(read('## T-1 Test\n- 상태: 끝남\n'+prefix+'\n- 배정 확인: Claude'),undefined);
  assert.equal(read('## T-1 Test\n- 상태: 끝남\n- 워커: codex\n'+row('Claude').replace('T-1','T-2')),undefined);
});
test('isolated worker flags, no context or role defaults exported',()=>{
  const text=row('워커 ctx_123456abcdef --agent codex --model gpt-6-luna --effort low');
  assert.deepEqual(read(text),{service:'codex',model:'gpt-6-luna',effort:'low'});
  assert.equal(read(text.replace('끝남','진행 중')),undefined);
  assert.equal(read(row('agent=codex / model=gpt-5')),undefined);
  assert.equal(read(row('agent=codex ctx_123456abcdef model=gpt-5')),undefined);
});
test('visible confirmation keys invalidate each other in either order',()=>{
  const base='## T-1 Test\n- 상태: 끝남\n', first='- 배정 확인: codex';
  for(const other of ['- 배정 확인: Claude <!-- retry -->','-  배정 확인: Claude','- 배정 확인 : <!-- retry -->','- 배정 확인: worker Astra low']){
    for(const pair of [[first,other],[other,first]]) assert.equal(read(base+pair.join('\n')),undefined,pair.join('\n'));
  }
  for(const example of ['<!-- - 배정 확인: Claude -->','<!--\n- 배정 확인: Claude\n-->','~~~\n- 배정 확인: Claude\n~~~'])
    assert.deepEqual(read(base+example+'\n'+first),{service:'codex'});
});
test('timestamped explicit service',()=>{
  assert.deepEqual(read(row('2026-12-17 18:14:24 · agent=codex model=gpt-6.3-astra effort=low')),{service:'codex',model:'gpt-6.3-astra',effort:'low'});
});
test('literal Astra role labels do not imply a service',()=>{
  for(const prefix of ['', '2026-12-17 18:14:24 · ']){
    for(const [role,effort] of [['worker','low'],['complex','medium']])
      assert.deepEqual(read(row(prefix+role+' Astra '+effort)),{model:'Astra',effort});
    for(const bad of ['worker Astra low Claude','worker <img> low','complex Astra unknown','other Astra low','worker Astra low <!-- extra -->','2026-12-17 29:14:24 · codex'])
      assert.equal(read(row(prefix+bad)),undefined,bad);
  }
});
