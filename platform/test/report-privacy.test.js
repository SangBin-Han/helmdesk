'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path').posix;
const read = name => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', name), 'utf8');
const source = read('server.js');
function part(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}
// Execute the reporting functions without booting the server or loading any history.
const code = [
  part('function reportTime(', '// ---- 은하수'),
  part('// ---- 하루 자료', 'async function askDigest('),
  part('async function digestCheck()', 'let loadPrev'),
  'function api() {' + part("if (req.method === 'GET' && url.pathname === '/api/day')", "if (['/api/team'") + '}',
].join('\n');
const date = '2020-01-02';
const task = { project: 'demo', id: 'T-1', title: 'Sample' };
const changes = [['10:00', '진행 중', '외부 대기'], ['10:03', '외부 대기', '끝남']]
  .map(([t, from, to]) => ({ ...task, date, t, from, to, kind: 'task' }));
const empty = () => [];
for (const restricted of [false, true]) {
  for (const route of ['api', 'report', 'digestCheck']) {
    test((restricted ? 'restricted ' : 'default ') + route, async () => {
      const attempts = [];
      const fs = new Proxy({}, { get: (_, method) => file => {
        if (method === 'readFileSync' && ['/reports/' + date + '.md', '/reports/' + date + '.jsonl'].includes(file)) return '';
        attempts.push(method);
        assert.fail('unexpected filesystem access');
      } });
      const context = vm.createContext({
        fs, path, os: { homedir: () => '/mock' },
        process: { env: restricted ? { ALL_SESSIONS_DIR: '/blocked', SWEEP_MS: '0' } : {} },
        today: () => date, DATE_RE: /^\d{4}-\d{2}-\d{2}$/, REPORTS: '/reports',
        req: { method: 'GET' }, url: new URL('http://mock/api/day'), res: {},
        send: (_, status, body) => ({ status, body }),
        taskState: { day: () => date, key: (p, id) => p + '/' + id },
        state: () => ({ projects: [], decisions: [] }), reconcileRows() {},
        taskHistory: () => ({ forDay: () => [task], changes, failures: [], credits: new Map() }),
        readDir: () => [date + '.jsonl'], reportSummary: () => 'Sample result',
        alertDates: empty, pmReports: empty, alerts: empty, reportPmOf: () => ({}),
        syncPaused: () => false, runDigest: () => assert.fail('digest execution'),
      });
      vm.runInContext(code, context);
      let calls = 0;
      const hours = context.workHours;
      context.workHours = () => { calls++; return hours(); };
      const out = await context[route](date);
      assert.equal(calls, route === "api" ? 0 : 1);
      assert.deepEqual(attempts, []);
      if (route === 'api') {
        assert.equal(out.status, 200);
        assert.deepEqual(JSON.parse(JSON.stringify(out.body)), {
          date, collection: 'off', sessions: [], automated: { count: null, example: '' },
          hours: { firstInput: null, workStart: null, workEnd: null, lunch: '12:00~13:00' },
        });
        context.url.searchParams.set('date', 'bad');
        assert.equal(context.api().status, 400);
      } else if (route === 'report') {
        assert.equal(out.work, null);
        assert.equal(out.completed, 1);
        assert.equal(out.eventCount, 2);
        assert.equal(out.rows[0].summary, 'Sample result');
        assert.equal(out.time.collection, 'off');
        assert.equal(out.time.activityMs, null);
        assert.equal(out.time.waitMs, 180000);
      }
      assert.deepEqual(attempts, []);
    });
  }
}

test('missing hours do not imply no input', () => {
  const line = read('index.html').match(/document\.getElementById\('rwork'\)\.textContent = [^;]+;/)[0];
  const label = {};
  vm.runInNewContext(line, { document: { getElementById: () => label }, r: { work: null, date, dates: [date] }, has: false });
  assert.equal(label.textContent, '출퇴근 시각을 확인할 수 없습니다.');
});
