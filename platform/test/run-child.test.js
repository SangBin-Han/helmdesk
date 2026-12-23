'use strict';
// AP-135: 비동기 자식 실행기와 그것을 쓰는 읽기 함수. 실행: node --test platform/test/run-child.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { start, createLane } = require('../run-child');
const version = require('../version');
const checkout = require('../checkout');

const node = (code, opts) => [process.execPath, ['-e', code], opts];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok, ms = 15000) => { for (const end = Date.now() + ms; !ok(); await new Promise(r => setTimeout(r, 50))) assert.ok(Date.now() < end, '시간 초과'); };
// 끝내라고 해도 끝나지 않는 가짜 자식. end()를 불러야 끝난다.
function deaf(t) {
  const real = cp.spawn, made = [];
  cp.spawn = () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    p.end = code => { p.emit('exit', code); p.emit('close', code); };
    made.push(p);
    return p;
  };
  t.after(() => { cp.spawn = real; });
  return made;
}

test('종료 코드, 출력, 표준 입력을 그대로 돌려준다', async () => {
  const a = await start(...node('process.stdin.pipe(process.stdout)', { timeout: 20000, input: '한글' })).result;
  assert.deepEqual([a.ok, a.status, a.out, a.timedOut], [true, 0, '한글', false]);
  const b = await start(...node('process.exit(3)', { timeout: 20000 })).result;
  assert.deepEqual([b.ok, b.status, b.timedOut, b.failed], [false, 3, false, false]);
  const c = await start(path.join(os.tmpdir(), 'no-such-program-ap135'), [], { timeout: 20000 }).result;
  assert.deepEqual([c.ok, c.failed, c.timedOut], [false, true, false]);
});

test('시간이 지나면 결과를 바로 주고 자식과 하위 프로세스를 끝낸다', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap135-')), file = path.join(dir, 'pids');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const code = `const k=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit'});
    require('fs').writeFileSync(${JSON.stringify(file)},process.pid+' '+k.pid);setTimeout(()=>{},60000)`;
  const from = Date.now();
  const run = start(...node(code, { timeout: 4000 }));
  const r = await run.result;
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - from < 7000, `${Date.now() - from}ms`);
  await run.exited;
  const pids = fs.readFileSync(file, 'utf8').split(' ').map(Number);
  await until(() => !alive(pids[0]) && (process.platform !== 'win32' || !alive(pids[1])));
  if (process.platform !== 'win32') try { process.kill(pids[1]); } catch { /* 이미 끝났다. */ }
});

test('이미 끝난 자식의 PID에는 종료 명령을 보내지 않는다', async t => {
  const made = deaf(t), run = start('git', [], { timeout: 50 });
  let kills = 0;
  Object.assign(made[0], { pid: 4321, exitCode: 0, kill() { kills++; } });
  made[0].emit('exit', 0); // 하위 프로세스가 출력을 잡고 있어 close는 오지 않는다.
  assert.equal((await run.result).timedOut, true);
  assert.deepEqual([made.length, kills], [1, 0]);
});

test('한 줄에서는 하나씩 실행하고, 끝나지 않는 자식이 있으면 더 띄우지 않는다', async t => {
  const made = deaf(t), lane = createLane();
  const first = lane.run('git', [], { timeout: 50 }), second = lane.run('git', [], { timeout: 50 });
  assert.equal(made.length, 1);
  assert.deepEqual((await Promise.all([first, second])).map(r => r.timedOut), [true, true]);
  for (let i = 0; i < 5; i++) assert.equal((await lane.run('git', [], { timeout: 50 })).timedOut, true);
  assert.equal(made.length, 1, '앞 자식이 끝나기 전에는 새로 띄우지 않는다');
  made[0].end(1);
  await until(() => lane.state().active === 0);
  const next = lane.run('git', [], { timeout: 5000 });
  assert.equal(made.length, 2);
  made[1].end(0);
  assert.equal((await next).ok, true);
});

test('diskInfo와 checkout.inspect는 첫 시간 초과에서 멈추고 옛 값을 새 값처럼 돌려주지 않는다', async () => {
  let calls = 0;
  const hang = async () => { calls++; throw Object.assign(Error('x'), { code: 'GIT_TIMEOUT' }); };
  await assert.rejects(version.diskInfo({ git: true, head: 'a'.repeat(40), configHash: '' }, ['platform/server.js'], os.tmpdir(), hang), { code: 'GIT_TIMEOUT' });
  assert.equal(calls, 1);
  await assert.rejects(checkout.inspect(os.tmpdir(), Date.now(), { run: hang }), { code: 'GIT_TIMEOUT' });
  assert.equal(calls, 2);
});

test('접근 확인: 시간 초과와 실행 실패만 503이고, 실패한 종료와 잘못된 출력에는 status가 없다', async t => {
  const acl = require('../win-acl'), real = cp.spawn, realSync = cp.execFileSync;
  t.after(() => { cp.spawn = real; cp.execFileSync = realSync; });
  const paths = [path.resolve('/a')];
  const answer = (code, out = '') => () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    p.stdin = Object.assign(new EventEmitter(), { end() {} });
    setImmediate(() => { if (out) p.stdout.emit('data', out); p.emit('exit', code); p.emit('close', code); });
    return p;
  };
  cp.spawn = () => { throw Error('EPERM'); };
  await assert.rejects(acl.inspect(paths), { status: 503 });
  for (const fake of [answer(1), answer(0, 'garbage'), answer(0)]) {
    cp.spawn = fake;
    await assert.rejects(acl.inspect(paths), e => e.status === undefined);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  cp.spawn = () => Object.assign(answer(0)(), { on() { return this; } }); // 끝나지 않는 PowerShell
  const slow = assert.rejects(acl.inspect(paths), { status: 503 });
  t.mock.timers.tick(acl.TIMEOUT_MS);
  await slow;
  t.mock.timers.reset();
  // 동기 경로: execFileSync 오류의 status(종료 코드 1)가 HTTP 코드로 쓰이지 않는다.
  cp.execFileSync = () => { throw Object.assign(Error('x'), { status: 1 }); };
  assert.throws(() => acl.inspectSync(paths), e => e.status === undefined);
  cp.execFileSync = () => { throw Object.assign(Error('x'), { status: null, code: 'ETIMEDOUT' }); };
  assert.throws(() => acl.inspectSync(paths), { status: 503 });
});

test('페이지 서버가 불러오는 코드에서 동기 자식 호출은 정해진 자리에만 있다', () => {
  const dir = path.join(__dirname, '..');
  const count = f => (fs.readFileSync(path.join(dir, f), 'utf8').match(/\b(?:spawnSync|execSync|execFileSync)\(/g) || []).length;
  for (const f of ['server.js', 'checkout.js', 'guides.js', 'run-child.js', 'update.js', 'sync.js', 'deploy.js', 'project-team.js']) assert.equal(count(f), 0, f);
  assert.equal(count('version.js'), 1, 'version.js: 요청을 받기 전에 한 번 부르는 runningInfo만');
});
