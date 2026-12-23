'use strict';
// AP-135: 페이지 서버가 쓰는 비동기 자식 프로세스 실행기.
// 서버에서 spawnSync를 쓰면 자식이 늦게 시작하거나 끝나지 않을 때 모든 요청이 멈춘다. 라이브 서버에서 5초 제한을 준 git이 17초 넘게 돌아오지 않았다.
// - 결과는 자체 타이머로 돌려준다. 시간이 지나면 자식이 끝나지 않아도 결과를 주고, 자식과 그 하위 프로세스를 끝낸다.
// - 같은 줄(lane)에서는 max개만 실행한다. 자리는 자식이 실제로 끝나야 빈다. 끝나지 않은 자식이 자리를 모두 차지하면 새로 띄우지 않고 바로 시간 초과로 답한다.
const cp = require('child_process');
const path = require('path');

const KILL_FALLBACK_MS = 5000;   // taskkill이 이 시간 안에 끝나지 않으면 자식만 직접 끝낸다
const SLOW_START_MS = 1000;      // spawn() 호출 자체가 이보다 오래 걸리면 서버 출력에 남긴다. 비동기 실행으로도 막지 못하는 멈춤이다
const MAX_BYTES = 8 * 1024 * 1024;
const TASKKILL = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

function killTree(child) {
  // 자식은 끝났고 하위 프로세스만 출력을 잡고 있을 수 있다. 끝난 PID는 다른 프로세스가 다시 쓸 수 있으므로 종료하지 않는다.
  if (child.exitCode != null || child.signalCode != null) return;
  const direct = () => { try { child.kill('SIGKILL'); } catch { /* 이미 끝났다. */ } };
  if (process.platform !== 'win32' || !child.pid) return direct();
  // 부모를 먼저 끝내면 하위 프로세스를 찾지 못한다. 그래서 taskkill /T를 먼저 실행한다.
  const timer = setTimeout(direct, KILL_FALLBACK_MS);
  timer.unref?.();
  try {
    const k = cp.spawn(TASKKILL, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
    k.on('error', direct);
    k.on('close', () => { clearTimeout(timer); direct(); });
  } catch { direct(); }
}

// 한 번 실행한다. 반환: { result, exited }. result는 시간 제한 안에 반드시 끝나고 거부(reject)하지 않는다.
// result: { ok, status, out, err, timedOut, failed, overflow }. failed: 실행하지 못했다. exited: 자식이 실제로 끝나면 이행된다.
function start(bin, args, { timeout, cwd, env, input, maxBytes = MAX_BYTES } = {}) {
  let settle, gone;
  const result = new Promise(r => { settle = r; }), exited = new Promise(r => { gone = r; });
  const base = { ok: false, status: null, out: '', err: '', timedOut: false, failed: false, overflow: false };
  let child;
  const from = Date.now();
  try {
    child = cp.spawn(bin, args, { cwd, env, windowsHide: true, shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  } catch (e) { settle({ ...base, failed: true, err: e.message }); gone(); return { result, exited }; }
  if (Date.now() - from > SLOW_START_MS) console.error(`${path.basename(bin)} 시작 호출이 ${Date.now() - from}ms 걸렸습니다.`);
  const out = [], err = [];
  let size = 0, done = false;
  const text = list => Buffer.concat(list).toString('utf8');
  const finish = extra => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    settle({ ...base, out: text(out), err: text(err).slice(0, 4000), ...extra });
  };
  const stop = extra => {
    finish(extra);
    for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy?.();
    killTree(child);
  };
  const timer = setTimeout(() => stop({ timedOut: true }), timeout);
  const take = list => d => {
    if (done) return;
    const b = Buffer.from(d);
    size += b.length;
    if (size > maxBytes) return stop({ overflow: true });
    list.push(b);
  };
  child.stdout.on('data', take(out));
  child.stderr.on('data', take(err));
  child.on('error', e => { finish({ failed: true, err: e.message }); if (!child.pid) gone(); });
  child.on('exit', () => gone());
  child.on('close', code => { finish({ ok: code === 0, status: code }); gone(); });
  if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  return { result, exited };
}

// 같은 종류의 명령을 max개씩 실행하는 줄. run()의 결과는 start()의 result와 같다.
function createLane(max = 1) {
  let active = 0, stuck = 0;
  const waiting = [];
  const refused = () => ({ ok: false, status: null, out: '', err: '이전 명령이 끝나지 않았습니다.', timedOut: true, failed: false, overflow: false });
  function pump() {
    if (stuck >= max) { for (const w of waiting.splice(0)) w.resolve(refused()); return; }
    while (active < max && waiting.length) {
      const { bin, args, opts, resolve } = waiting.shift();
      active++;
      const { result, exited } = start(bin, args, opts);
      let over = false, held = false;
      result.then(r => {
        if ((r.timedOut || r.overflow) && !over) { held = true; stuck++; }
        resolve(r);
        if (held) pump();
      });
      exited.then(() => { over = true; active--; if (held) stuck--; pump(); });
    }
  }
  return {
    run: (bin, args, opts) => new Promise(resolve => { waiting.push({ bin, args, opts, resolve }); pump(); }),
    state: () => ({ active, stuck, waiting: waiting.length }),
  };
}

// ---- 읽기 전용 git ----
// 시간 제한은 15초다. 요청이 기다리지 않으므로 예전 동기 호출의 5초보다 길게 두어, 바쁜 PC에서 헛된 실패를 줄인다.
const GIT_READ_MS = Number(process.env.GIT_READ_MS) > 0 ? Number(process.env.GIT_READ_MS) : 15000;
const gitLane = createLane();
const timeoutError = () => Object.assign(Error('git이 시간 안에 답하지 않았습니다.'), { code: 'GIT_TIMEOUT' });
// 반환: { ok, status, out }. out은 자르지 않은 원문이다. 시간 초과는 일반 실패와 섞이지 않게 예외(GIT_TIMEOUT)로 알린다.
// --no-optional-locks: 읽기만 하는 호출이 index.lock을 잡지 않게 한다(AP-97).
async function readGit(root, args, { env } = {}) {
  const r = await gitLane.run('git', ['--no-optional-locks', '-C', root, ...args], { timeout: GIT_READ_MS, env });
  if (r.timedOut) throw timeoutError();
  return { ok: r.ok, status: r.status, out: r.out };
}

module.exports = { start, createLane, readGit, GIT_READ_MS };
