'use strict';
// AP-97: 메인 checkout 경고. 실행: node --test platform/test/checkout.test.js
// 앞부분은 임시 git 저장소로 판정을 보고, 뒷부분은 가짜 Orca·가짜 git으로 서버 전체를 띄워 페이지 값과 알림을 본다.
// 실제 Orca, PM, 4517 서버, 실제 메인 checkout에는 아무것도 하지 않는다.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const checkout = require('../checkout');
const { isolatedEnv } = require('./helpers/isolated-env');

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap97-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  const commit = name => { fs.writeFileSync(path.join(root, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const first = commit('a.txt');
  git('update-ref', 'refs/remotes/origin/main', first);
  return { root, git, commit, first };
}
const keys = x => x.warnings.map(w => w.key);

test('main이고 origin/main과 같고 lock이 없으면 경고가 없다', async t => {
  const { root } = repo(t);
  const x = await checkout.inspect(root);
  assert.equal(x.branch, 'main');
  assert.equal(x.behind, 0);
  assert.equal(x.lockMin, -1);
  assert.deepEqual(x.warnings, []);
});

test('main이 아닌 브랜치에 있으면 경고한다', async t => {
  const { root, git } = repo(t);
  git('checkout', '-qb', 'ex-10-topic');
  const x = await checkout.inspect(root);
  assert.deepEqual(keys(x), ['branch']);
  assert.match(x.warnings[0].text, /main이 아니라 ex-10-topic 브랜치/);
  assert.equal(x.behind, null); // 다른 브랜치에서는 뒤처진 수를 세지 않는다.
});

test('브랜치 없이(detached) 있으면 경고한다', async t => {
  const { root, git, first } = repo(t);
  git('checkout', '-q', '--detach', first);
  const x = await checkout.inspect(root);
  assert.deepEqual(keys(x), ['branch']);
  assert.equal(x.warnings[0].stamp, 'detached');
  assert.match(x.warnings[0].text, /브랜치 없이 커밋 [0-9a-f]{7}/);
});

test('로컬 origin/main보다 뒤면 커밋 수를 알린다', async t => {
  const { root, git, commit, first } = repo(t);
  commit('b.txt');
  const third = commit('c.txt');
  git('update-ref', 'refs/remotes/origin/main', third);
  git('reset', '-q', '--hard', first);
  const x = await checkout.inspect(root);
  assert.equal(x.behind, 2);
  assert.deepEqual(keys(x), ['behind']);
  assert.match(x.warnings[0].text, /origin\/main보다 2커밋 뒤/);
});

test('index.lock은 10분이 넘어야 경고한다', async t => {
  const { root } = repo(t);
  const lock = path.join(root, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  const at = (Date.now() - 5 * 60000) / 1000;
  fs.utimesSync(lock, at, at);
  assert.deepEqual((await checkout.inspect(root)).warnings, []);
  const old = (Date.now() - 11 * 60000) / 1000;
  fs.utimesSync(lock, old, old);
  const x = await checkout.inspect(root);
  assert.deepEqual(keys(x), ['lock']);
  assert.match(x.warnings[0].text, /index\.lock이 1[01]분째/);
  assert.ok(fs.existsSync(lock), 'lock을 지우지 않는다');
});

test('inspect는 git 상태를 바꾸지 않고, 읽지 못하면 경고하지 않는다', async t => {
  const { root, git } = repo(t);
  git('checkout', '-qb', 'other');
  const before = [git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD'), git('rev-parse', 'refs/remotes/origin/main')];
  await checkout.inspect(root);
  assert.deepEqual([git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD'), git('rev-parse', 'refs/remotes/origin/main')], before);
  const calls = [];
  const x = await checkout.inspect(root, Date.now(), { run: (r, a) => { calls.push(a[0]); return { ok: false, out: '' }; } });
  assert.deepEqual(x.warnings, []);
  assert.ok(calls.every(c => ['symbolic-ref', 'rev-parse', 'rev-list'].includes(c)), calls.join(','));
});

test('알림은 상태가 바뀔 때 한 번만 보낸다', () => {
  const n = checkout.createNotices();
  const b = checkout.warnings({ branch: 'x' })[0];
  assert.equal(n.due('pm', b), true);
  n.mark('pm', b);
  assert.equal(n.due('pm', b), false);
  assert.equal(n.due('cos', b), true); // PM과 CoS 기록은 따로다.
  // 뒤처진 커밋 수만 바뀌면 다시 보내지 않는다.
  const behind3 = checkout.warnings({ branch: 'main', behind: 3 })[0], behind5 = checkout.warnings({ branch: 'main', behind: 5 })[0];
  n.prune([behind3]); n.mark('pm', behind3);
  assert.equal(n.due('pm', behind5), false);
  // 다른 브랜치로 바뀌면 다시 보낸다.
  n.prune([b]); n.mark('pm', b);
  const c = checkout.warnings({ branch: 'y' })[0];
  n.prune([c]);
  assert.equal(n.due('pm', c), true);
  // 경고가 사라졌다가 같은 상태로 돌아오면 다시 보낸다.
  n.mark('pm', c); n.prune([]);
  assert.equal(n.due('pm', c), true);
  assert.match(checkout.pmMessage([b, behind3]), /^Main checkout: main checkout is on branch x, not main; main checkout is 3 commits behind origin\/main\. .*Do not switch branches, pull or delete the lock/);
});

// ---- 서버 전체 ----
const addr = i => 'term_00000000-0000-0000-0000-' + String(i).padStart(12, '0');

// 시험 프로세스 안에서 실행한다. Orca와 git을 fixture.json으로 답하는 가짜로 바꾸고 첫 점검(15초 뒤)을 앞당긴 뒤 server.js를 읽는다.
function boot() {
  const fs = require('fs'), path = require('path'), cp = require('child_process'), { EventEmitter } = require('events');
  const realTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms === 15000 ? 300 : ms, ...a);
  const model = () => JSON.parse(fs.readFileSync('fixture.json', 'utf8'));
  function answer(args) {
    const m = model(), verb = args.slice(0, 2).join(' '), value = f => args[args.indexOf(f) + 1];
    if (verb === 'terminal list') return { ok: true, result: { terminals: m.tabs } };
    if (verb === 'worktree ps') return { ok: true, result: { worktrees: [{ worktreeId: 'tree', hostId: 'local', agents: m.agents }], totalCount: 1, truncated: false } };
    if (verb === 'terminal send' || verb === 'terminal rename') return { ok: true, result: {} };
    if (verb === 'orchestration worker-list') return { ok: true, result: { workers: [], scope: { source: 'all' }, page: { total: 0, limit: 100, hasMore: false } } };
    return null;
  }
  const fake = args => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    fs.appendFileSync('calls', JSON.stringify({ args }) + '\n');
    const out = answer(args || []);
    setImmediate(() => {
      if (out == null) return p.emit('close', 1);
      p.stdout.emit('data', typeof out === 'string' ? out : JSON.stringify(out));
      p.emit('close', 0);
    });
    return p;
  };
  // 가짜 git: 메인 checkout 상태를 fixture.json의 git 값으로 답한다. 받은 명령은 git-calls에 남긴다.
  function gitAnswer(args) {
    const g = model().git, i = args.indexOf('-C'), a = i >= 0 ? args.slice(i + 2) : args;
    fs.appendFileSync('git-calls', JSON.stringify(a) + '\n');
    const ok = out => ({ status: 0, stdout: out, stderr: '' });
    const no = { status: 1, stdout: '', stderr: '' };
    const sub = a.join(' ');
    if (sub === 'rev-parse HEAD') return ok('a'.repeat(40) + '\n');
    if (sub === 'rev-parse --short HEAD') return ok('aaaaaaa\n');
    if (sub === 'rev-parse --git-dir') return ok(path.resolve('fake-git') + '\n');
    if (a[0] === 'symbolic-ref') return g.branch ? ok(g.branch + '\n') : no;
    if (a[0] === 'rev-list') return ok(g.behind + '\n');
    if (a[0] === 'log') return ok('aaaaaaa\n');
    if (a[0] === 'status' || a[0] === 'diff') return ok('');
    return no;
  }
  // AP-135: 실행 중인 서버는 git을 spawn으로 읽는다. 시작할 때 한 번만 spawnSync를 쓴다.
  const fakeGit = args => {
    const p = new EventEmitter(), r = gitAnswer(args);
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setImmediate(() => { if (r.stdout) p.stdout.emit('data', r.stdout); p.emit('close', r.status); });
    return p;
  };
  cp.spawn = (bin, args) => (bin === 'git' ? fakeGit(args || []) : fake(args));
  cp.spawnSync = (bin, args) => (bin === 'git' ? gitAnswer(args || []) : { status: 1, stdout: '', stderr: '' });
  require(process.argv[1]);
}

test('서버: 페이지에 경고를 보이고 PM·CoS에 상태가 바뀔 때 한 번 알린다. git을 바꾸는 명령은 없다', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap97-sweep-'));
  const write = (f, data) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), data); };
  write('projects.md', '오케스트레이터 터미널: `' + addr(8) + '`\n\n| ai-team-platform | `ledger/ai-team-platform.md` | Platform | `' + addr(9) + '` | 실행 중 | 없음 |\n');
  write('ledger/ai-team-platform.md', '## AP-97 경고\n- 상태: 진행 중\n- 기다리는 대상: 없음\n- 워커:\n');
  write('settings/device.json', JSON.stringify({ mode: 'local' }));
  write('settings/stalled.json', JSON.stringify({ enabled: false }));
  fs.mkdirSync(path.join(dir, 'fake-git'));
  const fixture = git => write('fixture.json', JSON.stringify({
    tabs: [addr(8), addr(9)].map(handle => ({ handle, connected: true })),
    agents: [{ address: addr(9), prompt: 'You are the PM for project ai-team-platform.', state: 'idle', stateStartedAt: Date.now() - 60000, hasLivePty: true }],
    git,
  }));
  fixture({ branch: 'ex-10-topic', behind: 0 });
  write('calls', ''); write('git-calls', '');

  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  let logs = '';
  const child = spawn(process.execPath, ['-e', '(' + boot + ')()', require.resolve('../server')], { cwd: dir,
    env: isolatedEnv(dir, { PATH: dir, AI_TEAM_ROOT: dir, PORT: String(port), NOTIFY: 'on', SWEEP_MS: '1500', AUTO_RESTART_MS: '500',
      ORCA_EXE: path.join(dir, 'mock-only'), GH_EXE: path.join(dir, 'mock-only'), SESSIONS_DIR: dir, ALL_SESSIONS_DIR: dir }) });
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) { const closed = once(child, 'exit'); process.kill(child.pid); await closed; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l).args);
  const sends = to => calls().filter(a => a[0] === 'terminal' && a[1] === 'send' && a[a.indexOf('--terminal') + 1] === to).map(a => a[a.indexOf('--text') + 1]);
  const sweeps = () => calls().filter(a => a[0] === 'terminal' && a[1] === 'list').length;
  const until = async (ok, ms = 20000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw Error('시간 초과\n' + logs); await new Promise(r => setTimeout(r, 100)); } };
  const get = p => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, res => {
    let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve(JSON.parse(d)));
  }).on('error', reject));
  const pmLines = () => sends(addr(9)).filter(x => x.includes('Main checkout:'));
  const cosLines = () => sends(addr(8)).filter(x => x.includes('main checkout warning'));

  // (a) 다른 브랜치: PM에 한 줄, CoS sweep에 한 항목, 페이지에 한국어 문구.
  await until(() => pmLines().length >= 1 && cosLines().length >= 1);
  assert.match(pmLines()[0], /main checkout is on branch ex-10-topic, not main/);
  assert.match(cosLines()[0], /main checkout warning: main checkout is on branch ex-10-topic, not main/);
  const branchLine = '메인 checkout이 main이 아니라 ex-10-topic 브랜치에 있습니다. 병합된 코드가 반영되지 않습니다.';
  const v = await get('/api/version');
  assert.deepEqual(v.checkout, [branchLine]);
  // 자동 재시작: HEAD가 그대로라 재시작이 필요 없는 상태여도 경고를 대기 이유로 보인다(사고 때의 상태).
  assert.equal(v.restart, false);
  let auto = null;
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 200))) { auto = (await get('/api/version')).auto; if (auto && auto.state === 'waiting') break; }
  assert.equal(auto.state, 'waiting', logs);
  assert.deepEqual(auto.reasons, [branchLine]);

  // 같은 상태로 두 번 더 점검해도 다시 보내지 않는다.
  let n = sweeps();
  await until(() => sweeps() >= n + 2);
  assert.equal(pmLines().length, 1);
  assert.equal(cosLines().length, 1);

  // main으로 돌아오고 최신이면 경고가 없고 알림도 없다.
  fixture({ branch: 'main', behind: 0 });
  n = sweeps();
  await until(() => sweeps() >= n + 2);
  assert.equal(pmLines().length, 1);
  assert.deepEqual((await get('/api/version')).checkout, []);
  const idle = (await get('/api/version')).auto;
  assert.equal(idle.state, 'idle');
  assert.deepEqual(idle.reasons, []);

  // (b) origin/main보다 뒤: 새 상태라 한 번 알린다. 커밋 수만 늘면 다시 알리지 않는다.
  fixture({ branch: 'main', behind: 3 });
  await until(() => pmLines().length >= 2);
  assert.match(pmLines()[1], /3 commits behind origin\/main/);
  await until(() => cosLines().length >= 2);
  fixture({ branch: 'main', behind: 5 });
  n = sweeps();
  await until(() => sweeps() >= n + 2);
  assert.equal(pmLines().length, 2);
  assert.equal(cosLines().length, 2);
  assert.deepEqual((await get('/api/version')).checkout, ['메인 checkout이 origin/main보다 5커밋 뒤에 있습니다. 병합된 코드가 반영되지 않습니다.']);

  // git 명령은 읽기뿐이다: fetch, pull, checkout, switch, reset, 파일 삭제가 없다.
  // tag는 version-rule.js의 `tag --list`(읽기)만 허용한다. 태그를 만드는 tag 명령은 걸린다.
  const gitCalls = fs.readFileSync(path.join(dir, 'git-calls'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const bad = gitCalls.filter(c => !['rev-parse', 'symbolic-ref', 'rev-list', 'log', 'status', 'diff', 'merge-base'].includes(c[0])
    && !(c[0] === 'tag' && c[1] === '--list')).map(c => c[0]);
  assert.deepEqual([...new Set(bad)], []);
  assert.ok(fs.existsSync(path.join(dir, 'fake-git')));
});
