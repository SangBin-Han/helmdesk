// MC-4. 임시 사본에서 시작 스크립트가 넘기는 실제 인수를 가로챈다.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolatedEnv } = require('./helpers/isolated-env');

const astra = 'gpt-6.3-astra', luna = 'gpt-6-luna';
const mid = { model: astra, effort: 'medium' };
const fixture = {
  agents: { orchestrator: 'codex', pm: 'codex', worker: 'codex', collector: 'codex' },
  codex: { orchestrator: mid, pm: mid, complex: mid, review: mid, security: mid, reassess: mid,
    worker: { model: astra, effort: 'low' }, research: { model: luna, effort: 'medium' }, collector: { model: luna, effort: 'low' } },
};
// AP-81: sync.js가 읽는 설정도 시험용으로 바꾼다. config.js는 처음 불러올 때 한 번만 읽으므로 require보다 먼저 정한다.
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc4-cfg-'));
process.env.AI_TEAM_CONFIG = path.join(fixtureDir, 'config.json');
fs.writeFileSync(process.env.AI_TEAM_CONFIG, JSON.stringify(fixture));
process.on('exit', () => fs.rmSync(fixtureDir, { recursive: true, force: true }));
const { aiArgs } = require('../sync');
const options = (model, effort) => ['--agent', 'codex', '--model', model, '--effort', effort];
const spec = 'spec with spaces.md';
const sender = 'term_' + '1'.repeat(36);

function run(t, script, args, reject = false, changeConfig) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platform = path.join(root, 'platform');
  fs.mkdirSync(platform);
  // start.js가 start-pm.js의 함수를 쓴다(AP-59).
  for (const file of new Set([script, 'tab-settings.js', 'config.js', 'start-pm.js'])) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(platform, file));
  }
  // AP-81: 이 PC의 platform/config.json을 쓰지 않는다. PC마다 AI 서비스가 달라도 같은 결과가 나오게 시험용 설정을 쓴다.
  fs.writeFileSync(path.join(platform, 'config.json'), JSON.stringify(fixture));
  if (changeConfig) {
    const file = path.join(platform, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    changeConfig(cfg);
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
  if (script === 'collect.js') fs.cpSync(path.join(__dirname, '..', 'integrations'), path.join(platform, 'integrations'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ledger'));
  fs.writeFileSync(path.join(root, 'ledger', 'sample.md'), '');
  fs.writeFileSync(path.join(root, 'projects.md'), '오케스트레이터 터미널: 없음\n| sample | 장부 | 폴더 | 없음 | 종료 |\n');
  const stub = path.join(root, 'mock.cjs');
  fs.writeFileSync(stub, `
    const fs = require('node:fs');
    global.fetch = async () => ({ ok: true, json: async () => ({
      lifecycle: { checkedAt: 1, orchestrator: 'closed' }, projects: [], decisions: []
    }) });
    require('child_process').spawnSync = (_, args, opts) => {
      const verb = args.slice(0, 2).join(' ');
      if (verb === 'terminal rename' || verb === 'terminal switch') fs.writeFileSync('registered', verb);
      if ((verb === 'terminal create' && args.some(a => /^agy --model /.test(a))) || verb === 'agent launch' || verb === 'orchestration worker-start') {
        fs.appendFileSync('calls', JSON.stringify(args) + '\\n');
        if (${reject}) {
          const msg = 'unknown option --effort (term_' + '3'.repeat(36) + ')';
          if (opts.stdio === 'inherit') console.error(msg);
          return { status: 1, stderr: msg };
        }
        return { status: 0, stdout: 'term_' + '2'.repeat(36) };
      }
      return { status: 0, stdout: JSON.stringify({ result: { app: {running: true}, terminals: [], workers: [] } }) };
    };
  `);
  const res = spawnSync(process.execPath, ['--require', stub, path.join(platform, script), ...args], {
    cwd: root, encoding: 'utf8', timeout: 5000, env: isolatedEnv(root, { AI_TEAM_ROOT: root, SystemRoot: process.env.SystemRoot, COS_ADOPT_WAIT_MS: '10' })
  });
  assert.ifError(res.error);
  const calls = path.join(root, 'calls');
  return { code: res.status, log: res.stdout + res.stderr, projects: fs.readFileSync(path.join(root, 'projects.md'), 'utf8'),
    registered: fs.existsSync(path.join(root, 'registered')),
    collector: fs.existsSync(path.join(root, 'requests', 'collect-state.json')),
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(x => JSON.parse(x)) : [] };
}

for (const [script, args, model, effort] of [
  ['start.js', [], astra, 'medium'], ['start-pm.js', ['sample'], astra, 'medium'], ['collect.js', ['start'], luna, 'low']
]) {
  test(script + ' 새 세션의 모델과 추론 강도', t => {
    const r = run(t, script, args, false, cfg => { cfg.agents.orchestrator = 'codex'; });
    assert.equal(r.code, 0, r.log);
    assert.equal(r.calls.length, 1);
    const a = r.calls[0];
    assert.deepEqual(a.slice(0, 11), ['agent', 'launch', ...options(model, effort), '--surface', 'terminal', '--worktree']);
    assert.match(a[11], /^path:/);
    assert.equal(a[12], '--prompt');
    if (script === 'start-pm.js') assert.match(a[13], /start-worker\.js/);
    assert.deepEqual(a.slice(14), ['--json']);
    assert.equal(r.registered, true);
    if (script === 'collect.js') assert.equal(r.collector, true);
    else assert.ok(r.projects.includes('term_' + '2'.repeat(36)));
  });
  test(script + ' 옵션 거부 시 재시도나 핸들 등록 금지', t => {
    const r = run(t, script, args, true, cfg => { cfg.agents.orchestrator = 'codex'; });
    assert.equal(r.code, 1, r.log);
    assert.match(r.log, /--effort/);
    assert.equal(r.calls.length, 1);
    assert.doesNotMatch(r.projects, /term_/);
    assert.equal(r.registered, false);
    assert.equal(r.collector, false);
  });
}

test('동기화 충돌 처리에는 일반 워커 설정 적용', () => {
  assert.deepEqual(aiArgs('/tmp', 'sample', 1, '.md', 'codex').slice(2, 8), options(astra, 'low'));
});

test('동기화 옵션 거부 시 오류를 알리고 충돌을 미처리 상태로 유지', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc4-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '2026-12-11-2305';
  const dir = path.join(root, 'conflicts', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'conflict.json'), JSON.stringify({ items: [{ n: 1, type: 'file', path: 'sample.md' }] }));
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  const mock = t.mock.method(cp, 'spawn', () => spawn(process.execPath, ['-e',
    'console.error("unknown option --model (private detail)"); process.exitCode = 1']));
  // sync.js가 구조 분해로 참조하는 spawn만 교체하고 이전 모듈은 복원한다.
  const key = require.resolve('../sync');
  const cached = require.cache[key];
  delete require.cache[key];
  const sync = require('../sync').create(root);
  require.cache[key] = cached;
  const [status, body] = await sync.aiStart(id, 1, 'mock-orca', 'codex');
  assert.equal(status, 502);
  assert.match(body.error, /--model/);
  assert.doesNotMatch(body.error, /private detail/);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
});

const worker = (t, role, extra = [], reject = false) =>
  run(t, 'start-worker.js', [role, '--from', sender, '--spec-file', spec, ...extra], reject);

test('일반·복잡 개발, 리뷰, 보안, Luna 재검토, 조사 배정', t => {
  for (const [role, model, effort] of [['worker', astra, 'low'], ['complex', astra, 'medium'],
    ['review', astra, 'medium'], ['security', astra, 'medium'], ['reassess', astra, 'medium'], ['research', luna, 'medium']]) {
    const r = worker(t, role);
    assert.equal(r.code, 0, r.log);
    assert.deepEqual(r.calls, [['orchestration', 'worker-start', '--environment', 'local', '--worktree', 'current',
      ...options(model, effort), '--from', sender, '--spec-file', spec, '--json']]);
  }
});

test('잘못된 역할과 중복 지정은 배정 전에 거부', t => {
  for (const [role, ...extra] of [['unknown'], ['pm'], ['collector'], ['worker', '--model', luna],
    ['complex', '--effort=low'], ['review', '--terminal', sender], ['research', '--on', 'remote'],
    ['security', '--agent', 'claude'], ['worker', '--worktree', 'new-child'], ['worker', '--environment', 'remote']]) {
    const r = worker(t, role, extra);
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, []);
  }
});

test('설정이 없거나 불완전하면 기본값으로 워커를 시작하지 않음', t => {
  for (const change of [cfg => delete cfg.codex.worker, cfg => delete cfg.codex.worker.model,
    cfg => { cfg.codex.worker.effort = 'invalid'; }, cfg => delete cfg.agents.worker]) {
    const r = run(t, 'start-worker.js', ['worker', '--from', sender, '--spec-file', spec], false, change);
    assert.equal(r.code, 1);
    assert.match(r.log, /config\.json/);
    assert.deepEqual(r.calls, []);
  }
});

test('워커 옵션 거부를 호출자에 전달하고 재배정하지 않음', t => {
  const r = worker(t, 'complex', [], true);
  assert.equal(r.code, 1);
  assert.match(r.log, /--effort/);
  assert.equal(r.calls.length, 1);
});

test('macOS CoS는 권한 우회 없이 agy Neon Medium으로 실행', { skip: process.platform !== 'darwin' }, t => {
  const r = run(t, 'start.js', [], false, cfg => {
    cfg.agents.orchestrator = 'antigravity';
    cfg.antigravity = { orchestrator: { model: 'gemini-4-neon', effort: 'medium' } };
  });
  assert.equal(r.code, 0, r.log);
  assert.equal(r.calls.length, 1);
  const a = r.calls[0];
  assert.deepEqual(a.slice(0, 2), ['terminal', 'create']);
  assert.match(a[a.indexOf('--command') + 1], /^agy --model 'gemini-4-neon-medium' --prompt-interactive 'You are the orchestrator\./);
  assert.doesNotMatch(a.join(' '), /skip-permissions/);
  assert.ok(r.projects.includes('term_' + '2'.repeat(36)));
});
