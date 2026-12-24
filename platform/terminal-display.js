'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHmac } = require('node:crypto');
const states = ['active', 'reclaimable', 'retained', 'release_pending', 'release_unknown'];
// AP-77: Orca는 하이픈 없는 32자리 핸들도 쓴다(예: 다른 작업의 워커 터미널).
const address = /^term_(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32})$/;
const text = s => typeof s === 'string' && !!s.trim();
const BLOCKED_MS = 2 * 60000; // AP-78: stalled.js STALL_DEFAULTS.blockedMin(2분)과 같은 값
function requireProof(ok) { if (!ok) throw Error('Incomplete assignment'); }
function unique(rows, field) {
  const map = new Map(rows.map(row => [row[field], row]));
  requireProof(map.size === rows.length && rows.every(row => text(row[field])));
  return map;
}

// Only compare the current ledgers. An archived dispatch is never a live claim.
function books(root) {
  const dir = path.join(root, 'ledger');
  return JSON.stringify([fs.readFileSync(path.join(root, 'projects.md'), 'utf8'),
    fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f =>
      [f.slice(0, -3), fs.readFileSync(path.join(dir, f), 'utf8')])]);
}

function ownership({ registry, ledgers }, workerCtxs) {
  const managers = new Map(), projects = new Set(), tasks = new Set(), owners = new Map();
  for (const line of registry.split(/\r?\n/)) {
    const handles = line.match(/term_[a-f0-9-]+/g) || [];
    const cells = line.split('|').map(c => c.trim());
    const project = cells[1];
    if (line.startsWith('오케스트레이터 터미널:')) {
      requireProof(handles.length === 1 && !managers.has(handles[0]) && !projects.has(''));
      projects.add('');
      managers.set(handles[0], '');
    } else if (/^[a-z0-9-]{1,41}$/.test(project || '')) {
      requireProof(!projects.has(project));
      projects.add(project);
      if (!handles.length) continue;
      requireProof(handles.length === 1 && !managers.has(handles[0]) &&
        cells[4]?.replaceAll('\x60', '') === handles[0]);
      managers.set(handles[0], cells[5] === '실행 중' ? project : null);
    } else requireProof(!handles.length);
  }
  // AP-77: 장부의 `- 워커:` 칸에는 pm.md가 요구하는 이력 메모가 붙는다(`없음 (ctx_… 끝남)`, `병합 ctx_… (… ctx_… 끝남)`).
  // 서버와 같은 workerCtxs로 읽고, 끝난 ctx는 이력으로 버린다. 한 작업이나 한 ctx가 이상하면 그것만 빼고,
  // 다른 작업과 프로젝트의 결과는 남긴다. 어느 작업의 것인지 하나로 정해지지 않는 ctx는 어떤 작업에도 붙이지 않는다.
  const disputed = new Map(), byTask = new Map();
  const dispute = (ctx, project) => disputed.set(ctx, (disputed.get(ctx) || new Set()).add(project));
  for (const [project, raw] of ledgers) {
    const [header, ...blocks] = raw.split(/^##[ \t]+/m);
    if (/^-\s*(?:워커|팀장)\s*:/m.test(header)) for (const ctx of header.match(/ctx_[a-f0-9]+/g) || []) dispute(ctx, project);
    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const rows = name => lines.filter(l => l.startsWith('- ') && l.split(':')[0].slice(2).trim() === name);
      const task = /^([A-Z]{1,6}-\d{1,4})[ \t]+\S/.exec(block)?.[1];
      const status = rows('상태').length === 1 ? rows('상태')[0].slice(5).trim() : '';
      const malformed = !task || !status || ['상태', '워커', '팀장'].some(name => rows(name).length > 1 ||
        rows(name).some(l => !l.startsWith('- ' + name + ':'))) ||
        lines.some(line => /^\s*-\s*(?:워커|팀장|상태)\s*[:：]/.test(line) && !/^- (?:워커|팀장|상태):/.test(line));
      if (malformed || tasks.has(task)) {
        for (const ctx of block.match(/ctx_[a-f0-9]+/g) || []) dispute(ctx, project);
        for (const ctx of byTask.get(task) || []) dispute(ctx, project);
        if (task) tasks.add(task);
        continue;
      }
      tasks.add(task);
      byTask.set(task, block.match(/ctx_[a-f0-9]+/g) || []);
      for (const name of ['워커', '팀장']) {
        const [line] = rows(name);
        if (!line) continue;
        for (const { ctx, ended } of workerCtxs(line.slice(name.length + 3))) {
          if (ended) continue;
          const prev = owners.get(ctx), lead = name === '팀장';
          // 같은 프로젝트에서 한 워커가 여러 작업을 맡으면(병합 워커 등) 후보 작업으로 모으고, 작업은 Orca 제목으로 고른다.
          if (prev && prev.project === project && prev.lead === lead) {
            if (!prev.tasks.some(t => t.task === task)) prev.tasks.push({ task, status });
            continue;
          }
          if (prev) {
            dispute(ctx, prev.project);
            dispute(ctx, project);
          }
          owners.set(ctx, { project, ended: false, lead, tasks: [{ task, status }] });
        }
      }
    }
  }
  for (const ctx of disputed.keys()) owners.delete(ctx);
  return { managers, owners, disputed, ledgers, projects };
}

// AP-77: Orca의 agent.prompt는 처음 지시가 아니라 마지막 입력이다. 긴 지시문, 짧은 `brief --dispatch ctx_…`,
// Orca 메일 알림(`check --terminal term_…`)이 올 수 있다. 글에 나온 식별 값은 모두 이 워커의 값과 같아야 하고,
// 적어도 하나는 있어야 한다.
// AP-82: 제목과 대화 이름에 장부가 이 ctx에 준 작업 번호가 하나 이상 있으면 맞는다. 제목의 다른 번호(`(AP-77 follow-up)`)는 보지 않는다.
// 맞으면 장부에서 이 ctx가 맡은 진행 중 작업마다 줄을 하나씩 낸다(작업 두 개를 함께 맡은 워커).
const FLAGS = { from: 'address', terminal: 'address', 'dispatch-id': 'dispatchId', dispatch: 'dispatchId', 'task-id': 'taskId', run: 'runId' };
function matches(a, w, tasks) {
  const prompt = String(a.prompt || '');
  const pre = prompt.split('=== TASK ===')[0];
  const ids = [a.taskTitle, a.conversationName, /^=== TASK ===\s*#*\s*(\S+)/m.exec(prompt)?.[1]]
    .flatMap(s => String(s || '').match(/[A-Z]{1,6}-\d{1,4}/g) || []);
  if (!ids.some(id => tasks.includes(id))) return false;
  if (['taskId', 'dispatchId', 'runId'].some(k => Object.hasOwn(a, k) && a[k] !== w[k])) return false;
  const own = { address: a.address, dispatchId: w.dispatchId, taskId: w.taskId, runId: w.runId };
  let seen = false;
  for (const [key, field] of Object.entries(FLAGS)) {
    const pattern = new RegExp('--' + key + '(?![\\w-])\\s*=?\\s*([\\w-]*)', 'g');
    for (const m of prompt.matchAll(pattern)) {
      if (m[1] !== own[field]) return false;
      if (pre.includes(m[0])) seen = true;
    }
  }
  return seen && [...pre.matchAll(/Your task ID is:\s*(\S*)/g)].every(m => m[1] === w.taskId);
}

function createDisplay({ root, orca, workerCtxs, stopReason }) {
  const salt = randomBytes(32);
  const digest = values => createHmac('sha256', salt).update(JSON.stringify(values)).digest('hex');
  // Retain only keyed fingerprints, never agent text or a positive display cache.
  const formerWorkers = new Set();
  let generation = 0;

  async function query(args, key, limit, allowed) {
    requireProof(allowed());
    const r = await orca([...args, '--limit', String(limit), '--json'], 4000);
    requireProof(r.ok);
    const response = JSON.parse(r.out), p = response.result, list = p[key];
    requireProof(response.ok === true && Array.isArray(list) && list.length < limit &&
      (p.truncated === undefined || p.truncated === false) && !p.nextCursor && !p.hasMore && !p.page?.hasMore && !p.page?.nextCursor && !p.page?.truncated);
    if (key === 'workers') {
      requireProof(p.scope?.source === 'all' && p.page?.total === list.length && p.page.limit === limit &&
        p.page.hasMore === false && (p.totalCount === undefined || p.totalCount === list.length));
    } else {
      requireProof(p.totalCount === list.length && p.truncated === false &&
        Array.isArray(p.hostScope?.hostIds) && p.hostScope.hostIds.includes('local') &&
        Array.isArray(p.hostScope.omittedHostIds) && !p.hostScope.omittedHostIds.length);
    }
    return list;
  }

  async function sample(book, allowed, inventory) {
    const [tabs, trees, ...pages] = await Promise.all([
      query(['terminal', 'list'], 'terminals', 500, allowed), query(['worktree', 'ps'], 'worktrees', 500, allowed),
      ...states.map(st => query(['orchestration', 'worker-list', '--terminal-state', st, '--full'], 'workers', 100, allowed)),
    ]);
    const byHandle = unique(tabs, 'handle');
    const all = trees.flatMap(t => t.agents.map(a => ({ ...a, tree: t.worktreeId, host: t.hostId })));
    // AP-77: Orca는 터미널이 없는 지난 에이전트 기록도 돌려준다. 주소와 hasLivePty가 둘 다 없으면 살아 있지 않은 기록이다.
    const agents = all.filter(a => !(a.address === undefined && a.hasLivePty === undefined));
    requireProof(agents.every(a => typeof a.hasLivePty === 'boolean'));
    requireProof(tabs.every(t => address.test(t.handle) && text(t.worktreeId)));
    const live = agents.filter(a => a.hasLivePty === true);
    unique(agents, 'address');
    unique(live, 'orcaSessionId');
    unique(tabs.filter(t => t.connected === true && t.orphaned === false), 'incarnationId');
    unique(tabs.filter(t => t.tabId != null || t.leafId != null).map(t => {
      requireProof(text(t.tabId) && text(t.leafId));
      return { pane: t.tabId + ':' + t.leafId };
    }), 'pane');
    const claims = pages.flatMap((rows, i) => rows.map(w => {
      requireProof(w.terminalState === states[i] && address.test(w.agentTerminalHandle) &&
        /^ctx_[a-f0-9]{12}$/.test(w.dispatchId) && /^task_[\w]+$/.test(w.taskId) && text(w.runId) &&
        w.projection?.host?.kind === 'local' && w.projection.host.id === 'local' &&
        ['taskId', 'dispatchId', 'runId'].every(k => !Object.hasOwn(w.projection, k) || w.projection[k] === w[k]) &&
        (!Object.hasOwn(w, 'terminal') || w.terminal === w.agentTerminalHandle) &&
        text(w.workerState) && text(w.dispatchStatus) &&
        (!w.resource || (w.resource.terminalHandle === w.agentTerminalHandle && w.resource.ownerDispatchId === w.dispatchId)));
      return w;
    }));
    const workers = unique(claims, 'agentTerminalHandle');
    unique(claims, 'dispatchId');
    unique(claims.map(w => ({ pair: JSON.stringify([w.taskId, w.runId]) })), 'pair');
    const rows = [];
    const assigned = new Set();
    for (const a of live) {
      const h = a.address, tab = byHandle.get(h), w = workers.get(h);
      if (w || /^You are (?:working inside Orca|a worker started)/.test(a.prompt)) {
        formerWorkers.add(digest(['session', a.orcaSessionId]));
        if (tab?.incarnationId) formerWorkers.add(digest(['pane', tab.incarnationId, h]));
      }
      if (!address.test(h) || !tab || !text(tab.incarnationId) || tab.connected !== true ||
          tab.orphaned !== false || tab.executionHostId !== 'local' || a.host !== 'local' ||
          !text(a.tree) || a.tree !== tab.worktreeId || (a.paneKey != null && (!tab.tabId || a.paneKey !== tab.tabId + ':' + tab.leafId)) ||
          // AP-82: PM과 CoS는 응답을 마치면 Orca 상태가 `done`이다. 워커에는 지금처럼 `done`을 받지 않는다.
          // AP-78(D293 세부 항목 4): 워커의 `blocked`(권한 확인 창에서 기다림)도 받는다. 버리면 멈춘 워커 목록에 나오지 않는다.
          !['working', 'idle', 'waiting', ...(w ? ['blocked'] : ['done'])].includes(a.state)) continue;
      let role, project, tasks = [''];
      if (w) {
        const owner = book.owners.get(w.dispatchId);
        const open = owner?.tasks.filter(t => t.status === '진행 중').map(t => t.task) || [];
        if (!owner || !open.length || !matches(a, w, open) || !book.projects.has(owner.project) || owner.ended || book.managers.has(h) ||
            w.terminalState !== 'active' || w.workerState !== 'ready' || w.dispatchStatus !== 'dispatched' ||
            w.projection.role !== 'worker' || w.projection.liveness?.verdict !== 'live' ||
            w.resource?.ownershipState !== 'owned' || w.resource.releaseState !== 'not_requested' ||
            w.resource.worktreeId !== a.tree) continue;
        assigned.add(w.dispatchId);
        if (owner.lead) continue;
        role = 'worker';
        project = owner.project;
        tasks = open;
      } else {
        // AP-82: Orca의 prompt는 마지막 입력(`You have 1 orchestration message…`)이고 PM의 제목은 비어 있다.
        // 그래서 글 내용은 보지 않는다. projects.md에 등록된 터미널이고, Orca 워커 기록·디스패치 값이 없고,
        // 이 서버가 워커로 본 적 없는 세션과 창일 때만 PM(또는 CoS) 줄이다.
        project = book.managers.get(h);
        if (project == null || formerWorkers.has(digest(['session', a.orcaSessionId])) ||
            formerWorkers.has(digest(['pane', tab.incarnationId, h])) ||
            ['dispatchId', 'taskId', 'runId'].some(k => Object.hasOwn(a, k))) continue;
        role = project ? 'pm' : 'orchestrator';
        if (project && !book.ledgers.some(([name]) => name === project)) continue;
      }
      const since = Number.isSafeInteger(a.stateStartedAt) && a.stateStartedAt > 0 ? a.stateStartedAt : null;
      for (const task of tasks) {
        const id = digest([role, project, task, h, a.orcaSessionId, tab.incarnationId, a.tree, tab.tabId, tab.leafId,
          w?.dispatchId, w?.runId, w?.taskId]);
        rows.push({ role, project, task, state: a.state, since, registered: true, id, h, dispatch: w?.dispatchId });
      }
    }
    // An unresolved open owner can be a missing worker behind a claimed manager.
    // AP-77: 전체를 비우지 않고 그 프로젝트의 PM 줄만 뺀다. 장부·Orca와 맞지 않는 워커 터미널은 위에서 이미 줄을 받지 못했다.
    const unsure = new Set();
    for (const [ctx, owner] of book.owners) if (owner.tasks.some(t => t.status === '진행 중') && !assigned.has(ctx)) unsure.add(owner.project);
    for (const where of book.disputed.values()) for (const project of where) unsure.add(project);
    for (const a of live) {
      if (/^You are (?:working inside Orca|a worker started)/.test(a.prompt) && !workers.has(a.address) &&
          book.managers.has(a.address)) unsure.add(book.managers.get(a.address));
    }
    if (inventory) {
      inventory.live = new Set(tabs.filter(t => t.executionHostId === 'local' &&
        t.connected === true && !t.orphaned).map(t => t.handle));
      inventory.tasks = new Map();
      for (const a of agents) {
        const id = [a.taskTitle, a.conversationName].join(' ').match(/[A-Z]{1,6}-\d{1,4}/)?.[0];
        if (id) inventory.tasks.set(a.address, id);
      }
    }
    return rows.filter(r => r.role !== 'pm' || !unsure.has(r.project)).sort((a,b) => a.id.localeCompare(b.id));
  }

  // Invalidate pending readers before any fallible file I/O, including a later ledger EIO.
  return async function display(readState, allowed=()=>true, inventory) {
    const request = ++generation, started = Date.now();
    let source;
    try { source = books(root); } catch { /* Keep unrelated page data available. */ }
    const [registry, ledgers] = source ? JSON.parse(source) : [];
    const snapshot = source && { registry, ledgers };
    const state = readState(snapshot);
    try {
      requireProof(snapshot);
      const book = ownership(snapshot, workerCtxs);
      const first = await sample(book, allowed);
      requireProof(request === generation && books(root) === source);
      const reasons = new Map();
      await Promise.all(first.filter(r => r.role === 'worker' && r.state !== 'working' && r.since &&
        started - r.since >= 60000).slice(0, 8).map(async r => {
        requireProof(request === generation && allowed() && books(root) === source);
        const screen = await orca(['terminal', 'read', '--terminal', r.h, '--screen', '--limit', '15'], 3000);
        if (screen.ok) {
          const { key, label } = stopReason(screen.out);
          if (key && (key === 'start' || started - r.since >= 600000)) reasons.set(r.id, { key, label });
        }
      }));
      // AP-78: blocked가 2분(STALL_DEFAULTS.blockedMin) 넘게 이어진 워커는 화면에서 다른 이유를 못 찾았으면 권한 확인 창이다.
      for (const r of first) if (r.role === 'worker' && r.state === 'blocked' && r.since && started - r.since >= BLOCKED_MS && !reasons.has(r.id))
        reasons.set(r.id, { key: 'permission', label: '권한 확인 창' });
      requireProof(request === generation && allowed());
      const last = await sample(book, allowed, inventory);
      requireProof(request === generation && Date.now() - started < 12000 && books(root) === source &&
        JSON.stringify(first) === JSON.stringify(last));
      // Drop a row the page parser disagrees with, even when the captured bytes are stable.
      // AP-77: 그 줄만 빼고 다른 작업의 줄은 남긴다.
      const agreed = last.filter(row => {
        if (row.role === 'orchestrator') return true;
        const project = state.projects.find(p => p.name === row.project);
        return !!project && (row.role === 'pm' ? project.hasPm && project.pmState === '실행 중' :
          project.tasks.some(t => t.id === row.task && t.status === '진행 중' &&
            workerCtxs(t.worker).some(w => !w.ended && w.ctx === row.dispatch)));
      });
      const sessions = agreed.map(({ h, id, dispatch, ...row }) => ({
        ...row, terminalTag: id.slice(0, 8), stop: reasons.get(id),
      }));
      unique(sessions, 'terminalTag');
      return { ...state, sessions, verifiedSessions: true };
    } catch {
      return { ...state, sessions: [], verifiedSessions: false };
    }
  };
}
module.exports = { createDisplay, books };
