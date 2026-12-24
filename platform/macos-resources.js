'use strict';
const { execFile } = require('node:child_process');

// 오류 객체에는 실행 인자와 출력이 들어갈 수 있어 호출자에게 넘기지 않는다.
function read(file, args) {
  return new Promise(resolve => {
    const env = file === '/bin/ps' ? { LC_ALL: 'C' } : process.env;
    execFile(file, args, { env, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? null : out));
  });
}

function seconds(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):([0-5]\d(?:\.\d+)?)$/.exec(text);
  if (!m || (m[2] && Number(m[3]) >= 60) || (m[1] && !m[2])) return null;
  const n = (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + +m[3] * 60 + +m[4];
  return Number.isFinite(n) ? n : null;
}

const start = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}`;
const rowPattern = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(${start})\s+(.+?)\s*$`);
const argPattern = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(${start})\s+(\S+)\s+(.+)$`);
const marker = /\bORCA_TERMINAL_HANDLE='(term_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})'/g;

async function processes(agents, uid, run) {
  const raw = await run('/bin/ps', ['-axo', 'pid=,ppid=,uid=,tty=,rss=,time=,lstart=,ucomm=']);
  if (!raw) return null;
  const rows = new Map(), candidates = new Set();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const m = rowPattern.exec(line);
    if (!m || rows.has(+m[1])) return null;
    const [, pid, parent, user, tty, rss, time, started, name] = m;
    rows.set(+pid, { pid: +pid, parent: +parent, started, name, cpu: seconds(time),
      rss: /^\d+$/.test(rss) && Number.isSafeInteger(+rss) ? +rss : null });
    if (+user === uid && tty !== '??' && agents.has(name)) {
      // 두 번째 조회에서 표식이 사라지거나 여러 개여도 세션 경계는 남긴다.
      rows.get(+pid).agentCandidate = true;
      candidates.add(+pid);
    }
  }
  if (!rows.size) return null;
  if (candidates.size) {
    // 전체 프로세스의 명령줄이나 환경을 읽지 않는다. 두 조회 사이에 바뀐 PID도 제외한다.
    const args = await run('/bin/ps', ['-ww', '-p', [...candidates].join(','), '-o', 'pid=,uid=,lstart=,ucomm=,args=']);
    if (!args) return null;
    for (const line of args.split('\n')) {
      const m = argPattern.exec(line.slice(0, 2048));
      if (!m || !candidates.has(+m[1]) || +m[2] !== uid) continue;
      const row = rows.get(+m[1]);
      if (row.started !== m[3] || row.name !== m[4]) continue;
      const ids = new Set(Array.from(m[5].matchAll(marker), x => x[1]));
      if (ids.size === 1) row.handle = [...ids][0];
    }
  }
  return rows;
}

async function localHandles(orca, run) {
  const raw = await run(orca, ['terminal', 'list', '--environment', 'local', '--json']);
  const response = JSON.parse(raw);
  const list = response?.result?.terminals;
  if (response?.ok === false || !Array.isArray(list)) return null;
  return new Set(list.filter(t => t.executionHostId === 'local' && t.connected === true && !t.orphaned).map(t => t.handle));
}

function identify(rows, live, workers, { orchestrator, pms, byCtx }) {
  const roles = new Map(), roots = new Map(), matched = new Set();
  const register = (handle, info) => {
    if (live.has(handle)) roles.set(handle, roles.has(handle) ? null : info);
  };
  register(orchestrator, { role: 'orchestrator', label: 'CoS' });
  for (const [project, handle] of Object.entries(pms)) {
    if (/^[a-z0-9-]{1,40}$/.test(project)) register(handle, { role: 'pm', label: 'PM ' + project, project });
  }
  for (const [ctx, w] of workers || []) {
    if (w.disputed) {
      // 앞뒤 어느 순서로 다른 배정이 등록되더라도 분쟁 터미널은 소유자를 확정하지 않는다.
      for (const handle of w.disputed) register(handle, null);
      continue;
    }
    if (typeof ctx !== 'string' || !/^ctx_[0-9a-f]{1,64}$/.test(ctx)) {
      // 배정 ID를 검증할 수 없어도 같은 터미널을 주장한 다른 워커의 단독 소유로 보지 않는다.
      register(w.terminal, null);
      continue;
    }
    const entry = byCtx[ctx];
    if (entry?.conflict) {
      register(w.terminal, { role: 'worker', label: '워커 (작업 배정 충돌)', ctx, ledger: 'conflict', orcaDone: w.done });
      continue;
    }
    const hit = entry && /^[A-Z]{1,6}-\d{1,4}$/.test(entry.task) && /^[a-z0-9-]{1,40}$/.test(entry.project) ? entry : null;
    const ledger = !hit ? 'missing' : hit.ended ? 'ended' : 'ok';
    const label = hit ? hit.task + (hit.ended ? ' (장부: 끝남)' : '') : '워커 (장부 갱신 필요)';
    register(w.terminal, { role: 'worker', label, ctx, ledger, orcaDone: w.done,
      task: ledger === 'ok' ? hit.task : '', project: hit?.project || '' });
  }
  // 같은 핸들을 물려받은 하위 에이전트는 세션을 새로 만들지 않는다.
  const top = new Map();
  for (const row of rows.values()) {
    if (!row.handle) continue;
    const seen = new Set([row.pid]);
    let p = rows.get(row.parent);
    while (p && p.pid && !seen.has(p.pid) && p.handle !== row.handle) {
      seen.add(p.pid);
      p = rows.get(p.parent);
    }
    if (p?.pid) continue;
    top.set(row.handle, top.has(row.handle) ? null : row);
  }
  for (const [handle, row] of top) {
    const info = roles.get(handle);
    if (!row || !info) continue;
    roots.set(row.pid, info);
    matched.add(handle);
  }
  const incomplete = !workers || [...workers.values()].some(w => w.disputed)
    || matched.size !== roles.size || [...top.keys()].some(h => !roles.has(h));
  return { roots, incomplete };
}

function aggregate(rows, roots, previous, at, cores) {
  const children = new Map(), owned = new Set(), sessions = [], sample = new Map();
  let unresolved = false;
  for (const row of rows.values()) {
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row.pid);
  }
  const dt = previous ? (at - previous.at) / 1000 : 0;
  for (const [pid, info] of roots) {
    const root = rows.get(pid);
    const identity = [pid, root.started, root.handle, info.ctx || ''].join('/');
    const stack = [pid];
    let cpu = 0, rss = 0, procs = 0, delta = 0, comparable = false;
    while (stack.length) {
      const id = stack.pop();
      const row = rows.get(id);
      if (id !== pid && row.agentCandidate && !row.handle) {
        unresolved = true;
        continue;
      }
      // 중첩 터미널은 배정이 불확실해도 상위 세션에 포함하지 않는다.
      if (owned.has(id) || (id !== pid && (roots.has(id) || (row.handle && row.handle !== root.handle)))) continue;
      owned.add(id);
      procs++;
      cpu = cpu == null || row.cpu == null ? null : cpu + row.cpu;
      rss = rss == null || row.rss == null ? null : rss + row.rss;
      for (const child of children.get(id) || []) stack.push(child);
      // 터미널은 확인했지만 작업이 충돌한 표본은 다음 작업의 CPU 기준으로 쓰지 않는다.
      if (info.ledger === 'conflict') continue;
      const before = previous?.sample.get(id);
      if (before?.identity === identity && before.started === row.started && before.cpu != null && row.cpu != null && row.cpu >= before.cpu) {
        if (id === pid) comparable = true;
        delta += row.cpu - before.cpu;
      }
      sample.set(id, { identity, started: row.started, cpu: row.cpu });
    }
    sessions.push({ pid, task: '', project: '', ctx: '', ledger: '', orcaDone: null, ...info,
      cpuSec: cpu == null ? null : Math.round(cpu), memMB: rss == null ? null : Math.round(rss / 1024), procs,
      cpuPct: comparable && cpu != null && dt > 0 && cores > 0 ? Math.round(delta / dt / cores * 1000) / 10 : null });
  }
  sessions.sort((a, b) => (b.cpuPct ?? -1) - (a.cpuPct ?? -1) || (b.memMB ?? -1) - (a.memMB ?? -1));
  return { sessions, sample, unresolved };
}

async function collect(options, run = read, uid = process.getuid()) {
  const { agents, orca, workers, previous, cores } = options;
  const [rows, live, assignments] = await Promise.all([
    processes(new Set(Object.values(agents)), uid, run), Object.hasOwn(options, 'live') ? options.live : localHandles(orca, run), workers(),
  ]);
  if (!rows || !live) return null;
  const { roots, incomplete } = identify(rows, live, assignments, options);
  const result = aggregate(rows, roots, previous, options.at, cores);
  const warnings = [];
  if (incomplete || result.unresolved) warnings.push('일부 Orca 세션의 연결이나 배정을 확인하지 못했습니다. 확인한 세션만 표시합니다.');
  if (result.sessions.some(x => x.ledger === 'conflict')) warnings.push('같은 워커가 여러 작업에 배정되어 해당 워커의 작업명을 표시하지 않습니다.');
  if (warnings.length) result.warning = warnings.join(' ');
  return result;
}

module.exports = { collect, seconds, aggregate, identify };
