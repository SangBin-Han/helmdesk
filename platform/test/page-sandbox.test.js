'use strict';
// AP-131: 본문(index.html)은 셸이 만든 sandbox iframe에서 돈다. sandbox에 없는 기능은 오류 없이 무시된다.
// 폼 제출, alert·confirm·prompt, 클립보드 API에 기대는 버튼은 눌러도 반응이 없다. 허용 목록은 실제 셸 파일에서 읽는다.
// 실행: node --test platform/test/page-sandbox.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html'), shell = read('workspace-shell.html');

const sandbox = shell.match(/setAttribute\('sandbox',\s*'([^']*)'\)/);
assert.ok(sandbox, '셸의 sandbox 설정을 찾지 못했다');
const tokens = sandbox[1].split(/\s+/);
const clipboard = /setAttribute\('allow',\s*'[^']*clipboard-write/.test(shell);

const RULES = [
  { ok: tokens.includes('allow-forms'), res: [/<form\b/gi, /\b(?:el|createElement)\(\s*["'`]form["'`]/g, /\btype\s*[:=]\s*["'`]?submit\b/gi, /\bmethod\s*[:=]\s*["'`]?dialog\b/gi,
    /\bformaction\b/gi, /\bonsubmit\b/gi, /["'`]submit["'`]\s*,/g, /\.(?:requestSubmit|submit)\(/g] },
  { ok: tokens.includes('allow-modals'), res: [/(?<![\w$.-])(?:(?:window|globalThis|self)\.)?(?:alert|confirm|prompt|print)\(/g] },
  { ok: clipboard, res: [/\bclipboard\.(?:write|read)(?:Text)?\(/g] }
];
// copyText()는 클립보드 API가 막히면 execCommand로 복사하므로 그 안의 호출만 허용한다.
const COPY = /async function copyText\([\s\S]*?\n\}/;
const strip = page => page.replace(COPY, '').replace(/^\s*\/\/.*$/gm, '');
const blocked = page => RULES.filter(r => !r.ok).flatMap(r => r.res.flatMap(re => strip(page).match(re) || []));

test('검사 함수: sandbox가 막는 형태를 하나씩 찾고 비슷한 이름은 받는다', () => {
  const [forms, modals, copy] = RULES;
  const cases = [[forms, ['<form method="get">', "el('form',{})", "document.createElement('form')", '<button type="submit">', "el('button',{type:'submit'})", '<button formaction="/x">',
    'x.onsubmit=f', "x.addEventListener('submit', f)", 'x.requestSubmit()', 'x.submit()', "{method:'dialog'}"]],
  [modals, ["alert('x')", "if (!confirm('x')) return", 'window.prompt("x")', '; print()']],
  [copy, ['navigator.clipboard.writeText(x)', 'navigator.clipboard.write([x])']]];
  for (const [rule, bad] of cases) for (const x of bad) assert.equal(rule.res.some(re => x.match(re)), true, x);
  for (const ok of ['confirmTarget(v)', "class:'g-form'", 'drawAlertLine(s)', 'platform(', "el('button',{type:'button'})", 'onclick=submit;', 'const submit=el(', 'openAlert(x)'])
    assert.equal(RULES.some(r => r.res.some(re => ok.match(re))), false, ok);
});

test('본문은 셸 sandbox가 막는 폼 제출, 대화 상자, 클립보드 API에 기대지 않는다', () => {
  assert.match(html, COPY);
  assert.match(html.match(COPY)[0], /execCommand\('copy'\)/);
  assert.deepEqual(blocked(html), []);
});

test('제출하지 않는 버튼만 쓴다: form이 없으므로 value로 구별하는 버튼도 없다', () => {
  assert.doesNotMatch(html, /\bsubmitter\b/);
});

const part = (a, b) => { const s = html.indexOf(a), e = html.indexOf(b, s); assert.ok(s >= 0 && e > s, a); return html.slice(s, e); };

// 버튼과 입력란만 흉내 내는 작은 DOM
class Node {
  constructor(tag, props = {}) { this.tag = tag; this.tagName = tag.toUpperCase(); this.kids = []; this.value = ''; this.text = ''; Object.assign(this, props); }
  append(...k) { this.kids.push(...k.filter(x => x instanceof Node)); }
  replaceChildren(...k) { this.kids = k; }
  get children() { return this.kids; }
  set textContent(v) { this.text = v; }
  get textContent() { return this.text; }
  setAttribute() {} focus() { Node.focused = this; }
  reportValidity() { return this.type !== 'url' || !this.value || /^https?:\/\/./.test(this.value); }
  querySelectorAll(sel) { const tags = sel.split(','); return this.kids.flatMap(k => [...(tags.includes(k.tag) || tags.includes('.' + k.class) ? [k] : []), ...k.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0]; }
  showModal() { this.open = true; }
  close() { if (this.open) { this.open = false; this.closing = true; } }
  // close 이벤트는 브라우저처럼 나중에 온다.
  settle() { if (this.closing) { this.closing = false; this.onclose?.(); } }
}
const el = (tag, props, ...kids) => {
  const n = new Node(tag, props || {});
  for (const k of kids) { if (k instanceof Node) n.append(k); else if (k != null) n.text += k; }
  return n;
};

function draft() {
  const dialog = el('dialog', {}, el('h2'), el('p'), el('div', { class: 'small' }), el('div', { class: 'acts' }, el('button', { class: 'btn' }), el('button', { class: 'go' })));
  const cardViews = new Map(), v = { project: 'demo', id: 'DM-1', title: '예시', identity: 'a' };
  cardViews.set('demo/DM-1', v);
  const open = Function('document', 'cardViews', 'cardKey', 'tipHide', part('function confirmTarget', 'function unreadCards') + 'return confirmTarget')(
    { getElementById: () => dialog }, cardViews, (p, id) => p + '/' + id, () => {});
  return { dialog, cardViews, v, open, cancel: dialog.querySelector('.btn'), go: dialog.querySelector('.go') };
}

test('추가 요청 확인 창: 취소는 닫기만 하고, 작성하기는 두 번 눌러도 한 번만 연다', () => {
  const { dialog, v, open, cancel, go } = draft();
  let n = 0;
  open(v, () => n++, true);
  cancel.onclick();
  assert.deepEqual([dialog.open, n], [false, 0]);
  dialog.settle();
  open(v, () => n++, true);
  const click = go.onclick;
  click(); click();
  assert.deepEqual([dialog.open, n], [false, 1]);
  dialog.settle();
  assert.equal(go.onclick, null);
});

test('추가 요청 확인 창: 닫기 이벤트가 오기 전에 다시 열어도 새 대상의 버튼이 동작한다', () => {
  const { dialog, v, open, cancel, go } = draft();
  const seen = [];
  open(v, () => seen.push('first'));
  cancel.onclick();
  open(v, () => seen.push('second'));
  dialog.settle();
  go.onclick();
  assert.deepEqual(seen, ['second']);
});

test('추가 요청 확인 창: 그사이 결과가 바뀌었으면 초안을 열지 않는다', () => {
  const { dialog, v, cardViews, open, go } = draft();
  let n = 0;
  open(v, () => n++);
  cardViews.set('demo/DM-1', { ...v, identity: 'b' });
  go.onclick();
  assert.deepEqual([dialog.open, n], [false, 0]);
});

function ops(status = 200) {
  const opsEditor = new Node('dialog'), opsNotice = new Node('div'), sent = [];
  let done;
  const fetch = (url, opts) => { sent.push(JSON.parse(opts.body)); return new Promise(r => { done = () => r({ ok: status === 200, status }); }); };
  const open = Function('el', 'opsEditor', 'opsNotice', 'fetch', 'loadOps', part('function editOps', 'let opsRead') + 'return editOps')(el, opsEditor, opsNotice, fetch, () => {});
  open({ available: ['demo'], revision: 'r1' });
  const form = opsEditor.kids[0], [label, url] = form.querySelectorAll('input');
  const key = (target, extra) => { const e = { key: 'Enter', isComposing: false, target, prevented: false, preventDefault() { this.prevented = true; }, ...extra }; form.onkeydown(e); return e; };
  return { opsEditor, opsNotice, sent, form, label, url, key, save: form.querySelector('.go'), finish: async () => { done(); await new Promise(setImmediate); } };
}

test('운영 정보: 저장은 한 번만 보내고 끝나면 창을 닫는다', async () => {
  const x = ops();
  x.label.value = '문서'; x.url.value = 'https://example.com/docs';
  x.save.onclick(); x.save.onclick();
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.sent[0].links, [{ label: '문서', url: 'https://example.com/docs' }]);
  assert.ok(x.form.querySelectorAll('input,select,button').every(f => f.disabled));
  await x.finish();
  assert.equal(x.opsEditor.open, false);
  assert.match(x.opsNotice.textContent, /저장했습니다/);
});

test('운영 정보: 입력란의 Enter는 저장하고, 한글 조합 중이거나 버튼과 선택 상자의 Enter는 저장하지 않는다', () => {
  const x = ops();
  assert.equal(x.key(x.label, { isComposing: true }).prevented, false);
  assert.equal(x.key(x.save).prevented, false);
  assert.equal(x.key(x.form.querySelector('select')).prevented, false);
  x.key(x.label, { key: 'a' });
  assert.equal(x.sent.length, 0);
  assert.equal(x.key(x.label).prevented, true);
  assert.equal(x.sent.length, 1);
});

test('운영 정보: 주소 형식이 틀리면 보내지 않고, 거절되면 창을 열어 둔 채 다시 저장할 수 있다', async () => {
  const x = ops(400);
  x.url.value = '주소 아님';
  x.save.onclick();
  assert.equal(x.sent.length, 0);
  x.url.value = 'https://example.com/docs';
  x.save.onclick();
  await x.finish();
  assert.equal(x.opsEditor.open, true);
  assert.equal(x.save.disabled, false);
  assert.equal(Node.focused, x.save);
});

test('확인 표시를 저장하지 못하면 이유를 알리고, 이미 바뀐 결과에는 알리지 않는다', () => {
  const v = { project: 'demo', id: 'DM-1', identity: 'a', marker: 'm', unread: true }, cardViews = new Map([['demo/DM-1', v]]);
  const ack = Function('cardViews', 'cardKey', 'browserStore', part('function acknowledgeResult', 'function confirmTarget') + 'return acknowledgeResult')(
    cardViews, (p, id) => p + '/' + id, { setItem() { throw Error(); } });
  const said = [];
  assert.equal(ack(v, t => said.push(t)), false);
  assert.equal(ack(v), false);
  assert.equal(said.length, 1);
  assert.equal(ack({ ...v, identity: 'old' }, t => said.push(t)), false);
  assert.equal(said.length, 1);
});
