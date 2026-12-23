'use strict';
// AP-98: 결정 카드의 "PM 추천" 배지는 `## 추천` 첫 줄 맨 앞의 선택지 번호로 붙는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const start = html.indexOf('function recommendedOption(');
const end = html.indexOf('const notices =', start);
assert.ok(start > 0 && end > start, 'recommendedOption must sit between decisionCard and notices (home-inbox slices that range)');
const recommendedOption = Function(html.slice(start, end) + '; return recommendedOption')();

// `## 추천` 첫 줄의 여러 형식. 모두 지어낸 예시다.
const SAMPLES = [
  ['D901', '선택지 1. `## 재료`에 쓰는 것만 남아 3행과 `guide.md` 20행의 개수가 서로 맞는다.', '1'],
  ['D902', '1번. 글자 크기만 키우고, 표의 열 순서는 바뀌지 않는다.', '1'],
  ['D903', '2. 사진 화질은 유지하면서 파일 크기를 줄인다. blog.example.com만 따로 둘 이유가 있으면 3을 고른다.', '2'],
  ['D904', '선택지 1. 첫 화면에서 목록과 달력이 함께 보이고 스크롤이 줄어드는 배치라 다음 판에 먼저 넣는 편이 낫다.', '1'],
  ['D905', '1번. 순서가 "초안 쓰기 → 그림 넣기 → 읽어 보기 → 발행"이라서 단계마다 고칠 수 있고, 발행 전까지는 이전 글이 그대로 보인다.', '1'],
  ['D906', '1번입니다. 2번 항목에는 글꼴 이름을 적어 주세요. 배경 그림과 움직이는 제목(2-C)은 권하지 않습니다.', '1'],
  ['D907', '2번입니다. 메뉴 순서를 바꾸지 않습니다. 1번을 고르면 누르는 횟수는 줄지만,', '2'],
  ['D908', '1번. 오타가 안내문에 그대로 있고, 고친 글은 읽어 보았다. AB-04와 겹치는 문단은 나중 글에서 맞추면 된다.', '1'],
  ['D909', '2번. 새 도구를 배우지 않고 바로 쓸 수 있다. 다만 시간을 낼 수 있으면 1번이 결과가 가장 깔끔하다.', '2'],
];
for (const [id, line, want] of SAMPLES) {
  test(`${id} 추천 첫 줄에서 선택지 ${want}을 읽는다`, () => {
    assert.equal(recommendedOption(line + '\n\n둘째 줄에 3번을 말해도 읽지 않는다.'), want);
  });
}

test('여러 형식과 뒤따르는 조사·문장부호를 받는다', () => {
  for (const [text, want] of [
    ['선택지 3을 권합니다.', '3'], ['선택지3.', '3'], ['선택지 2, 이유는', '2'],
    ['2안. 비용이 적다.', '2'], ['2안을 권한다.', '2'], ['3번을 권합니다.', '3'], ['1번이 낫다', '1'],
    ['1) 바로 반영한다', '1'], ['12번.', '12'], ['**1번.** 굵게 써도 읽는다', '1'],
    ['\n\n  1번.\n', '1'], ['1번.\r\n다음 줄', '1'],
  ]) assert.equal(recommendedOption(text), want, text);
});

test('문장 뒤쪽에서 번호를 말하거나 번호가 아닌 숫자는 추천으로 읽지 않는다', () => {
  for (const text of [
    '비용이 적은 1번을 권한다.', '지금은 2를 고른다.', '권하지 않는다. 선택지 1은 위험하다.',
    '1번째 이유는 비용이다.', '2.5배 빠르다.', '2026-12-18 이후에 한다.', '10시까지 기다린다.',
    '추천하지 않는다.', '', null, undefined,
  ]) assert.equal(recommendedOption(text), undefined, String(text));
});

test('카드는 이 함수로 추천 배지를 붙인다', () => {
  assert.match(html, /const rec = recommendedOption\(d\.sections\['추천'\]\);/);
  assert.ok(!/match\(\/\^선택지\\s\*\(\\d\+\)\/\)/.test(html), 'old "선택지 N" only regex is gone');
});
