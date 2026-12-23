'use strict';
// AP-126: Orca 앱 안 브라우저에서는 window.close가 configurable: false다. 페이지 스크립트가 같은 이름을 전역에
// 선언하면 스크립트 전체가 SyntaxError로 실행되지 않고 화면이 "연결 중…"에서 멈춘다.
// 여기서는 이름 충돌만 본다. DOM이 없어서 선언 뒤에 나는 오류는 무시한다.
// 실행: node --test platform/test/page-globals.test.js
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { allowed } = require('../workspace-session');

// Orca 탭에서 잰 속성 값. window, document, location, top은 모든 브라우저에서 configurable: false다.
const FIXED = ['close', 'window', 'document', 'location', 'top'];

// 스크립트를 순서대로 실행하고, 전역 이름이 이미 있어서 거절된 오류만 돌려준다.
function clashes(scripts) {
  const context = vm.createContext();
  vm.runInContext(`for (const name of ${JSON.stringify(FIXED)})
    Object.defineProperty(globalThis, name, { value() {}, writable: true, enumerable: false, configurable: false });`, context);
  const found = [];
  for (const code of scripts) {
    try { new vm.Script(code); } catch (e) { assert.fail('스크립트 문법 오류: ' + e.message); }
    try { vm.runInContext(code, context, { timeout: 5000 }); }
    catch (e) { if (/has already been declared/.test(e.message)) found.push(e.message); }
  }
  return found;
}

function scripts(file) {
  // workspace-session.js의 page()가 채우는 자리를 같은 모양으로 채운다.
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
    .replace('/*BOOT*/', () => '{}').replace('/*ROUTES*/', () => allowed.toString());
  const list = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(list.length > 0, file + '에서 스크립트를 찾지 못했다');
  return list;
}

test('검사 함수: function, let, const, class로 선언한 전역 이름의 충돌을 찾는다', () => {
  for (const name of FIXED) for (const code of [`function ${name}() {}`, `let ${name};`, `const ${name} = 1;`, `class ${name} {}`])
    assert.deepEqual(clashes([code]), [`Identifier '${name}' has already been declared`], code);
  assert.deepEqual(clashes(['function closeMenu() {}', '(() => { function close() {} })();']), []);
});

for (const file of ['workspace-shell.html', 'index.html'])
  test(file + ': 다시 정의할 수 없는 window 속성과 같은 전역 이름을 선언하지 않는다', () => {
    assert.deepEqual(clashes(scripts(file)), []);
  });

test('workspace-shell.html: 이름을 바꾼 뒤 window.close()를 부르는 호출이 남지 않는다', () => {
  for (const code of scripts('workspace-shell.html')) assert.doesNotMatch(code, /(?<![.\w$])close\s*\(/);
});
