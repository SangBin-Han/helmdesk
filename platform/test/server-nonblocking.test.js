'use strict';
// AP-135: git이나 접근 확인이 답하지 않아도 페이지 서버는 바로 답한다. 실행: node --test platform/test/server-nonblocking.test.js
// 임시 설치 폴더에 platform/을 복사해 서버를 띄운다. git은 가짜이고, hang 파일이 있으면 끝나지 않는 실제 프로세스로 바꾼다.
// 비교 측정: node platform/test/server-nonblocking.test.js measure <platform 폴더>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const { randomUUID: uuid } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { isolatedEnv } = require('./helpers/isolated-env');

function boot() {
  const fs = require('fs'), path = require('path'), cp = require('child_process'), { EventEmitter } = require('events');
  const realSpawn = cp.spawn, realSync = cp.spawnSync, realExecFile = cp.execFile, has = f => fs.existsSync(f);
  const sleeper = ['-e', 'setTimeout(()=>{},60000)'];
  let live = 0, most = 0;
  const note = () => { most = Math.max(most, live); fs.writeFileSync('live', live + ' ' + most); };
  const gitAnswer = args => {
    const a = args.slice(args.indexOf('-C') + 2), sub = a.join(' ');
    if (sub === 'rev-parse HEAD') return [0, 'a'.repeat(40) + '\n'];
    if (sub === 'rev-parse --git-dir') return [0, path.resolve('.git') + '\n'];
    if (a[0] === 'symbolic-ref') return [0, 'main\n'];
    if (a[0] === 'rev-list') return [0, '0\n'];
    if (a[0] === 'log') return [0, 'aaaaaaa\n'];
    return [['status', 'diff', 'merge-base', 'tag'].includes(a[0]) ? 0 : 1, ''];
  };
  cp.spawn = (bin, args, opts) => {
    if (/(taskkill|powershell)\.exe$/i.test(bin)) return realSpawn(bin, args, opts);
    if (bin === 'git' && has('hang')) {
      const p = realSpawn(process.execPath, sleeper, opts);
      live++; note(); p.on('exit', () => { live--; note(); });
      return p;
    }
    const p = new EventEmitter(), [code, out] = bin === 'git' ? gitAnswer(args) : [1, ''];
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setImmediate(() => { if (out) p.stdout.emit('data', out); p.emit('close', code); });
    return p;
  };
  cp.spawnSync = (bin, args, opts) => {
    if (bin === 'git' && has('hang')) return realSync(process.execPath, sleeper, opts);
    const [status, stdout] = bin === 'git' ? gitAnswer(args) : [1, ''];
    return { status, stdout, stderr: '' };
  };
  cp.execFile = realExecFile;
  const acl = require(path.resolve('platform/win-acl.js')), inspect = acl.inspect;
  acl.inspect = async (...a) => {
    if (has('acl-timeout')) throw Object.assign(Error('시간 초과'), { status: 503 });
    if (has('acl-deny')) throw Error('거부');
    return inspect(...a);
  };
  acl.inspectSync = () => { throw Error('서버에서 동기 접근 확인을 불렀다'); };
  require(path.resolve('platform/server.js'));
}

async function lab(source) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap135-lab-')));
  const root = path.join(base, 'install'), home = path.join(base, 'home');
  const write = (f, v) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), typeof v === 'string' ? v : JSON.stringify(v)); };
  // 임시 폴더가 다른 계정의 권한을 물려주는 PC가 있다. 홈 폴더 확인(win-acl.js)을 통과하도록 보호된 권한으로 만든다.
  if (process.platform === 'win32') require('../win-acl').inspectSync([base], { create: [home] });
  else fs.mkdirSync(home, { mode: 0o700 });
  for (const d of ['.git', 'platform', 'runs', 'reports', 'decisions']) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of fs.readdirSync(source).filter(x => /\.(js|html)$/.test(x)).concat('integrations')) fs.cpSync(path.join(source, f), path.join(root, 'platform', f), { recursive: true });
  write('CHANGELOG.md', '## [1.2.3] - 2026-01-01\n');
  write('projects.md', '| 프로젝트 | 작업 목록 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n| demo | `ledger/demo.md` | sample | | | 개발 |\n');
  write('ledger/demo.md', '## MC-1 예시\n- 상태: 진행 중\n');
  write('standards/demo/dev.md', '# 기준\n');
  write('harness/dev-lead.md', '# 규칙\n');
  write('settings/device.json', { mode: 'local' });
  write('settings/integrations.json', { code: 'none', mail: 'none', chat: 'none', docs: 'none' });
  write('platform/config.json', { agents: { pm: 'claude', worker: 'claude', orchestrator: 'claude', collector: 'claude' } });
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  let logs = '';
  const child = spawn(process.execPath, ['-e', '(' + boot + ')()'], { cwd: root, env: isolatedEnv(home, { PATH: base, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(),
    PORT: String(port), NOTIFY: 'off', SWEEP_MS: '0', COLLECT_AT: 'off', COMPACT_AT: 'off', AUTO_RESTART_MS: '500', GIT_READ_MS: '1500', ORCA_EXE: 'none', GH_EXE: 'none' }) });
  child.stdout.on('data', d => { logs += d; }); child.stderr.on('data', d => { logs += d; });
  const ask = (method, url, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const from = performance.now();
    const req = http.request({ host: '127.0.0.1', port, path: url, method, agent: false, headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers } }, res => {
      let d = ''; res.setEncoding('utf8').on('data', c => { d += c; }).on('end', () => { let v = d; try { v = JSON.parse(d); } catch { /* HTML */ } resolve({ code: res.statusCode, v, ms: performance.now() - from }); });
    });
    req.on('error', reject); req.end(body && JSON.stringify(body));
  });
  const origin = 'http://127.0.0.1:' + port;
  const post = (url, body, headers) => ask('POST', url, { body, headers: { 'X-Decision-Page': '1', Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', ...headers } });
  const until = async (ok, ms = 60000) => { for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 100))) { let v; try { v = await ok(); } catch { /* 아직 켜지지 않았다. */ } if (v) return v; if (Date.now() > end) throw Error('시간 초과\n' + logs); } };
  const flag = (name, on) => (on ? fs.writeFileSync(path.join(root, name), '') : fs.rmSync(path.join(root, name), { force: true }));
  let session = null;
  const ws = (action, body, extra) => post('/api/workspaces/' + action, body, session ? { 'X-Workspace': session.doc, 'X-Access': session.secret, 'X-Generation': String(session.generation), 'X-Run': session.run, 'X-Recovery': session.recovery, ...extra } : {});
  // 첫 화면을 열고 설치 공간으로 전환한다. status가 200으로 답할 기록이 생긴다.
  const seed = async () => /"seed":"([0-9a-f-]{36})"/.exec((await ask('GET', '/', { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } })).v)[1];
  async function connect() {
    const b = await ws('bootstrap', { seed: await seed() });
    assert.equal(b.code, 200, JSON.stringify(b.v));
    session = b.v;
    const p = await ws('preview', { version: session.menu.version, input: { op: 'select', id: 'installation', root: '', name: '' } });
    assert.equal(p.code, 200, JSON.stringify(p.v));
    const request = uuid(), next = uuid(), first = session.generation;
    const r = await ws('switch', { ticket: p.v.ticket, request, next, version: session.menu.version, target: 'installation' });
    assert.equal(r.v.state, 'committed', JSON.stringify(r.v));
    session = { ...session, secret: next, generation: r.v.generation, run: r.v.run };
    return () => ws('status', { request, start: first });
  }
  await until(async () => (await ask('GET', '/api/load')).code === 200);
  return { root, write, ask, post, ws, until, flag, seed, connect, logs: () => logs, forget: () => { const s = session; session = null; return () => { session = s; }; },
    live: () => fs.readFileSync(path.join(root, 'live'), 'utf8').split(' ').map(Number),
    async close() { if (child.exitCode === null && !child.signalCode) { const end = once(child, 'exit'); child.kill(); await end; } fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } };
}
// git이 멈춘 동안 두 조회를 되풀이해 응답 시간을 잰다.
async function sample(h, status, ms) {
  const out = { version: [], status: [] };
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 150)))
    await Promise.all([h.ask('GET', '/api/version').then(r => out.version.push(r)), status().then(r => out.status.push(r))]);
  return out;
}
const worst = list => Math.round(Math.max(...list.map(r => r.ms)));
const LIMIT_MS = 1400; // git 시간 제한(1500ms)보다 짧다. 요청이 git을 기다리면 넘는다.

if (process.argv[2] === 'measure') (async () => {
  const h = await lab(path.resolve(process.argv[3]));
  try {
    const status = await h.connect();
    const calm = await sample(h, status, 4000);
    h.flag('hang', true);
    const hung = await sample(h, status, 20000);
    const row = s => ({ n: s.version.length, versionMaxMs: worst(s.version), statusMaxMs: worst(s.status) });
    console.log(JSON.stringify({ calm: row(calm), hung: row(hung) }));
  } finally { await h.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
else {
  const test = require('node:test');
  test('git이 답하지 않아도 바로 답하고, 쌓이지 않고, 시간 초과를 알리고, 옛 값으로 행동하지 않는다', async t => {
    const h = await lab(path.join(__dirname, '..'));
    t.after(() => h.close());
    const status = await h.connect();
    const before = await h.until(async () => { const { v } = await h.ask('GET', '/api/version'); return v.disk.known && v.auto.state === 'idle' && v; });
    assert.equal(before.disk.version, '1.2.3');
    assert.deepEqual(before.checkout, []);

    h.flag('hang', true);
    await h.until(async () => (await h.ask('GET', '/api/version')).v.checkout.length);
    const s = await sample(h, status, 5000);
    assert.ok(s.version.every(r => r.code === 200) && s.status.every(r => r.code === 200 && r.v.state === 'committed'));
    assert.ok(worst(s.version) < LIMIT_MS && worst(s.status) < LIMIT_MS, `${worst(s.version)} ${worst(s.status)}`);
    assert.equal(h.live()[1], 1, '동시에 실행한 git은 하나다');
    const v = s.version.at(-1).v;
    assert.match(v.checkout[0], /git이 답하지 않아 .*마지막 확인: \d/);
    assert.equal(v.disk.commit, before.disk.commit, '마지막 값을 남긴다');
    assert.equal(v.checkedAt && v.checkedAt >= before.checkedAt, true);
    // 자동 재시작은 옛 "안전"이나 "필요 없음"을 쓰지 않는다.
    assert.equal(v.auto.state, 'waiting');
    assert.match(v.auto.reasons[0], /git이 답하지 않아/);
    // 화면 확인: 모르는 줄이 있으면 완료 처리를 거절한다.
    h.write('ledger/demo.md', '## MC-1 예시\n- 상태: 진행 중\n- 화면 확인: 첫 화면 (커밋 1234567)\n');
    const done = await h.post('/api/screen-check/done', {});
    assert.equal(done.code, 503, JSON.stringify(done.v));
    assert.equal(fs.existsSync(path.join(h.root, 'runs/MC-1/user-done.md')), false);
    // 역할 지침 목록도 기다리지 않는다.
    const guides = await h.ask('GET', '/api/guides?project=demo');
    assert.equal(guides.code, 200, JSON.stringify(guides.v));
    assert.ok(guides.ms < LIMIT_MS, String(guides.ms));
    assert.match(JSON.stringify(guides.v), /변경 이력을 읽는 중입니다/);
    // 설정은 git과 관계없이 바로 바뀐다.
    assert.equal((await h.post('/api/auto-restart', { mode: 'off' })).code, 200);
    assert.equal((await h.ask('GET', '/api/version')).v.auto.mode, 'off');
    assert.equal((await h.post('/api/auto-restart', { mode: 'on' })).code, 200);

    h.flag('hang', false);
    await h.until(async () => { const r = (await h.ask('GET', '/api/version')).v; return !r.checkout.length && r.auto.state === 'idle'; });
    await h.until(async () => (await h.ask('GET', '/api/state')).v.screenChecks?.items.length === 1);
    assert.equal((await h.post('/api/screen-check/done', {})).code, 200);
    assert.equal(fs.existsSync(path.join(h.root, 'runs/MC-1/user-done.md')), true);
  });

  test('접근 확인이 시간을 넘기면 503, 실제 거부는 409이고 어느 쪽도 자료를 주지 않는다', { skip: process.platform !== 'win32' && 'Windows 전용' }, async t => {
    const h = await lab(path.join(__dirname, '..'));
    t.after(() => h.close());
    await h.connect();
    const data = { method: 'GET', route: 'version', query: {}, body: null };
    const write = { method: 'POST', route: 'screen-check/done', query: {}, body: {} };
    const select = { version: 'x', input: { op: 'select', id: 'installation', root: '', name: '' } };
    assert.equal((await h.ws('data', data, { 'X-Write': '0' })).code, 200);
    for (const [name, code] of [['acl-timeout', 503], ['acl-deny', 409]]) {
      h.flag(name, true);
      for (const r of [await h.ws('list', {}), await h.ws('data', data, { 'X-Write': '0' }), await h.ws('data', write, { 'X-Write': '1' })]) {
        assert.equal(r.code, code, name);
        assert.deepEqual(Object.keys(r.v), ['error']);
      }
      assert.equal((await h.ws('preview', select)).code, 409, 'preview는 지금 shell이 다시 시도하는 409로 둔다');
      assert.equal((await h.ask('GET', '/api/state?workspaces=1')).code, code);
      h.flag(name, false);
      assert.equal((await h.ws('list', {})).code, 200, '확인되면 같은 세션으로 다시 읽는다');
    }
    // 이름 저장: 동기 확인 없이 저장하고, 확인하지 못하면 저장하지 않는다.
    const rename = async (name, before) => {
      const { v } = await h.ws('list', {});
      const p = await h.ws('preview', { version: v.version, input: { op: 'edit', id: 'installation', root: h.root, name } });
      assert.equal(p.code, 200, JSON.stringify(p.v));
      before?.();
      return h.ws('apply', { ticket: p.v.ticket });
    };
    const saved = await rename('새 이름');
    assert.equal(saved.code, 200, JSON.stringify(saved.v));
    assert.equal(saved.v.rows[0].name, '새 이름');
    assert.equal((await rename('저장 안 됨', () => h.flag('acl-timeout', true))).code, 503);
    h.flag('acl-timeout', false);
    assert.equal((await h.ws('list', {})).v.rows[0].name, '새 이름');
    // 첫 연결: 503 뒤에는 같은 seed로 다시 시도할 수 있고, 거부된 seed와 이미 쓴 seed는 쓸 수 없다.
    const back = h.forget(), one = await h.seed(), two = await h.seed();
    h.flag('acl-timeout', true);
    assert.equal((await h.ws('bootstrap', { seed: one })).code, 503);
    h.flag('acl-timeout', false);
    assert.equal((await h.ws('bootstrap', { seed: one })).code, 200);
    assert.equal((await h.ws('bootstrap', { seed: one })).code, 403);
    h.flag('acl-deny', true);
    assert.equal((await h.ws('bootstrap', { seed: two })).code, 409);
    h.flag('acl-deny', false);
    assert.equal((await h.ws('bootstrap', { seed: two })).code, 403);
    back();
  });
}
