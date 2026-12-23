// AP-40: server.js의 팀장 판정 함수(점검 줄, 팀장 줄, 실행 중 판정)를 떼어 와 시험한다. 실행: node platform/test/leads.test.js
const fs = require('fs'); const assert = require('assert');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
const grab = name => { let i = src.indexOf(`function ${name}(`); if (src.slice(i - 6, i) === "async ") i -= 6; let d = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1); } };
const CHECK = src.match(/const CHECK_RE = .*;/)[0];
(0, eval)([CHECK, grab('workerCtxs'), grab('parseChecks'), grab('leadCtxs'), grab('liveCtxs'), grab('pmBusy'), 'const HOSTS = new Set(["127.0.0.1:4517"]);', grab('readWriteBody'), 'global.T={workerCtxs,parseChecks,leadCtxs,liveCtxs,pmBusy,readWriteBody};'].join('\n'));
const W = T;
assert.deepStrictEqual(W.parseChecks('계획 디자인 통과, 결과 보안 대기 · 결과 개발 수정 요청, 엉터리'), [
  { kind: '계획', role: '디자인', state: '통과' }, { kind: '결과', role: '보안', state: '대기' }, { kind: '결과', role: '개발', state: '수정 요청' }]);
assert.deepStrictEqual(W.parseChecks(''), []);
const L = W.leadCtxs('디자인 ctx_aa11 끝남, 보안 ctx_bb22');
assert.deepStrictEqual(L.map(x => [x.role, x.ended]), [['디자인', true], ['보안', false]]);
const ow = new Map([['ctx_bb22', { done: false }], ['ctx_cc33', { done: true }], ['ctx_dd44', { done: false }]]);
// 팀장 실행 중
assert.strictEqual(W.liveCtxs(L, ow).length, 1);
// Orca 상태 모름
assert.strictEqual(W.liveCtxs(L, null), null);
// 워커: 실행 중, 보고 끝남, 장부 끝남, Orca 목록에 없음
assert.strictEqual(W.liveCtxs(W.workerCtxs('ctx_dd44'), ow).length, 1);
assert.strictEqual(W.liveCtxs(W.workerCtxs('ctx_cc33'), ow).length, 0);
assert.strictEqual(W.liveCtxs(W.workerCtxs('없음 (ctx_dd44 끝남)'), ow).length, 0);
assert.strictEqual(W.liveCtxs(W.workerCtxs('ctx_ee55'), ow).length, 0);
// 모두 끝남
assert.strictEqual(W.liveCtxs(W.leadCtxs('디자인 ctx_aa11 끝남, 보안 ctx_bb22 끝남'), ow).length, 0);
// 장부에 끝나지 않은 ctx가 없으면 Orca 상태를 몰라도 실행 중인 것이 없다.
assert.deepStrictEqual(W.liveCtxs(W.workerCtxs('없음 (ctx_dd44 끝남)'), null), []);
// sweep의 PM 종료 판정(pmBusy)
const task = (worker, lead) => ({ worker, lead });
assert.strictEqual(W.pmBusy([task('ctx_dd44', '')], ow), true, '워커 실행 중');
assert.strictEqual(W.pmBusy([task('ctx_cc33', '디자인 ctx_bb22')], ow), true, '팀장 실행 중');
assert.strictEqual(W.pmBusy([task('ctx_cc33', '디자인 ctx_aa11 끝남')], ow), false, '모두 끝남');
assert.strictEqual(W.pmBusy([task('ctx_cc33', '')], null), true, 'Orca 모름');
assert.strictEqual(W.pmBusy([task('없음 (ctx_cc33 끝남)', '')], null), false, '장부상 모두 끝남이면 Orca를 몰라도 닫을 수 있음');
// 쓰기 본문: 한글이 조각 경계에서 나뉘어도 깨지지 않는다
(async () => {
  const buf = Buffer.from(JSON.stringify({ text: '한글 문서' }), 'utf8');
  const cut = buf.indexOf(Buffer.from('한', 'utf8')) + 1;
  const req = (h, chunks) => ({ headers: h, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } });
  const ok = await W.readWriteBody(req({ 'x-decision-page': '1' }, [buf.subarray(0, cut), buf.subarray(cut)]), 1000);
  assert.deepStrictEqual(ok, [0, { text: '한글 문서' }]);
  assert.strictEqual((await W.readWriteBody(req({}, [buf]), 1000))[0], 403);
  assert.strictEqual((await W.readWriteBody(req({ 'x-decision-page': '1', origin: 'http://evil.example' }, [buf]), 1000))[0], 403);
  assert.strictEqual((await W.readWriteBody(req({ 'x-decision-page': '1' }, [buf]), 5))[0], 413);
  // AP-51: 본문은 JSON 객체여야 한다. 빈 본문은 {}로 읽는다.
  const H = { 'x-decision-page': '1' };
  for (const bad of ['[1,2]', '"글자"', '42', 'null']) assert.deepStrictEqual(await W.readWriteBody(req(H, [Buffer.from(bad, 'utf8')]), 1000), [400, { error: 'JSON 형식이 틀립니다.' }], bad);
  assert.deepStrictEqual(await W.readWriteBody(req(H, []), 1000), [0, {}]);
  assert.strictEqual((await W.readWriteBody(req(H, [Buffer.from('{틀림', 'utf8')]), 1000))[0], 400);
  // AP-51: 쓰기 API는 모두 readWriteBody로 본문을 읽는다. 요청 본문을 직접 읽는 곳은 이 함수 하나뿐이어야 한다.
  assert.strictEqual(src.split('for await (const chunk of req)').length - 1, 1, 'readWriteBody 밖에서 요청 본문을 직접 읽는다');
  console.log('모든 시험 통과');
})().catch(e => { console.error(e); process.exit(1); });
