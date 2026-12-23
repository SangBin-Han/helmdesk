'use strict';
// AP-127: 결정 카드는 본문을 마크다운으로 그린다. 표, 제목, 굵은 글씨, 코드, 링크와 접힌 카드의 요약을 본다.
// 실행: node --test platform/test/decision-markdown.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const html = require('node:fs').readFileSync(require.resolve('../index.html'), 'utf8').replace(/\r\n/g, '\n');
function part(a, b) {
  const start = html.indexOf(a), end = html.indexOf(b, start);
  assert.ok(start >= 0 && end > start, a);
  return html.slice(start, end);
}

// 텍스트와 요소만 아는 가짜 DOM. innerHTML이 없으므로 HTML로 넣는 코드는 여기서 드러난다.
class Node {
  constructor(tag) { this.tag = tag; this.kids = []; this.attrs = {}; this.className = ''; this.hidden = false; this.value = ''; }
  append(...kids) { for (const k of kids) if (k instanceof Node && k.tag === '#frag') this.kids.push(...k.kids); else this.kids.push(k instanceof Node ? k : String(k)); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener() {}
  querySelectorAll() { return []; }
  get classList() { return { add: c => { this.className += ' ' + c; } }; }
  get textContent() { return this.kids.map(k => typeof k === 'string' ? k : k.textContent).join(''); }
  set textContent(v) { this.kids = [String(v)]; }
  all(f) { return this.kids.filter(k => k instanceof Node).flatMap(k => [...(f(k) ? [k] : []), ...k.all(f)]); }
  tags(t) { return this.all(k => k.tag === t); }
}
// 구조를 한 줄로 적는다. 글자의 <와 >는 바꿔 적어 요소와 구분한다.
const show = n => typeof n === 'string' ? n.replace(/</g, '&lt;').replace(/>/g, '&gt;') : `<${n.tag}>${n.kids.map(show).join('')}</${n.tag}>`;
const inner = n => n.kids.map(show).join('');
const document = { createElement: t => new Node(t), createDocumentFragment: () => new Node('#frag') };
const { md, mdInline, block, decisionCard } = Function('document', 'matchMedia',
  'const drafts={},notices={},flashDec=null,lastState=null,alertTask=()=>null;' +
  part('function el(', '// ---------- 공용 툴팁') + part('function inline(', 'let flashDec') +
  part('const decWriting =', '// 접어 두는 상자') + part('function decisionCard', 'const notices =') +
  'return {md,mdInline,block,decisionCard}')(document, () => ({ matches: false }));
const card = sections => decisionCard({ id: 'D1', project: 'demo', status: 'open', sections: { 질문: '진행할까요?', ...sections } }, '작업');
const brief = sections => card(sections).all(n => n.className === 'brief')[0].kids.map(k => k.textContent);

test('제목, 표, 굵은 글씨, 코드, 코드 블록, 구분선을 그린다', () => {
  assert.equal(inner(md('### 지금 상태\n본문 **굵게** `code`')), '<div>지금 상태</div><p>본문 <strong>굵게</strong> <code>code</code></p>');
  assert.equal(md('##### 작은 제목').kids[0].className, 'mdh mdh5');
  const t = md('| 이름 | 값 |\n|---|---:|\n| `가` | **1** |\n| 나 | 2 |\n뒤 문장');
  assert.equal(t.kids[0].className, 'scroll');
  assert.equal(inner(t), '<div><table><thead><tr><th>이름</th><th>값</th></tr></thead><tbody><tr><td><code>가</code></td><td><strong>1</strong></td></tr>' +
    '<tr><td>나</td><td>2</td></tr></tbody></table></div><p>뒤 문장</p>');
  assert.equal(inner(md('```\n| 표가 | 아니다 |\n```\n---')), '<pre>| 표가 | 아니다 |</pre><hr></hr>');
  assert.equal(inner(mdInline('**앞 `code` 뒤**')), '<strong>앞 <code>code</code> 뒤</strong>');
});

test('http와 https 링크만 만들고 새 창에서 안전하게 연다', () => {
  for (const url of ['https://example.com/a?b=1#c', 'http://example.com', 'HTTPS://example.com/x', 'https://example.com/a_(b)']) {
    const out = mdInline(`앞 [문서](${url}) 뒤`), a = out.tags('a')[0], href = new URL(url).href;
    assert.equal(a.attrs.href, href);
    assert.equal(out.textContent, `앞 문서 (${href}) 뒤`);
    assert.equal(a.attrs.rel, 'noopener noreferrer');
    assert.equal(a.attrs.target, '_blank');
    assert.equal(a.attrs['data-tip'], href);
    assert.equal(a.textContent, '문서');
  }
  assert.equal(inner(mdInline('**[굵은 `링크`](https://example.com)**')), '<strong><span><a>굵은 <code>링크</code></a><bdi> (https://example.com/)</bdi></span></strong>');
  assert.equal(inner(mdInline('`[코드](https://example.com)`')), '<code>[코드](https://example.com)</code>');
});

// AP-130: 표시 글은 실제 주소와 다를 수 있으므로 실제로 여는 주소를 뒤에 적는다.
test('링크 뒤에 실제로 여는 주소를 보이고, 표시 글이 그 주소와 같을 때만 생략한다', () => {
  for (const [text, want] of [
    ['[https://example.com/a](https://example.org/b)', 'https://example.com/a (https://example.org/b)'],
    ['[사과](https://\u0430pple.com/)', '사과 (https://xn--pple-43d.com/)'],
    ['[https://\u0430pple.com/](https://\u0430pple.com/)', 'https://\u0430pple.com/ (https://xn--pple-43d.com/)'],
    ['[그림](https://example.com/\u202Egpj.exe)', '그림 (https://example.com/%E2%80%AEgpj.exe)'],
    ['[https://example.com](https://example.com)', 'https://example.com (https://example.com/)'],
    ['[https://example.com/a](https://example.com/a)', 'https://example.com/a']])
    for (const links of [true, false]) assert.equal(mdInline(text, links).textContent, want, text);
  const url = mdInline('[\u202E뒤집은 글](https://example.com/)').tags('bdi')[0];
  assert.equal(url.attrs.dir, 'ltr');
});

test('다른 주소는 링크로 만들지 않고 적힌 글자 그대로 둔다', () => {
  for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///c:/x', 'mailto:a@example.com',
    '//example.com', '/api/state', 'runs/x/report.md', '#top', 'https:example.com', 'https://', 'https://%', ' https://example.com', 'https://example.com" onclick="x']) {
    const text = `앞 [글](${url}) 뒤`, out = mdInline(text);
    assert.equal(out.tags('a').length, 0, url);
    assert.equal(out.textContent, text);
  }
});

test('HTML처럼 보이는 글은 글자로 보인다', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const c = card({ 배경: `### ${evil}\n${evil}\n- **${evil}**\n\n| ${evil} |\n|---|\n| ${evil} |\n\n[${evil}](https://example.com)`, 추천: evil, 선택지: `1. ${evil}` });
  assert.equal(c.tags('img').length, 0);
  assert.equal(c.tags('details')[0].textContent.split(evil).length - 1, 6);
});

test('카드의 배경, 추천, 질문과 답변, 선택지, 질문이 모두 마크다운을 그린다', () => {
  const link = '[문서](https://example.com/d)';
  const c = card({ 질문: `**이것**을 할까요? ${link}`, 배경: `### 제목\n| 가 |\n|---|\n| 나 |`, 추천: `1번. ${link}`, 대화: '- 사용자: **왜?**', 답: '`1`',
    선택지: `1. **한다** ${link}\n2. 안 한다`, '답하지 않으면': `**기다린다** ${link}` });
  assert.equal(c.tags('table').length, 1);
  assert.equal(c.all(n => /^mdh /.test(n.className))[0].textContent, '제목');
  assert.equal(c.all(n => /\btalk\b/.test(n.className)).map(inner).join(), '<ul><li>사용자: <strong>왜?</strong></li></ul><p><code>1</code></p>');
  assert.equal(inner(c.all(n => n.className === 'idle')[0]), '답하지 않으면: <strong>기다린다</strong> <span><a>문서</a><bdi> (https://example.com/d)</bdi></span>');
  // 버튼(질문, 선택지) 안에는 링크를 넣지 않고 주소를 글자로 보인다.
  for (const b of c.tags('button')) assert.equal(b.tags('a').length, 0);
  assert.equal(c.all(n => n.className === 'opt')[0].textContent, '1한다 문서 (https://example.com/d)PM 추천');
  assert.equal(c.all(n => n.className === 'q')[0].textContent, '이것을 할까요? 문서 (https://example.com/d)');
});

test('접힌 카드의 요약은 제목, 표, 코드 블록을 빼고 읽을 수 있는 줄을 보인다', () => {
  assert.deepEqual(brief({ 추천: '**1번.** `가`를 고른다.\n둘째 줄',
    배경: '### 지금 상태\n\n| 이름 | 값 |\n|---|---|\n| 가 | 1 |\n\n```\n코드 줄\n```\n---\n**첫째** [문서](https://example.com) 줄\n- 둘째 `code` 줄\n셋째 줄' }),
  ['추천 · 1번. 가를 고른다.', '첫째 문서 줄', '- 둘째 code 줄']);
  assert.deepEqual(brief({ 배경: '### 제목만' }), ['추천 · 미확인']);
  assert.deepEqual(brief({}), ['추천 · 미확인']);
});

test('목록만 있는 이전 결정은 구조와 요약이 그대로다', () => {
  const old = '첫 문장이다.\n\n- 하나 `code`\n  - 안쪽 하나\n- 둘\n\n1. 처음\n2. 다음\n   이어지는 줄\n3) 괄호 번호\nhttps://example.com/raw';
  assert.equal(inner(md(old)), inner(block(old)));
  assert.deepEqual(brief({ 추천: '1번. 이유다.', 배경: '- 하나다\n- 경로 a/b\n- 둘이다\n- 셋이다' }), ['추천 · 1번. 이유다.', '- 하나다', '- 둘이다']);
});
