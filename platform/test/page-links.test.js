'use strict';
// AP-130: 본문의 외부 링크는 셸이 주소를 검사하고 새 탭으로 연다. 셸 스크립트 전체를 가짜 DOM에서 실행한다.
// 실행: node --test platform/test/page-links.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html'), shellHtml = read('workspace-shell.html');
const part = (a, b) => { const s = html.indexOf(a), e = html.indexOf(b, s); assert.ok(s >= 0 && e > s, a); return html.slice(s, e); };
const tick = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

class Node {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.textContent = ''; }
  append(...k) { this.kids.push(...k); } prepend() {} remove() {} replaceChildren() { this.kids = []; } focus() {}
  setAttribute(k, v) { this.attrs[k] = String(v); }
  querySelector() { return null; } querySelectorAll() { return []; }
  showModal() { this.open = true; } close() { this.open = false; }
}
// 셸을 실제 순서(bootstrap, preview, switch, list)로 시작한다. s.port는 지금 본문의 포트, s.send는 본문이 보내는 메시지다.
async function startShell(port = '4517') {
  const s = { opened: [], timers: [], active: true, now: 5000, generation: 0, ports: [], frames: [], rows: ['installation', 'other'], selected: null };
  const cache = {}, document = {
    documentElement: { dataset: {} }, body: new Node('body'), createElement: t => new Node(t),
    querySelector: q => cache[q] ??= Object.assign(new Node(q), { open: false }) };
  document.body.append = f => s.frames.push(f);
  class MessageChannel { constructor() { this.port1 = { sent: [], postMessage(m) { this.sent.push(m); }, close() {} }; this.port2 = {}; s.ports.push(this.port1); } }
  const list = () => ({ version: 1, selected: s.selected, rows: s.rows.map(id => ({ id, name: id, available: true })) });
  const answers = {
    bootstrap: () => ({ doc: 'd', secret: 'x', generation: 0, run: 'r0', recovery: 'y', menu: list() }),
    preview: b => ({ ticket: 't', row: { id: 'installation' }, target: b.input.id }),
    switch: b => { if (s.reject) return { state: 'rejected' }; s.selected = b.target; return { state: 'committed', generation: ++s.generation, run: 'r' + s.generation }; },
    list, status: () => ({ state: 'rejected' }) };
  const fetch = async (url, o) => { if (s.down) throw Error('down'); return { ok: true, status: 200, json: async () => answers[url.split('/').pop()](JSON.parse(o.body)) }; };
  const code = shellHtml.match(/<script>\n([\s\S]*)<\/script>\n<\/html>/)[1].replace('/*ROUTES*/', 'function allowed(){return true}')
    .replace('/*BOOT*/', JSON.stringify({ seed: 's', namespace: 'n', source: Buffer.from('<head></head>').toString('base64') }));
  const window = { open: (...a) => { s.opened.push(a); return null; } };
  s.shell = Function('document', 'window', 'navigator', 'location', 'performance', 'fetch', 'MessageChannel', 'localStorage', 'setInterval', 'setTimeout', 'clearTimeout',
    'addEventListener', 'requestAnimationFrame', 'matchMedia', code + '\nreturn {linkAddress, offline, go: t => perform(() => switchTo("t", t, 1, false))}')(
    document, window, { get userActivation() { return { isActive: s.active }; } }, new URL(`http://127.0.0.1:${port}/`), { now: () => s.now }, fetch, MessageChannel, {},
    () => 0, (f, ms) => { if (ms === 50) s.timers.push(f); return 0; }, () => {}, () => {}, () => 0, () => ({ matches: false, addEventListener() {} }));
  await tick();
  assert.equal(s.frames.length, 1, '본문이 뜨지 않았다');
  s.send = (url, extra = {}, p = s.ports.at(-1)) => p.onmessage({ data: { type: 'open', url, generation: s.generation, run: 'r' + s.generation, ...extra } });
  // 셸이 누름을 기다리는 50ms 타이머를 한 번 실행한다.
  s.wait = async () => { for (const f of s.timers.splice(0)) f(); await tick(); };
  s.notice = () => cache['#notice']?.textContent;
  return s;
}
const OK = 'https://example.com/a?b=1#c';

test('http와 https 주소는 새 탭 하나로 연다: 여는 쪽을 알리지 않고 정리한 주소를 쓴다', async () => {
  for (const [url, want] of [[OK, OK], ['http://example.com', 'http://example.com/'], ['HTTPS://Example.com/x', 'https://example.com/x'],
    ['http://localhost:3000/', 'http://localhost:3000/'], ['http://127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'], ['https://localhost/', 'https://localhost/'],
    ['https://notlocalhost:4517/', 'https://notlocalhost:4517/'], ['https://example.com:4517/', 'https://example.com:4517/'], ['https://example.com/문서', 'https://example.com/%EB%AC%B8%EC%84%9C']]) {
    const s = await startShell();
    s.send(url);
    assert.deepEqual(s.opened, [[want, '_blank', 'noopener,noreferrer']], url);
  }
});

test('다른 스킴과 모양이 틀린 주소는 열지 않고 알린다', async () => {
  const s = await startShell();
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///C:/x', 'blob:https://example.com/x', 'mailto:a@example.com', 'about:blank', '/api/state', 'a.md', '#top', '',
    '//example.com', 'https:example.com', 'https:/example.com', 'https:///example.com', 'https:\\\\example.com', 'https://example.com\\x', 'ht\ntps://example.com', 'https://exam\tple.com',
    'https://example.com/\n', ' https://example.com', 'https://example.com/a b', 'https://example.com/\0', 'https://example.com/\u202Egpj', 'https://example.com/\u200F', 'https://example.com/\u2066', 'https://example.com/\u061C',
    'https://user@example.com', 'https://user:pw@example.com', 'https://github.com@example.com/', 'https://', 'https://%',
    'https://example.com/' + 'a'.repeat(2029), 'https://example.com/' + '가'.repeat(400), undefined, null, 7, {}, [OK], { toString: () => OK }]) {
    s.now += 5000;
    s.shell.linkAddress && assert.equal(s.shell.linkAddress(url), null, String(url));
    s.send(url);
    assert.deepEqual(s.opened, [], String(url));
    assert.equal(s.notice(), '열 수 없는 주소입니다.');
  }
  s.send('https://example.com/' + 'a'.repeat(2028));
  assert.equal(s.opened.length, 1);
});

test('상황판 자신의 주소는 이 PC를 가리키는 모든 표기에서 열지 않는다', async () => {
  const s = await startShell();
  for (const host of ['localhost', 'LOCALHOST', 'localhost.', 'a.localhost', 'a.b.localhost.', '127.0.0.1', '127.0.0.1.', '127.1', '127.9.8.7', '2130706433', '0x7f000001', '0177.0.0.1',
    '0.0.0.0', '0', '[::1]', '[0:0:0:0:0:0:0:1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:127.9.8.7]'])
    for (const scheme of ['http', 'https']) {
      s.now += 5000;
      s.send(`${scheme}://${host}:4517/#home`);
      assert.deepEqual(s.opened, [], host);
    }
  const plain = await startShell('');
  plain.send('http://localhost/');
  assert.deepEqual(plain.opened, []);
});

test('누른 직후가 아니거나 1초 안에 다시 요청하면 열지 않고, 공간을 바꿔도 1초를 이어서 센다', async () => {
  const s = await startShell();
  s.active = false; s.send(OK);
  for (let i = 0; i < 10; i++) await s.wait();
  assert.deepEqual(s.opened, []);
  assert.equal(s.notice(), '링크를 다시 눌러 주세요.');
  s.active = true; s.send(OK); s.send(OK); s.now += 999; s.send(OK);
  assert.equal(s.opened.length, 1);
  s.shell.go('other'); await tick();
  s.ports[0].onmessage({ data: { type: 'ack', request: s.ports[0].sent.find(m => m.type === 'lock').request, clean: true, generation: 1, run: 'r1' } });
  await tick();
  assert.equal(s.ports.length, 2);
  s.send(OK);
  assert.equal(s.opened.length, 1);
  s.now += 1; s.send(OK);
  assert.equal(s.opened.length, 2);
});

test('누름이 0.3초 안에 늦게 도착하면 한 번만 열고, 그사이 공간을 바꾸거나 연결이 끊기면 열지 않는다', async () => {
  const late = async change => {
    const s = await startShell();
    s.active = false; s.send(OK); s.send(OK);
    await s.wait(); await s.wait();
    assert.deepEqual(s.opened, []);
    await change?.(s);
    s.active = true;
    for (let i = 0; i < 10; i++) await s.wait();
    return s.opened.length;
  };
  assert.equal(await late(), 1);
  assert.equal(await late(async s => { s.shell.go('other'); await tick(); }), 0);
  assert.equal(await late(s => s.shell.offline()), 0);
  assert.equal(await late(async s => { for (let i = 0; i < 10; i++) await s.wait(); }), 0);
});

test('이전 본문, 다른 실행, 끊긴 연결의 요청은 열지 않는다', async () => {
  const s = await startShell();
  s.send(OK, { generation: 0 }); s.send(OK, { run: 'other' }); s.send(OK, { run: undefined });
  s.shell.go('other'); await tick();
  s.ports[0].onmessage({ data: { type: 'ack', request: s.ports[0].sent.find(m => m.type === 'lock').request, clean: true, generation: 1, run: 'r1' } });
  await tick();
  s.send(OK, {}, s.ports[0]);
  s.send(OK, { generation: 1, run: 'r1' }, s.ports[0]);
  s.shell.offline(); s.send(OK);
  assert.deepEqual(s.opened, []);
});

test('공간을 바꾸는 동안 온 요청은 잠금을 푼 뒤에도 열지 않는다', async () => {
  const s = await startShell();
  s.reject = true;
  s.shell.go('other'); await tick();
  const lock = s.ports[0].sent.find(m => m.type === 'lock');
  s.send(OK);
  s.ports[0].onmessage({ data: { type: 'ack', request: lock.request, clean: true, generation: 1, run: 'r1' } });
  await tick();
  assert.ok(s.ports[0].sent.some(m => m.type === 'unlock'));
  assert.deepEqual(s.opened, []);
  s.send(OK);
  assert.equal(s.opened.length, 1);
});

test('본문 iframe의 sandbox와 두 CSP는 그대로다', async () => {
  const s = await startShell();
  assert.equal(s.frames[0].attrs.sandbox, 'allow-scripts');
  assert.equal(shellHtml.match(/sandbox/g).length, 1);
  assert.ok(s.frames[0].srcdoc.includes(`<meta http-equiv="Content-Security-Policy" content="connect-src 'none'; frame-src 'none'">`));
  assert.ok(read('workspace-session.js').includes(`'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; frame-src 'self' about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src http://"+host+"/api/workspaces/"}`));
});

test('본문은 외부 주소만 셸로 보내고 # 링크와 메뉴는 화면 안에서 이동한다', () => {
  const run = (href, { locked = false, menu = false, prevented = false } = {}) => {
    const out = { sent: [], shown: [], stopped: false };
    const managed = { locked, emit: m => { if (!managed.locked) out.sent.push(m); } };
    const a = { hash: href.includes('#') ? href.slice(href.indexOf('#')) : '', getAttribute: () => href };
    let click;
    Function('addEventListener', 'managed', 'show', part("  addEventListener('click',e=>{\n    const href=", "  addEventListener('beforeunload'"))((t, f) => { click = f; }, managed, x => out.shown.push(x));
    click({ defaultPrevented: prevented, preventDefault: () => { out.stopped = true; }, target: { closest: q => q === 'a' ? a : menu ? a : null } });
    return out;
  };
  for (const url of [OK, 'HTTP://example.com']) assert.deepEqual(run(url), { sent: [{ type: 'open', url }], shown: [], stopped: true });
  assert.deepEqual(run('#report'), { sent: [], shown: ['report'], stopped: true });
  assert.deepEqual(run('#home', { menu: true }), { sent: [], shown: ['home'], stopped: true });
  assert.deepEqual(run('#report', { locked: true }), { sent: [], shown: [], stopped: true });
  assert.deepEqual(run(OK, { locked: true }), { sent: [], shown: [], stopped: true });
  assert.deepEqual(run(OK, { prevented: true }), { sent: [], shown: [], stopped: false });
  for (const url of ['javascript:x', 'mailto:a@example.com', '/api/state', 'a.md']) assert.deepEqual(run(url), { sent: [], shown: [], stopped: true });
});
