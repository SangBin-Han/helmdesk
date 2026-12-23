'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tokenMetrics } = require('../token-metrics');

const projects = [
  { name: 'a', tasks: [{ id: 'A-1', status: '끝남' }, { id: 'A-2', status: '진행 중' }],
    archived: [{ id: 'A-3', status: '끝남' }] },
  { name: 'b', tasks: [{ id: 'A-1', status: '진행 중' }] }
];
const row = (sample, overrides = {}) => ({ sample, actualService: 'Codex', project: 'a',
  task: 'A-1', input: 800, output: 200, complete: true, ...overrides });
const run = (...rows) => tokenMetrics(projects, { week: { complete: true, rows } });

test('기간·서비스별 사용량과 완료 표본을 분리하고 포함된 캐시·추론은 더하지 않는다', () => {
  const [codex, claude, gemini] = run(row(1, { cache: 300, reasoning: 50 }),
    row(2, { task: 'A-3', output: 201 }), row(3, { project: 'b' }),
    row(4, { actualService: 'Claude', input: 0, output: 0 }));
  assert.deepEqual(codex.week, { state: 'ok', usage: 3001, median: 1000.5, n: 2 });
  assert.deepEqual(claude.week, { state: 'ok', usage: 0, median: 0, n: 1 });
  assert.deepEqual(gemini.week, { state: 'unknown', usage: null, median: null, n: null });
  assert.deepEqual(codex.day, { state: 'off', usage: null, median: null, n: null });
});

test('중복·불완전·배정만 확인·프로젝트 누락·잘못된 수치는 완료 표본에서 제외한다', () => {
  for (const bad of [{ complete: false }, { actualService: undefined, assignedService: 'Codex' },
    { project: '' }, { input: null }, { output: -1 }, { output: 0.1 }, { task: 'A-9' }]) {
    assert.deepEqual(run(row(1, bad), row(2, { task: 'A-2' }))[0].week,
      { state: 'partial', usage: 1000, median: null, n: 0 });
  }
  for (const duplicate of [row(1), row(2), row(1, { actualService: 'Claude' })]) {
    assert.equal(run(row(1), duplicate)[0].week.usage, null);
  }
});

test('작업 충돌과 이관 기록은 집계하지 않는다', () => {
  for (const p of [{ ...projects[0], conflicts: new Set(['A-1']) },
    { ...projects[0], archived: projects[0].tasks },
    { name: 'a', tasks: [{ id: 'A-1', transfer: true, status: '끝남' }] }]) {
    assert.equal(tokenMetrics([p], { day: { complete: true, rows: [row(1)] } })[0].day.usage, null);
  }
});

test('표의 중앙값은 축약하거나 반올림하지 않는다', () => {
  const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  const format = Function(html.slice(html.indexOf('function exactTokens('), html.indexOf('function serviceTable(')) + ';return exactTokens')();
  assert.deepEqual([1000.5, 0.5, 0, null].map(format), ['1,000.5', '0.5', '0', '미확인']);
});

test('지표 경로는 세션 수집기를 호출하지 않는다', () => {
  const server = fs.readFileSync(require.resolve('../server'), 'utf8');
  const moduleText = fs.readFileSync(require.resolve('../token-metrics'), 'utf8');
  assert.doesNotMatch(server, /scanSession\(|sessionFiles\(/);
  assert.doesNotMatch(moduleText, /readFile|readdir|child_process|fetch\(|process\.env/);
});
