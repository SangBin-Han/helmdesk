// AP-67: 재시작 판정(restart-safety.js)과 server.js의 값 모으기(restartSnapshot)를 시험한다. 실행: node platform/test/restart-safety.test.js
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const { restartSafety, countDrafts } = require('../restart-safety');

// 1. 판정 표: 값만 바꾼 snapshot
const idle = { workers: 0, leads: 0, drafts: 0, jobs: {} };
const S = o => restartSafety({ ...idle, ...o });
assert.deepStrictEqual(S({}), { safe: true, reasons: [] });
assert.deepStrictEqual(S({ workers: 2, drafts: 1 }), { safe: false, reasons: ['워커 2명 실행 중', '결정 작성 중 1건'] });
assert.deepStrictEqual(S({ leads: 1 }).reasons, ['팀장 1명 실행 중']);
assert.deepStrictEqual(S({ jobs: { sync: true, shutdown: true, team: true } }).reasons, ['동기화 중', '종료 점검 중', '팀 변경 중']);
assert.deepStrictEqual(S({ jobs: { sync: false } }), { safe: true, reasons: [] });
// 모르는 값은 안전하지 않음
assert.deepStrictEqual(S({ workers: null }), { safe: false, reasons: ['워커 상태 모름'] });
assert.deepStrictEqual(S({ drafts: undefined }), { safe: false, reasons: ['결정 상태 모름'] });
assert.strictEqual(restartSafety().safe, false);
assert.strictEqual(restartSafety(null).safe, false);
assert.strictEqual(S({ workers: '2' }).safe, false);

// 2. 결정 작성 중 수: 30분 넘은 draft는 버려진 것으로 보고 세지 않는다. 시각이 없는 draft는 센다.
const now = new Date('2026-12-17T10:00:00').getTime();
assert.strictEqual(countDrafts([{ status: 'draft', asked_at: '2026-12-17 09:50' }, { status: 'draft', asked_at: '2026-12-17 09:00' }, { status: 'draft' }, { status: 'open' }], now), 2);
assert.strictEqual(countDrafts(undefined, now), null);

// 3. server.js의 restartSnapshot: 장부 ctx와 Orca 상태로 워커·팀장 수를 센다 (pmBusy와 같은 방법)
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const grab = name => { const i = src.indexOf(`function ${name}(`); let d = 0; for (let k = src.indexOf(') {', i) + 2; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1); } };
const CHECK = src.match(/const CHECK_RE = .*;/)[0];
global.restartMod = require('../restart-safety');
(0, eval)([CHECK, 'const restartMod = global.restartMod;', grab('workerCtxs'), grab('leadCtxs'), grab('liveCtxs'), grab('restartSnapshot'), 'global.snap = restartSnapshot;'].join('\n'));
const ow = new Map([['ctx_aa11', { done: false }], ['ctx_bb22', { done: false }], ['ctx_cc33', { done: true }]]);
const proj = (...tasks) => [{ name: 'p', tasks }];
const t = (worker = '', lead = '') => ({ worker, lead });
const J = { sync: false };
// 실행 중 워커 2, 팀장 1, 보고 끝난 워커와 Orca 목록에 없는 워커는 세지 않음
let s = snap(proj(t('ctx_aa11'), t('ctx_bb22', '보안 ctx_aa11'), t('ctx_cc33'), t('ctx_ee55')), [{ status: 'draft', asked_at: '2026-12-17 09:55' }], ow, J, now);
assert.deepStrictEqual(s, { workers: 2, leads: 1, drafts: 1, jobs: J });
assert.deepStrictEqual(restartSafety(s).reasons, ['워커 2명 실행 중', '팀장 1명 실행 중', '결정 작성 중 1건']);
// Orca 상태 모름 + 장부에 끝나지 않은 ctx → 모름
s = snap(proj(t('ctx_aa11')), [], null, J, now);
assert.strictEqual(s.workers, null); assert.deepStrictEqual(restartSafety(s), { safe: false, reasons: ['워커 상태 모름'] });
// 장부상 모두 끝났으면 Orca를 몰라도 안전
s = snap(proj(t('없음 (ctx_aa11 끝남)'), t('', '보안 ctx_bb22 끝남')), [{ status: 'open' }], null, J, now);
assert.deepStrictEqual(restartSafety(s), { safe: true, reasons: [] });

// 4. 연결: /api/state와 페이지
assert.ok(src.includes('restart: LOCAL || !workers ? null : restartNow(s, workers)'), '/api/state에 restart가 없다');
assert.ok(src.includes("url.pathname === '/api/restart-safety'"), '/api/restart-safety가 없다');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
assert.doesNotMatch(html, /\bid\s*=\s*["']?restart-(home|board)\b/i);
assert.doesNotMatch(html, /class=["'][^"']*\brestartline\b/);
assert.match(html, /id="restart-banner"/);

// 실제 화면 함수에 합성 응답을 넣고 같은 배너에서 안내가 바뀌는지 확인한다.
require('node:test')('변경 배너는 최신 판정만 표시하고 조회 실패와 변경 해소를 반영한다', async () => {
  const banner = { children: [], replaceChildren(...kids) { this.children = kids; } };
  const line = () => banner.children.find(k => k.id === 'restart-availability');
  const stub = { close() {}, replaceChildren() {} };
  const noop = () => {};
  const ui = {
    document: { getElementById: id => id === 'restart-banner' ? banner : id === 'restart-availability' ? line() : stub },
    el: (tag, attrs, textContent) => ({ ...attrs, textContent, addEventListener: noop,
      remove() { banner.children = banner.children.filter(k => k !== this); } }),
    lastState: { restart: S({}) }, verNotice: false,
    fetch: async () => { throw Error('offline'); },
    expireActivity: noop, composing:false, searchSeq: 0, stateRead: 0, tipHide: noop, showProfile: noop, renderOps: noop, drawCollection: noop,
    drawAlertLine: noop, homeError: noop, clearDevelopment: noop, cardViews: new Map(), boardFilter: {}, logFilter: {}, localPrefix: ''
  };
  const functions = ['drawRestartLine', 'drawRestartBanner', 'load', 'loadVersion'].map(name =>
    html.match(new RegExp('(?:async )?function ' + name + '\\([^]*?\\n}'))[0]);
  require('node:vm').runInNewContext(functions.join('\n'), ui);
  assert.ok(ui.load.toString().includes('drawRestartLine(s);'));
  const changed = { restart: true };
  const safe = () => assert.match(line().textContent, /재시작 조건을 충족합니다/);
  const unknown = () => {
    assert.match(line().textContent, /재시작을 보류하세요/);
    assert.doesNotMatch(line().textContent, /충족합니다|워커 2명/);
  };
  ui.drawRestartBanner({ restart: false });
  assert.strictEqual(banner.children.length, 0);
  ui.drawRestartBanner(changed);
  safe();
  ui.drawRestartLine({ restart: S({ workers: 2 }) });
  assert.match(line().textContent, /재시작하지 마세요.*워커 2명 실행 중/);
  assert.doesNotMatch(line().textContent, /충족합니다/);
  ui.drawRestartLine({});
  unknown();
  ui.drawRestartBanner(changed);
  safe();
  await ui.load();
  unknown();
  ui.drawRestartBanner(changed);
  unknown();
  ui.lastState = { restart: S({}) };
  for (const fetchVersion of [ui.fetch, async () => ({ ok: false })]) {
    ui.fetch = fetchVersion;
    ui.drawRestartBanner(changed);
    safe();
    await ui.loadVersion();
    assert.strictEqual(line(), undefined);
  }
  ui.drawRestartBanner({ restart: true, auto: { failed: { reason: '오류' } } });
  assert.strictEqual(line(), undefined);
  assert.match(banner.children[0].textContent, /오류/);
  ui.verNotice = true;
  ui.drawRestartBanner(changed);
  assert.strictEqual(line(), undefined);
  assert.match(banner.children[0].textContent, /새로고침/);
  ui.verNotice = false;
  ui.drawRestartBanner(changed);
  safe();
  ui.drawRestartBanner({ restart: false });
  ui.drawRestartLine(ui.lastState);
  assert.strictEqual(banner.children.length, 0);
});

// 장부에 아직 없는 배정과 일부만 읽은 목록도 최종 확인에서 걸러야 한다.
const finalCheck = Function('restartMod', 'freshOrcaWorkers', 'state', 'restartSnapshot',
  'serverJobs', 'recentlyWritten', 'syncSvc',
  'const pageEditingAt=0, pageWriteAt=0, PAGE_QUIET_MS=60000;' +
  src.slice(src.indexOf('async function autoSnapshot('), src.indexOf('const readFailed =')) +
  'return async () => restartMod.restartSafety(await autoSnapshot(100000, true));');
require('node:test')('최종 배정 조회가 온전하고 비어 있을 때만 재시작 후보로 남는다', async () => {
  for (const [workers, safe] of [[null, false], [Object.assign(new Map(), {queueIncomplete:true}), false],
    [new Map([['new', {done:false}]]), false], [new Map(), true]]) {
    const check = finalCheck(global.restartMod, async strict => { assert.strictEqual(strict, true); return workers; },
      () => ({projects:[], decisions:[]}), snap, () => ({}), () => ({}), {paused:() => false});
    assert.strictEqual((await check()).safe, safe);
  }
});
