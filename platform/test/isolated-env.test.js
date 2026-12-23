'use strict';
// AP-113: 시험이 HOME만 바꾸고 USERPROFILE은 두면 Windows에서 실제 홈 폴더를 읽는다(AP-110).
// AP-114: 검사는 helpers/env-scan.js가 토큰 단위로 한다. 객체 리터럴과 대입 대상을 하나씩 따로 본다.
// 실행: node --test platform/test/isolated-env.test.js
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { isolatedEnv, HOME_KEYS } = require('./helpers/isolated-env');
const { homeWithoutProfile } = require('./helpers/env-scan');

function testFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(full);
    return entry.name.endsWith('.js') || entry.name.endsWith('.cjs') ? [full] : [];
  });
}

test('isolatedEnv: 홈 폴더 값 네 개를 모두 임시 폴더로 두고 나머지 값은 그대로 둔다', () => {
  const env = isolatedEnv('/tmp/x', { PATH: 'p', HOME: '/real', UserProfile: 'C:\\Users\\real', localappdata: 'L' });
  assert.deepEqual(HOME_KEYS, ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']);
  assert.deepEqual(env, { PATH: 'p', HOME: '/tmp/x', USERPROFILE: '/tmp/x', APPDATA: '/tmp/x', LOCALAPPDATA: '/tmp/x' });
  assert.throws(() => isolatedEnv(''), TypeError);
});

test('검사 함수: HOME만 넣은 객체와 대입을 찾고, USERPROFILE을 함께 넣은 경우는 통과시킨다', () => {
  assert.deepEqual(homeWithoutProfile('spawn(a, { env: { PATH: dir, HOME: dir } });'), [1]);
  assert.deepEqual(homeWithoutProfile("x({\n  env: {\n    'HOME': dir,\n    PORT: '1' } })"), [3]);
  assert.deepEqual(homeWithoutProfile('const env = { HOME: dir, inner: { a: 1 }, USERPROFILE: dir };'), []);
  // 다른 객체에 있는 USERPROFILE은 인정하지 않는다.
  assert.deepEqual(homeWithoutProfile('a({ HOME: dir });\nb({ USERPROFILE: dir });'), [1]);
  assert.deepEqual(homeWithoutProfile('env.HOME = dir;'), [1]);
  assert.deepEqual(homeWithoutProfile("env['HOME'] = dir; env.USERPROFILE = dir;"), []);
  // 환경 변수가 아닌 이름(HOME 상수, ACL 문자열, 비교)은 보지 않는다.
  assert.deepEqual(homeWithoutProfile('const HOME = `O:SYD:`; acl.allowed(HOME, 1); if (env.HOME === x) {}'), []);
  assert.deepEqual(homeWithoutProfile('const o = { USER_HOME: 1, homeDir: 2 };'), []);
});

test('검사 함수: 줄임 표기 { HOME }을 찾는다', () => {
  assert.deepEqual(homeWithoutProfile('spawn(a, { env: { PATH, HOME } });'), [1]);
  assert.deepEqual(homeWithoutProfile('const env = {\n  PATH,\n  HOME\n};'), [3]);
  assert.deepEqual(homeWithoutProfile('const env = { HOME, USERPROFILE };'), []);
});

test('검사 함수: 계산된 키 [\'HOME\']를 찾는다', () => {
  assert.deepEqual(homeWithoutProfile("x({ ['HOME']: dir });"), [1]);
  assert.deepEqual(homeWithoutProfile('x({ [`HOME`]: dir, ["USERPROFILE"]: dir });'), []);
  assert.deepEqual(homeWithoutProfile("x({ ['HOME']: dir, USERPROFILE });"), []);
});

test('검사 함수: 문자열, 템플릿, 주석, 정규식 안의 중괄호와 HOME은 보지 않는다', () => {
  // 문자열 안의 }가 객체를 일찍 닫지 않는다.
  assert.deepEqual(homeWithoutProfile("x({ HOME: d, s: '}', USERPROFILE: d });"), []);
  // 문자열 안의 {가 객체를 늦게 닫아 다른 객체의 USERPROFILE을 끌어오지 않는다.
  assert.deepEqual(homeWithoutProfile("x({ HOME: d, s: '{' });\ny({ USERPROFILE: d });"), [1]);
  assert.deepEqual(homeWithoutProfile('const s = \'{ HOME: x }\'; log(`{ HOME: ${y} }`); // { HOME: z }\n/* { HOME } */'), []);
  assert.deepEqual(homeWithoutProfile('log(`a ${ { HOME: d, USERPROFILE: d }.HOME } b`); x({ HOME: d });'), [1]);
  assert.deepEqual(homeWithoutProfile('const re = /\\{ HOME: x \\}/; y({ HOME: d, USERPROFILE: d });'), []);
  // 나눗셈의 /는 정규식으로 읽지 않는다.
  assert.deepEqual(homeWithoutProfile('const n = a / 2; x({ HOME: d }); const m = b / 3;'), [1]);
});

test('검사 함수: 한 파일 안의 객체와 대입 대상을 하나씩 따로 본다', () => {
  assert.deepEqual(homeWithoutProfile('a({ HOME: d, USERPROFILE: d });\nb({ HOME: d });'), [2]);
  assert.deepEqual(homeWithoutProfile('a.HOME = d; a.USERPROFILE = d;\nb.HOME = d;'), [2]);
  assert.deepEqual(homeWithoutProfile("opts.env['HOME'] = d;\nopts.env.USERPROFILE = d;\nother.env.HOME = d;"), [3]);
  // 이름이 같아도 다른 함수의 env는 다른 대상이다.
  assert.deepEqual(homeWithoutProfile('function a() { env.HOME = d; }\nfunction b() { env.USERPROFILE = d; }'), [1]);
  // 안쪽 객체의 USERPROFILE은 바깥 객체의 HOME을 채우지 않는다.
  assert.deepEqual(homeWithoutProfile('x({ HOME: d, inner: { USERPROFILE: d } });'), [1]);
});

test('검사 함수: 구조 분해는 환경 객체가 아니라서 보지 않는다', () => {
  assert.deepEqual(homeWithoutProfile('const { HOME } = process.env;'), []);
  assert.deepEqual(homeWithoutProfile('const { env: { HOME } } = process;'), []);
  assert.deepEqual(homeWithoutProfile('const f = ({ HOME }) => HOME;\nfunction g(a, { HOME, x }) { return x; }'), []);
  assert.deepEqual(homeWithoutProfile('let HOME; ({ HOME } = env);'), []);
  assert.deepEqual(homeWithoutProfile('for (const [id, { HOME }] of list) {}'), []);
  // 패턴 안의 기본값과 패턴처럼 보이는 식은 객체로 본다.
  assert.deepEqual(homeWithoutProfile('function f({ env = { HOME: d } }) {}'), [1]);
  assert.deepEqual(homeWithoutProfile('if ([{ HOME: d }].some(ok)) {}'), [1]);
});

test('검사 함수: case 레이블 뒤의 { 는 블록이고, 삼항식의 { 는 객체다', () => {
  assert.deepEqual(homeWithoutProfile("switch (k) { case 'a': { HOME; break; } default: { HOME } }"), []);
  assert.deepEqual(homeWithoutProfile('const env = ok ? { HOME: d } : { HOME: d, USERPROFILE: d };'), [1]);
  assert.deepEqual(homeWithoutProfile('const o = { default: { HOME: d } };'), [1]);
});

test('검사 함수가 못 찾는 표기(알려진 빈틈): 값으로 정해지는 키', () => {
  // 키가 실행할 때 정해지면 글자로는 알 수 없다. 이런 표기는 쓰지 말고 isolatedEnv(dir, {...})를 쓴다.
  assert.deepEqual(homeWithoutProfile("const key = 'HOME'; x({ [key]: dir });"), []);
  assert.deepEqual(homeWithoutProfile("const key = 'HOME'; env[key] = dir;"), []);
  assert.deepEqual(homeWithoutProfile('getEnv().HOME = dir;'), []);
});

test('platform/test의 어떤 파일도 USERPROFILE 없이 HOME을 넣지 않는다', () => {
  const self = __filename;
  const found = testFiles(__dirname).filter(file => file !== self).flatMap(file =>
    homeWithoutProfile(fs.readFileSync(file, 'utf8')).map(line => `${path.relative(__dirname, file)}:${line}`));
  assert.deepEqual(found, [], 'HOME을 넣는 시험은 helpers/isolated-env.js의 isolatedEnv(dir, {...})를 쓴다');
});
