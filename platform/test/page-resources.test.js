'use strict';
// AP-129: 본문(index.html)은 셸이 만든 srcdoc iframe에서 돌고 셸의 CSP를 물려받는다. 그 CSP가 막는 주소의
// 그림, 글꼴, 스타일을 본문이 쓰면 깨진 그림으로 보인다. 허용 출처는 실제 CSP 문자열에서 읽는다.
// 실행: node --test platform/test/page-resources.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html');

const shell = read('workspace-session.js').match(/'Content-Security-Policy':"([^"]+)"/);
const frame = read('workspace-shell.html').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
assert.ok(shell && frame, '셸 CSP와 본문 iframe의 meta CSP를 찾지 못했다');
const parse = text => Object.fromEntries(text.replaceAll("\\'", "'").split(';').map(x => x.trim().split(/\s+/)).filter(x => x[0]).map(([k, ...v]) => [k, v]));
const policies = [parse(shell[1]), parse(frame[1])];

// 본문의 출처는 불투명(opaque)이라 'self'가 맞는 주소가 없다. 스킴 출처(data:)와 *만 허용으로 본다.
function allows(kind, url) {
  const scheme = (url.match(/^([a-z][a-z0-9+.-]*:)/i) || ['', 'http:'])[1].toLowerCase();
  return policies.every(p => {
    const list = p[kind] || p['default-src'];
    return !list || list.includes(scheme) || (list.includes('*') && /^https?:$/.test(scheme));
  });
}

const KIND = { img: 'img-src', image: 'img-src', input: 'img-src', script: 'script-src', link: 'style-src', video: 'media-src', audio: 'media-src', source: 'media-src', track: 'media-src',
  iframe: 'frame-src', embed: 'object-src', object: 'object-src', use: 'img-src' };
const EXT = [[/\.(svg|webp|png|jpe?g|gif|ico|avif)$/i, 'img-src'], [/\.(woff2?|ttf|otf)$/i, 'font-src'], [/\.css$/i, 'style-src'], [/\.m?js$/i, 'script-src'], [/\.(mp[34]|webm|ogg|wav)$/i, 'media-src']];
const byExt = url => (EXT.find(([re]) => re.test(url.replace(/[?#].*$/, ''))) || [])[1];
// 문서 안에서 불러오는 주소를 [CSP 지시어, 주소]로 모은다. #으로 시작하는 문서 안 참조는 뺀다.
function resources(page) {
  const out = [], add = (kind, url) => { if (url && !url.startsWith('#')) out.push([kind, url]); };
  // 태그: <img src>, <link href>, <video poster> 등
  for (const [, tag, attrs] of page.matchAll(/<(img|image|input|script|link|video|audio|source|track|iframe|embed|object|use)\b([^>]*)>/gi))
    for (const [, name, , url] of attrs.matchAll(/\b(src|href|data|poster|srcset)\s*=\s*(["'])(.*?)\2/gi)) add(name === 'poster' || name === 'srcset' ? 'img-src' : KIND[tag.toLowerCase()], url);
  // CSS와 인라인 스타일: url(...), @import
  for (const [, , url] of page.matchAll(/(?<!\bnew )\burl\(\s*(["']?)([^"')]+)\1\s*\)/gi)) add(byExt(url) || 'img-src', url);
  for (const [, , url] of page.matchAll(/@import\s+(["'])(.+?)\1/gi)) add('style-src', url);
  // 스크립트: el('img', { src: '...' })와 파일 주소로 끝나는 문자열
  for (const [, , tag, , url] of page.matchAll(/\b(?:el|sv|node)\(\s*(["'])(img|image|script|link|video|audio|source|iframe|embed|object|use)\1[^)]*?\b(?:src|href|data)\s*:\s*(["'`])(.*?)\3/g)) add(KIND[tag], url);
  for (const [, , url] of page.matchAll(/(["'`])((?:https?:\/)?\/[^"'`\s<>]*?\.[a-z0-9]{2,5}(?:[?#][^"'`\s<>]*)?)\1/gi)) if (byExt(url)) add(byExt(url), url);
  for (const [, , url] of page.matchAll(/(["'`])(\/assets\/[^"'`]*)\1/g)) add('img-src', url);
  return out;
}
const blocked = page => [...new Set(resources(page).filter(([kind, url]) => !allows(kind, url)).map(x => x.join(' ')))];

test('검사 함수: 셸 CSP가 막는 주소를 형태마다 찾고 data:와 문서 안 참조는 받는다', () => {
  for (const bad of ['<img src="/assets/a.svg">', "<link rel='stylesheet' href='/a.css'>", '<script src="/a.js"></script>', '<video poster="/a.png"></video>',
    '.a { background: url(/assets/a.webp) }', '@font-face { src: url("/a.woff2") }', '@import "/a.css";',
    "el('img', { alt: '', src: '/a' })", "{ icon: '/assets/inbox-a.svg' }", 'const u = `/assets/${name}`;', "x.src = 'https://example.com/a.png?v=1';"])
    assert.equal(blocked(bad).length, 1, bad);
  for (const ok of ['<img src="data:image/png;base64,AA">', '.a { background: url(data:image/gif;base64,AA) }', "sv('rect', { fill: 'url(#g)' })", "fetch('/api/state')", 'new URL(m[2]).href', "'platform/server.js'"])
    assert.deepEqual(blocked(ok), [], ok);
});

test('본문은 셸 CSP가 막는 주소에서 그림, 글꼴, 스타일을 불러오지 않는다', () => {
  assert.deepEqual(blocked(html), []);
});

test('인박스 출처 아이콘 네 개를 모두 그리고, 그림 주소는 셸 CSP가 허용한다', () => {
  class Node {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; }
    append(...k) { this.kids.push(...k); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener() {}
    all() { return [this, ...this.kids.filter(k => k instanceof Node).flatMap(k => k.all())]; }
  }
  const part = (a, b) => { const s = html.indexOf(a), e = html.indexOf(b, s); assert.ok(s >= 0 && e > s, a); return html.slice(s, e); };
  const icons = Function('document', part('function el(', '// ---------- 공용 툴팁') + part('function sv(', 'const cut =') +
    part('const SRC_META =', 'const srcWhen =') + 'const srcWhen=()=>"";' + part('function collectIcons(', 'function drawCollectHelp') + 'return collectIcons')(
    { createElement: t => new Node(t), createElementNS: (ns, t) => new Node(t) });
  const drawn = icons(['slack', 'gmail', 'notion', 'alerts'].map(id => ({ id, status: 'on' })));
  assert.equal(drawn.length, 4);
  const shapes = drawn.map(ic => {
    const parts = ic.all();
    for (const n of parts.filter(n => n.tag === 'img')) assert.ok(allows('img-src', n.attrs.src), n.attrs.src);
    const pic = parts.find(n => n.tag === 'svg' || n.tag === 'img');
    assert.ok(pic && (pic.tag === 'img' || pic.kids.length > 1));
    return JSON.stringify(pic);
  });
  assert.equal(new Set(shapes).size, 4);
});
