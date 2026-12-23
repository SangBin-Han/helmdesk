// MC-5. 실제 Orca 호출 없이 임시 장부에서 PM 시작과 기존 터미널 판정을 확인한다.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AGENTS } = require('../config');
const { main } = require('../start-pm');

const handle = n => 'term_' + n.toString(16).padStart(32, '0');
const worker = handle(1), pm = handle(2);
const cases = [['alpha-app', 'ctx_a1a1a1a1a1a1'], ['beta-app', 'ctx_b2b2b2b2b2b2']];

function run(t, { name = 'alpha-app', current = '', others = [], tabs = [], workers = [],
  launched = pm, fresh = [], failure, scope, secondPage = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc5-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'ledger'));
  fs.writeFileSync(path.join(root, 'ledger', name + '.md'), '');
  const file = path.join(root, 'projects.md');
  const row = (project, id) => `| ${project} | 장부 | 폴더 | ${id || '없음'} | 종료 |\n`;
  const rest = others.map((h, i) => row('other-' + i, h)).join('');
  fs.writeFileSync(file, row(name, current) + rest);
  const tab = (h, project = name) => ({ handle: h, connected: true, agentIdentity: AGENTS.pm,
    worktreePath: path.join(root, 'workspaces', project), title: 'Codex', paneTitle: 'Codex' });
  const initial = [...tabs.map(x => ({ ...tab(x.handle), ...x })), ...others.map((h, i) => tab(h, 'other-' + i))];
  const renamed = [], logs = [];
  let launches = 0;
  const result = data => ({ ok: true, out: JSON.stringify({ result: data }) });
  function orca(args) {
    const value = key => args[args.indexOf(key) + 1];
    switch (args.slice(0, 2).join(' ')) {
      case 'terminal list':
        return result({ terminals: launches ? initial.concat(fresh.map(w => tab(w.terminal))) : initial });
      case 'orchestration worker-list': {
        const state = value('--terminal-state');
        if (state === failure || (launches && failure === 'after')) return { ok: false, out: 'unavailable' };
        if (args.includes('--cursor')) {
          assert.equal(value('--cursor'), 'page-two');
          return result({ workers: secondPage });
        }
        const rows = launches ? workers.concat(fresh.filter(w => w.dispatchId)) : workers;
        return result({ scope, workers: rows.filter(w => (w.terminalState || 'active') === state),
          nextCursor: state === 'active' && secondPage.length ? 'page-two' : undefined });
      }
      case 'repo add': case 'repo unhide': return result({});
      case 'agent launch': launches++; return { ok: !!launched, out: launched };
      case 'terminal rename': renamed.push(value('--terminal')); return result({});
      default: throw new Error(args.join(' '));
    }
  }
  const code = main(name, { root, home: root, orca, log: line => logs.push(line), tries: 1 });
  const contents = fs.readFileSync(file, 'utf8');
  assert.equal(contents.slice(contents.indexOf('\n') + 1), rest);
  return { code, launches, renamed, row: contents.split('\n')[0], log: logs.join('\n') };
}

function started(r) {
  assert.equal(r.code, 0, r.log);
  assert.equal(r.launches, 1);
  assert.deepEqual(r.renamed, [pm]);
  assert.ok(r.row.includes(pm) && r.row.includes('실행 중') && !r.row.includes(worker));
}

for (const [name, dispatchId] of cases) {
  test(name + ' 기존 Codex 워커가 있어도 PM 시작', t => {
    started(run(t, { name, tabs: [{ handle: worker }], workers: [{ dispatchId, terminal: worker, state: 'ready' }] }));
  });
}

test('이미 PM으로 적힌 워커도 제외하고 다음 페이지까지 조회', t => {
  started(run(t, { current: worker, tabs: [{ handle: worker, title: 'PM alpha-app' }],
    secondPage: [{ terminal: worker, dispatchId: cases[0][1] }] }));
});

test('등록된 PM 중복 시작 거절', t => {
  const r = run(t, { current: pm, tabs: [{ handle: pm }] });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 0);
  assert.deepEqual(r.renamed, []);
  assert.match(r.log, /이미 실행 중/);
});

test('미등록 PM과 워커가 함께 있으면 기존 PM만 등록', t => {
  const r = run(t, { tabs: [{ handle: worker }, { handle: pm }], workers: [{ terminal: worker, terminalState: 'retained' }] });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 0);
  assert.deepEqual(r.renamed, [pm]);
  assert.ok(r.row.includes(pm));
});

const six = Array.from({ length: 6 }, (_, i) => handle(i + 10));
test('다른 PM 6개가 연결돼 있으면 일곱 번째 시작 거절', t => {
  const r = run(t, { others: six });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 0);
  assert.match(r.log, /최대 6개/);
});

test('PM 5개와 잘못 등록된 완료 워커 1개면 여섯 번째 PM 허용', t => {
  started(run(t, { others: [...six.slice(0, 5), worker],
    workers: [{ terminal: worker, state: 'succeeded', terminalState: 'reclaimable' }] }));
});

test('시작 결과에 핸들이 없으면 동시에 생긴 워커를 빼고 PM만 등록', t => {
  started(run(t, { launched: '', fresh: [{ terminal: worker, dispatchId: 'ctx_new' }, { terminal: pm }] }));
});

test('시작 후 워커만 새로 보이면 등록 보류', t => {
  const r = run(t, { launched: '', fresh: [{ terminal: worker, dispatchId: 'ctx_new' }] });
  assert.equal(r.code, 1);
  assert.deepEqual(r.renamed, []);
  assert.ok(r.row.includes('없음'));
});

test('워커 목록 일부를 읽지 못하면 시작과 등록 보류', t => {
  const r = run(t, { failure: 'retained', tabs: [{ handle: worker }] });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 0);
  assert.deepEqual(r.renamed, []);
  assert.ok(r.row.includes('없음'));
  assert.match(r.log, /워커/);
});

test('특정 Run에 한정된 워커 목록으로는 PM을 판정하지 않음', t => {
  const r = run(t, { scope: { source: 'bound' }, tabs: [{ handle: worker }] });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 0);
  assert.deepEqual(r.renamed, []);
  assert.match(r.log, /워커/);
});

test('launch가 기존 워커 핸들을 돌려줘도 등록하지 않음', t => {
  const r = run(t, { tabs: [{ handle: worker }], workers: [{ terminal: worker }], launched: worker });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 1);
  assert.deepEqual(r.renamed, []);
  assert.ok(r.row.includes('없음'));
});

test('시작 후 워커 목록 갱신에 실패하면 새 터미널 등록 보류', t => {
  const r = run(t, { launched: '', fresh: [{ terminal: worker, dispatchId: 'ctx_new' }], failure: 'after' });
  assert.equal(r.code, 1);
  assert.equal(r.launches, 1);
  assert.deepEqual(r.renamed, []);
  assert.ok(r.row.includes('없음'));
  assert.match(r.log, /등록을 보류/);
});
