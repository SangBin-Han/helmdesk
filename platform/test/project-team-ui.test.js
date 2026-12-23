'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs');
const html = fs.readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');
test('lead badge routes by both coordinates', () => assert.ok(html.includes('openGuides(LEAD_ROLE[r], p.name')));
test('local recommendations and line changes', () => {
  const advice = Function(
    html.slice(html.indexOf('const teamLabels '), html.indexOf('const teamUI ')) + ';return teamAdvice'
  )();
  const yes = (...args) =>
    advice(...args)
      .filter((a) => a.reason.startsWith('추천'))
      .map((a) => a.role);
  assert.deepEqual(yes(''), []);
  assert.deepEqual(yes('화면 개발과 권한'), ['design', 'dev', 'security']);
  assert.deepEqual(yes('', '데이터', '문구'), ['design', 'dev']);
  const diff = Function(
    html.slice(html.indexOf('function guideDiff('), html.indexOf('function guideDiffView(')) + ';return guideDiff'
  )();
  assert.equal(diff('1\n2\n3', '1\n4\n3').removed, 1);
});
