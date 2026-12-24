'use strict';
// AP-137: 짧은 실패는 셸이 스스로 회복하고, 실제 끊김은 바로 보인다. 셸 스크립트 전체를 가짜 DOM, 시계, 서버로 실행한다.
// 실행: node --test platform/test/page-connection.test.js  (SHELL_HTML로 다른 셸 파일을 지정할 수 있다)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shellHtml = fs.readFileSync(process.env.SHELL_HTML || path.join(__dirname, '..', 'workspace-shell.html'), 'utf8').replace(/\r\n/g, '\n');
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
const HANG = Symbol('hang'), DROP = Symbol('drop');

class Node {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.textContent = ''; }
  append(...k) { this.kids.push(...k); } prepend() {} remove() { this.gone = true; } replaceChildren(...k) { this.kids = k; } focus() {}
  setAttribute(k, v) { this.attrs[k] = String(v); }
  querySelector() { return null; } querySelectorAll() { return []; }
  showModal() { this.open = true; } close() { this.open = false; }
}
// faults[action]: 요청마다 하나씩 꺼내 쓰는 고장. HANG(응답 없음), DROP(연결 실패), 숫자(HTTP 상태), 함수(직접 응답).
// s.server는 실제 서버의 규칙(표 한 번 사용, 전환 기록, 세대 확인)을 줄여서 흉내 낸다.
async function open({ faults = {}, reloads = 0, start = true } = {}) {
  const s = { now: 1000, timers: [], calls: [], frames: [], ports: [], faults, reloaded: 0, store: { 'helmdesk.reopen': reloads || undefined }, active: {}, peak: {} };
  const server = s.server = { generation: 0, ticket: null, records: {}, selected: null, tickets: 0, seed: true };
  const fail = status => { throw Object.assign(Error(), { status }); };
  const list = () => ({ version: 1, selected: server.selected, rows: ['installation', 'other'].map(id => ({ id, name: id, available: true })) });
  const answers = server.answers = {
    bootstrap() { if (!server.seed) fail(403); server.seed = false; return { doc: 'd', secret: 'x', generation: 0, run: 'r0', recovery: 'y', menu: list() }; },
    preview: b => ({ ticket: server.ticket = 't' + ++server.tickets, row: { id: b.input.id } }),
    switch(b, h) {
      if (h['X-Generation'] !== String(server.generation) || server.ticket !== b.ticket) fail(409);
      server.ticket = null;
      if (server.reject-- > 0) return server.records[b.request] = { state: 'rejected' };
      server.selected = b.target;
      return server.records[b.request] = { state: 'committed', generation: ++server.generation, run: 'r' + server.generation };
    },
    status: b => server.records[b.request] || fail(403),
    list(b, h) { if (h['X-Generation'] !== String(server.generation)) fail(409); if (b.cancel && b.cancel === server.ticket) server.ticket = null; return list(); },
    receipt: () => fail(403), release: () => ({ ok: true }),
    data: b => ({ code: 200, value: { route: b.route } }) };
  const setTimer = (f, ms = 0, every = 0) => { const t = { f, at: s.now + ms, every }; s.timers.push(t); return t; };
  const fetch = (url, o) => new Promise((resolve, reject) => {
    const action = url.split('/').pop(), body = JSON.parse(o.body);
    s.calls.push({ action, body, at: s.now, route: body.route, method: body.method });
    s.active[action] = (s.active[action] || 0) + 1; s.peak[action] = Math.max(s.peak[action] || 0, s.active[action]);
    const end = (go, v) => { s.active[action]--; go(v); };
    const reply = answer => { try { const v = answer(); end(resolve, { ok: true, status: 200, json: async () => v }); }
      catch (e) { if (!e.status) throw e; end(resolve, { ok: false, status: e.status, json: async () => ({}) }); } };
    const fault = s.faults[action]?.length ? s.faults[action].shift() : s.down;
    if (typeof fault === 'function') { fault().then(v => end(resolve, { ok: true, status: 200, json: async () => v })); return; }
    if (fault === DROP) return end(reject, TypeError('Failed to fetch'));
    if (typeof fault === 'number') return reply(() => fail(fault));
    if (fault) { setTimer(() => end(reject, Object.assign(Error(), { name: 'TimeoutError' })), o.signal.ms); s.late = () => answers[action](body, o.headers); return; }
    reply(() => answers[action](body, o.headers));
  });
  const cache = s.dom = {}, document = { documentElement:{dataset:{}}, body: new Node('body'), createElement: t => new Node(t),
    querySelector: q => cache[q] ??= Object.assign(new Node(q), { open: false }) };
  document.body.append = f => s.frames.push(f);
  class MessageChannel { constructor() { this.port1 = { sent: [], postMessage(m) { this.sent.push(m); }, close() {} }; this.port2 = {}; s.ports.push(this.port1); } }
  const code = shellHtml.match(/<script>\n([\s\S]*)<\/script>\n<\/html>/)[1].replace('/*ROUTES*/', 'function allowed(){return true}')
    .replace('/*BOOT*/', JSON.stringify({ seed: 's', namespace: 'n', source: Buffer.from('<head></head>').toString('base64') }));
  const names = { matchMedia:()=>({matches:false,addEventListener(){}}),document, window: {}, navigator: {}, location: Object.assign(new URL('http://127.0.0.1:4517/'), { reload: () => { s.reloaded++; } }),
    performance: { now: () => s.now }, fetch, MessageChannel, localStorage: {}, AbortSignal: { timeout: ms => ({ ms }) },
    sessionStorage: { getItem: k => s.store[k] ?? null, setItem: (k, v) => { s.store[k] = v; }, removeItem: k => { delete s.store[k]; } },
    setInterval: (f, ms) => setTimer(f, ms, ms), setTimeout: setTimer, clearTimeout: t => { s.timers = s.timers.filter(x => x !== t); },
    addEventListener: () => {}, requestAnimationFrame: () => 0 };
  s.shell = Function(...Object.keys(names), code + '\nreturn {go: t => perform(() => switchTo("t", t, 1, false)), menu: () => badge.onclick()}')(...Object.values(names));
  await settle();
  // 시계를 ms만큼 돌린다. 때가 된 타이머를 순서대로 실행한다.
  s.run = async ms => {
    const end = s.now + ms;
    for (;;) {
      const t = s.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!t) break;
      s.now = Math.max(s.now, t.at);
      if (t.every) t.at += t.every; else s.timers = s.timers.filter(x => x !== t);
      t.f(); await settle();
    }
    s.now = end;
  };
  s.frame = () => s.frames.at(-1); s.port = () => s.ports.at(-1);
  s.lost = () => cache['#offline']?.hidden === false;
  s.wait = () => cache['#wait']?.textContent || '';
  s.count = a => s.calls.filter(c => c.action === a).length;
  s.say = (m, p = s.port()) => { p.onmessage({ data: { generation: server.generation, run: 'r' + server.generation, ...m } }); return settle(); };
  s.data = (id, method, route, body = null) => s.say({ type: 'data', id, call: { method, route, query: {}, body } });
  s.answer = id => s.port().sent.find(m => m.id === id);
  if (start) { assert.equal(s.frames.length, 1, '본문이 뜨지 않았다'); await s.say({ type: 'ready' }); assert.equal(s.frame().hidden, false); }
  return s;
}
const sealed = s => s.ports.some(p => p.sent.some(m => m.type === 'offline'));

// 본문의 load()를 그대로 실행한다. 그리는 함수는 모두 빈 함수로 둔다.
test('본문: 첫 조회를 다음 조회가 대신해도 처음 그린 때 ready를 한 번 보낸다', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  const from = html.indexOf('async function load(force) {'), to = html.indexOf('let checking=false, delay=500;', from);
  assert.ok(from > 0 && to > from);
  const sent = [], answers = [];
  const any = new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? () => [][Symbol.iterator]() : k === 'then' ? undefined : any, set: () => true, apply: () => any });
  const own = { composing:false, deferred:false, document:{activeElement:{matches:()=>false,closest:()=>null},getElementById:()=>any}, managed: { emit: m => sent.push(m.type), initial: '' }, stateRead: 0, lastState: null, localPrefix: '', cardViews: new Map(), expandedCard: '', lastKey: '', doneLogKey: '', currentTab: 'home',
    cardViewsFor: () => new Map(), crIsOpen: () => false, fetch: () => new Promise(r => answers.push(() => r({ ok: true, json: async () => ({ generatedAt: 0 }) }))) };
  const env = new Proxy(own, { has: (t, k) => k in t || !(k in globalThis), get: (t, k) => k === Symbol.unscopables ? undefined : k in t ? t[k] : any });
  const load = Function('env', `with(env){${html.slice(from, to)}\nreturn load;}`)(env);
  load(); await settle();
  assert.equal(answers.length, 2);
  for (const go of answers) { go(); await settle(); } // 앞 조회의 응답이 먼저 오지만 이미 무효다.
  assert.deepEqual(sent, ['ready']);
  load(); answers.at(-1)(); await settle(); assert.deepEqual(sent, ['ready']);
});

for (const [name, fault] of [['15초를 넘긴 응답', HANG], ['끊긴 요청', DROP], ['5xx', 503]])
  test(`폴링 한 번의 실패(${name})는 끊김이 아니고 스스로 회복한다`, async () => {
    const s = await open();
    s.faults.list = [fault];
    await s.run(5000 + (fault === HANG ? 15000 : 0));
    assert.equal(s.lost(), false);
    assert.equal(s.frame().hidden, false);
    assert.match(s.wait(), /^다시 연결하는 중 · /);
    await s.run(6000);
    assert.equal(s.lost(), false); assert.equal(s.wait(), ''); assert.equal(sealed(s), false);
    assert.equal(s.frames.length, 1, '본문을 다시 만들지 않는다');
  });

test('40초 동안 아무 응답이 없어도 본문과 입력을 두고 회복한다', async () => {
  const s = await open();
  s.down = HANG; await s.run(40000);
  assert.equal(s.lost(), false); assert.equal(s.frame().hidden, false);
  s.down = null; await s.run(60000);
  assert.equal(s.lost(), false); assert.equal(s.wait(), ''); assert.equal(sealed(s), false);
});

test('재시도 간격은 30초까지 늘고, 한 번에 하나만 보내며, 5분 뒤에 끝난다', async () => {
  const s = await open();
  await s.run(4000); s.calls.length = 0; s.down = DROP;
  await s.run(290000);
  const at = s.calls.filter(c => c.action === 'list').map(c => c.at), gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.deepEqual(gaps.slice(0, 7), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(Math.max(...gaps), 30000);
  assert.equal(s.lost(), false);
  await s.run(60000);
  assert.equal(s.lost(), true); assert.equal(s.frame().hidden, true);
  assert.match(s.dom['#why'].textContent, /연결 실패 상태가 5분 넘게/);
  const n = s.calls.length; await s.run(60000); assert.equal(s.calls.length, n);
});

test('응답이 없는 동안에도 폴링은 겹치지 않는다', async () => {
  const s = await open();
  s.peak.list = 0; s.down = HANG; await s.run(200000);
  assert.equal(s.peak.list, 1); assert.equal(s.lost(), false);
});

test('접근 권한 회수와 세대 변경은 바로 가리고 이유를 보인다', async () => {
  for (const [code, why] of [[403, /접속이 끝났습니다/], [409, /바뀌었습니다/]]) {
    const s = await open();
    s.faults.list = [code, code]; await s.run(5000);
    assert.equal(s.lost(), true, String(code)); assert.equal(s.frame().hidden, true); assert.equal(sealed(s), true);
    assert.match(s.dom['#why']?.textContent || '', why); assert.match(s.dom['#why'].textContent, new RegExp(`list · ${code}`));
  }
  const s = await open();
  s.server.generation++; await s.run(5000);
  assert.equal(s.lost(), true); assert.equal(s.frame().hidden, true);
});

test('다시 연결하는 중에 회수를 알면 바로 끝난다', async () => {
  const s = await open();
  s.faults.list = [DROP, 403]; await s.run(6000);
  assert.equal(s.lost(), true); assert.equal(s.frame().hidden, true); assert.equal(s.wait(), '');
});

test('409 한 번은 본문을 가린 채 다시 확인하고, 확인되기 전에는 보이지 않는다', async () => {
  const s = await open();
  s.faults.list = [409, HANG]; await s.run(5000);
  assert.equal(s.frame().hidden, true); assert.equal(s.lost(), false); assert.equal(sealed(s), false);
  await s.data(1, 'GET', 'load'); await s.data(2, 'POST', 'request', {}); await s.say({ type: 'ready' });
  assert.equal(s.frame().hidden, true); assert.equal(s.answer(2).code, 423);
  await s.run(20000);
  assert.equal(s.frame().hidden, false); assert.equal(s.lost(), false); assert.equal(s.answer(1).code, 200);
});

test('가리기 전에 보낸 요청이 늦게 성공해도 확인이 끝나기 전에는 보이지 않는다', async () => {
  const s = await open(); let free;
  s.server.answers.receipt = () => ({ state: 'committed' });
  s.faults.data = [DROP]; s.faults.list = [() => new Promise(r => { free = r; }), 409, HANG];
  await s.data(1, 'POST', 'settings/tabs', { saveId: 'x' });
  assert.equal(typeof free, 'function');
  await s.run(5000); // 폴링은 409를 받고 다시 확인하는 중이다.
  assert.equal(s.frame().hidden, true);
  free({ version: 1, selected: 'installation', rows: [] }); await settle();
  assert.equal(s.frame().hidden, true); assert.equal(s.lost(), false);
});

test('상태를 모르는 동안 쓰기는 보내지 않고, 조회는 하나로 합쳐 회복한 뒤 보낸다', async () => {
  const s = await open();
  s.down = DROP; await s.run(5000); s.calls.length = 0;
  await s.data(1, 'POST', 'request', { text: '입력' }); await s.data(2, 'GET', 'state'); await s.data(3, 'GET', 'state');
  s.shell.menu(); await settle();
  assert.equal(s.count('data'), 0); assert.equal(s.dom.dialog.open, false);
  assert.equal(s.answer(1).code, 423); assert.match(s.answer(1).value.error, /보내지 않았습니다/);
  assert.equal(s.answer(2), undefined);
  s.down = null; await s.run(31000);
  assert.equal(s.calls.filter(c => c.route === 'state').length, 1);
  assert.equal(s.answer(2).code, 200); assert.equal(s.answer(3).code, 200);
  assert.equal(s.calls.filter(c => c.method === 'POST').length, 0, '막은 쓰기를 나중에 보내지 않는다');
  await s.data(4, 'POST', 'request', {}); assert.equal(s.answer(4).code, 200);
});

test('응답을 놓친 조회는 다시 보내고, 응답을 놓친 쓰기는 다시 보내지 않는다', async () => {
  const s = await open();
  s.faults.data = [DROP, DROP]; await s.data(1, 'GET', 'state'); await s.run(3000);
  assert.equal(s.answer(1).code, 200);
  s.faults.data = [DROP]; await s.data(2, 'POST', 'request', {}); await s.run(20000);
  assert.equal(s.answer(2).code, 503); assert.match(s.answer(2).value.error, /이미 처리됐을 수 있으니/); assert.equal(s.lost(), false);
  s.faults.data = [DROP]; await s.data(3, 'POST', 'settings/tabs', { saveId: 'x' }); await s.run(20000);
  assert.equal(s.answer(3).code, 503); assert.equal(s.lost(), false);
  assert.equal(s.calls.filter(c => c.method === 'POST').length, 2);
});

for (const action of ['bootstrap', 'preview', 'switch', 'status', 'list'])
  test(`첫 열기: ${action} 응답이 없어도 다시 열린다`, async () => {
    const faults = { [action]: [HANG, DROP] };
    if (action === 'status') faults.switch = [HANG];
    const s = await open({ faults, start: false });
    await s.run(120000);
    assert.equal(s.lost(), false); assert.equal(s.frames.length, 1); assert.equal(s.server.selected, 'installation');
  });

test('첫 열기: 늦게 커밋된 전환을 상태로 확인하고 세대를 맞춘다', async () => {
  const s = await open({ faults: { switch: [HANG] }, start: false });
  s.late(); await s.run(20000);
  assert.equal(s.count('switch'), 1); assert.equal(s.server.generation, 1); assert.equal(s.lost(), false);
  await s.data(1, 'GET', 'state'); assert.equal(s.answer(1).code, 200);
});

test('첫 열기: 도착하지 않은 전환은 표를 취소하므로 나중에 와도 커밋되지 않는다', async () => {
  const s = await open({ faults: { switch: [HANG] }, start: false });
  const late = s.late; await s.run(20000);
  assert.equal(s.count('switch'), 2); assert.equal(s.server.generation, 1);
  assert.throws(late, { status: 409 });
  await s.run(10000); assert.equal(s.server.generation, 1); assert.equal(s.lost(), false);
});

test('첫 열기: 상태를 물은 뒤 커밋된 전환도 놓치지 않는다', async () => {
  const s = await open({ faults: { switch: [HANG] }, start: false });
  const late = s.late, status = s.server.answers.status;
  s.server.answers.status = b => { s.server.answers.status = status; try { return status(b); } finally { late(); } };
  await s.run(30000);
  assert.equal(s.count('switch'), 1); assert.equal(s.server.generation, 1); assert.equal(s.frames.length, 1); assert.equal(s.lost(), false);
});

test('첫 열기: 느린 서버가 전환을 거절하면 정한 횟수까지 다시 연다', async () => {
  const s = await open({ start: false, faults: { preview: [409], switch: [HANG] } });
  s.server.reject = 2; await s.run(60000);
  assert.equal(s.frames.length, 1); assert.equal(s.lost(), false);
  const never = await open({ start: false, faults: { preview: Array(20).fill(409) } });
  await never.run(120000);
  assert.equal(never.count('preview'), 5); assert.equal(never.lost(), true);
});

test('첫 열기: 다 쓴 seed는 세 번까지만 새로고침한다', async () => {
  const run = async reloads => { const s = await open({ start: false, reloads, faults: { bootstrap: [HANG] } }); s.late(); await s.run(70000); return s; };
  const s = await run(0); assert.equal(s.reloaded, 1); assert.equal(s.lost(), false);
  const last = await run(3); assert.equal(last.reloaded, 0); assert.equal(last.lost(), true);
  assert.equal((await open({ reloads: 2 })).store['helmdesk.reopen'], undefined);
});

test('전환 응답을 놓치면 본문을 잠근 채 확인하고, 시작되지 않았으면 기존 공간의 잠금을 푼다', async () => {
  const s = await open();
  s.server.answers.preview({ input: {} }); s.server.ticket = 't';
  s.faults.switch = [HANG]; s.shell.go('other'); await settle();
  await s.say({ type: 'ack', request: s.port().sent.find(m => m.type === 'lock').request, clean: true });
  await s.run(10000);
  assert.equal(s.port().sent.some(m => m.type === 'unlock'), false); assert.equal(s.frame().hidden, false);
  await s.run(10000);
  assert.equal(s.port().sent.filter(m => m.type === 'unlock').length, 1);
  assert.equal(s.server.selected, 'installation'); assert.equal(s.lost(), false); assert.equal(s.frames.length, 1);
});
for(const query of [{decision:'D901'},{view:'version'},{kind:'decision',q:''}]) test('old response cannot cross a switch '+JSON.stringify(query),async()=>{
  const s=await open(),old=s.port(),p=Promise.withResolvers();
  s.server.ticket='t';
  s.faults.data=[()=>p.promise];
  await s.say({type:'data',id:99,call:{method:'GET',route:'state',query,body:null}});
  s.shell.go('other');await settle();
  await s.say({type:'ack',request:old.sent.find(m=>m.type==='lock').request,clean:true});
  await settle();
  assert.notEqual(s.port(),old);
  p.resolve({code:200,value:{decision:{id:'D901',title:'old'},version:'old',counts:{old:1}}});
  await settle();
  assert.equal(s.answer(99),undefined);
  assert(!old.sent.some(m=>m.id===99));
});

test('이전 공간의 지연 저장 결과는 새 실행에 노출되지 않는다', async () => {
  for(const result of [{state:'committed'},{code:200,value:{tabs:{saveId:'private-A'}}}]){
    const s=await open();
    let finish;
    s.faults.data=[()=>new Promise(resolve=>{finish=resolve;})];
    await s.data(41,'POST','settings/tabs',{saveId:'private-A'});
    s.server.ticket='t';
    s.shell.go('other');await settle();
    await s.say({type:'ack',request:s.port().sent.find(m=>m.type==='lock').request,clean:true});
    assert.equal(s.server.selected,'other');
    assert.equal(s.frames.length,2);
    finish(result);await settle();
    assert.equal(s.dom['#save-result'].textContent,'');
    assert.equal(s.answer(41),undefined);
    assert.doesNotMatch(JSON.stringify(s.port().sent),/private-A/);
    assert.equal(s.calls.filter(c=>c.method==='POST').length,1);
  }
});
test('응답 유실 뒤 같은 실행의 저장 확인 상태만 전달한다',async()=>{
  for(const state of ['committed','pending','unknown','expired']){
    const s=await open();
    if(state!=='expired')s.server.answers.receipt=()=>({state});
    s.faults.data=[DROP];
    await s.data(11,'POST','settings/tabs',{saveId:'x'});
    await s.run(20000);
    assert.equal(s.answer(11).code,503);
    assert.equal(s.answer(11).value.receipt,state==='expired'?'unknown':state);
    assert.equal(s.calls.filter(c=>c.method==='POST').length,1);
  }
});
