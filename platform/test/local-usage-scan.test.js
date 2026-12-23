'use strict';
// AP-112: 토큰 기록 읽기가 요청을 막지 않는지, 정해진 폴더만 읽는지 검사한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { usage, scan } = require('../local-usage');
const { isolatedEnv } = require('./helpers/isolated-env');

const date = '2025-01-02';
const line = JSON.stringify({ timestamp: '2025-01-01T15:00:00Z', type: 'assistant',
  message: { usage: { input_tokens: 1, output_tokens: 2 }, content: 'x'.repeat(500) } });
// 줄마다 시각이 달라야 중복으로 빠지지 않는다(1초 간격, 모두 한국 날짜 1월 2일). 한 줄은 3 토큰이다.
const base = Date.parse('2025-01-01T15:00:00Z');
const lines = (n, seed) => Array.from({ length: n }, (_, i) =>
  line.replace('2025-01-01T15:00:00Z', new Date(base + (seed * 100 + i) * 1000).toISOString())).join('\n');
function fakeHome(t, files = 2, perFile = 3) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap112-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (let i = 0; i < files; i++) {
    const dir = path.join(home, '.claude', 'projects', 'p' + (i % 20));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, crypto.randomUUID() + '.jsonl'), lines(perFile, i));
  }
  return home;
}

test('첫 읽기를 기다리지 않고 미확인을 돌려준 뒤 끝나면 합계를 돌려준다', async t => {
  const home = fakeHome(t, 2, 3);
  const u = usage({ home, wait: 0, ttl: 60000, timeout: 60000 });
  const first = await u.snapshot();
  assert.deepEqual(first, { totals: {}, ready: false });
  await u.idle();
  const next = await u.snapshot();
  assert.equal(next.ready, true);
  assert.equal(next.totals.Claude[date], 2 * 3 * 3);
});

test('읽기는 한 번에 하나만 하고 시간 제한을 넘기면 끝내며 직전 결과는 남긴다', async t => {
  const home = fakeHome(t, 1, 2);
  const opts = { home, wait: 0, ttl: 0, timeout: 60000 };
  const u = usage(opts);
  await u.snapshot();
  const running = u.idle();
  await u.snapshot();
  assert.equal(u.idle(), running, '읽는 동안 들어온 요청이 새 읽기를 시작했다');
  await running;
  const good = await u.snapshot(); // ttl 0이므로 새 읽기가 시작된다.
  assert.equal(good.totals.Claude[date], 6);
  await u.idle();
  opts.timeout = 1; // Worker는 1ms 안에 끝나지 않는다.
  const started = Date.now();
  const during = await u.snapshot();
  await u.idle();
  assert.ok(Date.now() - started < 5000, '시간 제한이 Worker를 끝내지 못했다');
  assert.deepEqual(during.totals, good.totals);
  assert.deepEqual((await u.snapshot()).totals, good.totals, '실패한 읽기가 직전 결과를 지웠다');
  await u.idle();

  const empty = usage({ home, wait: 1000, ttl: 60000, timeout: 1 });
  assert.deepEqual(await empty.snapshot(), { totals: {}, ready: false });

  // Worker를 만들 수 없으면(함수는 workerData로 복제되지 않는다) 서버를 멈추지 않고 다음에 다시 시도한다.
  const broken = { home: () => {}, wait: 0, ttl: 0 };
  const b = usage(broken);
  assert.deepEqual(await b.snapshot(), { totals: {}, ready: false });
  await b.idle();
  broken.home = home;
  await b.snapshot();
  await b.idle();
  assert.equal((await b.snapshot()).totals.Claude[date], 6);
  await b.idle();
});

test('읽기는 세 기록 폴더 안에서만 하고 다른 폴더와 링크는 열지 않는다', t => {
  const home = fakeHome(t, 1, 1);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ap112-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const uuid = () => crypto.randomUUID() + '.jsonl';
  const put = (rel, text = lines(1, 7)) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('Documents/' + uuid());
  put('.claude/other/p/' + uuid());
  put('.claude/projects/p/sub/' + uuid());
  put('.claude/projects/p/notes.jsonl');
  put('.codex/sessions/2025/01/02/other.jsonl');
  put('.codex/sessions/2025/01/02/rollout-a.jsonl', '');
  put('.gemini/tmp/x/chats/session-a.json', '');
  put('.gemini/tmp/x/session-b.json', '');
  fs.writeFileSync(path.join(outside, uuid()), lines(1, 9));
  let linked = false;
  try { fs.symlinkSync(outside, path.join(home, '.claude', 'projects', 'link'), 'junction'); linked = true; } catch (e) { if (e.code !== 'EPERM') throw e; }

  const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const roots = ['.claude/projects', '.codex/sessions', '.gemini/tmp'].map(r => norm(path.join(home, r)));
  const touched = [], opened = [];
  const orig = { lstatSync: fs.lstatSync, readdirSync: fs.readdirSync, openSync: fs.openSync };
  fs.lstatSync = (p, ...a) => { touched.push(norm(p)); return orig.lstatSync(p, ...a); };
  fs.readdirSync = (p, ...a) => { touched.push(norm(p)); return orig.readdirSync(p, ...a); };
  fs.openSync = (p, ...a) => { opened.push(norm(p)); return orig.openSync(p, ...a); };
  let result;
  try { result = scan(home); } finally { Object.assign(fs, orig); }

  const inside = p => p === norm(home) || roots.some(r => p === r || p.startsWith(r + '/')) ||
    ['.claude', '.codex', '.gemini'].some(d => p === norm(path.join(home, d)));
  assert.deepEqual([...touched, ...opened].filter(p => !inside(p)), []);
  // 홈 자체는 목록만 읽고, 기록 폴더 바깥의 파일은 하나도 열지 않는다.
  assert.ok(opened.every(p => roots.some(r => p.startsWith(r + '/'))));
  assert.deepEqual(opened.filter(p => /\/(sub|link)\//.test(p) || p.endsWith('/notes.jsonl') || p.endsWith('/other.jsonl') || p.endsWith('/session-b.json')), []);
  assert.equal(opened.filter(p => p.endsWith('.jsonl') && p.includes('/.claude/projects/')).length, 1);
  assert.equal(result.Claude[date], 3);
  if (!linked) t.diagnostic('링크를 만들 수 없어 링크 경우는 건너뛰었다');
});

test('큰 홈을 읽는 동안에도 /api/metrics와 /api/state가 바로 응답한다', async t => {
  const home = fakeHome(t, 600, 20);
  scan(home); // 첫 읽기는 디스크 캐시가 비어 느리다. 서버의 읽기와 같은 조건인 두 번째 읽기 시간을 기준으로 쓴다.
  const started = Date.now();
  scan(home);
  const scanMs = Date.now() - started;
  t.diagnostic(`가짜 홈 읽기 ${scanMs}ms`);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap112-root-'));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const env = isolatedEnv(home, { PATH: root, PORT: String(port), AI_TEAM_ROOT: root, NOTIFY: 'off', SWEEP_MS: '0',
    ORCA_EXE: path.join(root, 'disabled'), SESSIONS_DIR: root + '/empty', ALL_SESSIONS_DIR: root + '/empty', USAGE_WAIT_MS: '0' });
  const child = spawn(process.execPath, [require.resolve('../server')], { env, cwd: root });
  let error = '';
  child.stderr.on('data', d => { error += d; });
  t.after(async () => {
    if (child.exitCode == null && !child.signalCode) { const closed = once(child, 'exit'); child.kill(); await closed; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(Error(error))); });
  const get = async url => {
    const at = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/${url}`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(scanMs * 5 + 10000) });
    assert.equal(res.status, 200);
    return { body: await res.json(), ms: Date.now() - at };
  };
  const claude = m => m.tokens.services.find(r => r.service === 'Claude');

  const [metrics, stateRes] = await Promise.all([get('metrics?date=' + date), get('state')]);
  t.diagnostic(`/api/metrics ${metrics.ms}ms, /api/state ${stateRes.ms}ms`);
  // 수정 전에는 첫 응답이 읽기를 기다려 항상 partial이었다. 기다리지 않으면 읽기가 끝나기 전이라 unknown이다.
  assert.equal(claude(metrics.body).day.state, 'unknown');
  assert.ok(stateRes.ms < 10000, `/api/state ${stateRes.ms}ms`);

  // 뒤에서 읽기가 끝나면 캐시에 남은 미확인 대신 실제 합계가 나온다.
  let day;
  for (const end = Date.now() + scanMs * 5 + 10000; Date.now() < end;) {
    day = claude((await get('metrics?date=' + date)).body).day;
    if (day.state !== 'unknown') break;
    await new Promise(r => setTimeout(r, 200));
  }
  assert.deepEqual(day, { state: 'partial', usage: 600 * 20 * 3, median: null, n: null });
  assert.equal(error, '');
});
