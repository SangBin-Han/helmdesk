'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');

const lists = new Map([['task', 'tasks'], ['decision', 'decisions'], ['doneLog', 'doneLog']]);

// Copy only public fields. Never forward raw documents or access metadata to SQLite.
function projectSnapshot(source) {
  const { revision } = source;
  if (typeof revision !== 'string' || !revision) throw Error('Missing workspace revision');
  const snapshot = { revision };
  for (const list of lists.values()) {
    if (!Array.isArray(source[list])) throw Error('Incomplete workspace');
    snapshot[list] = source[list].map(({ project, id, title, status, archived }) => {
      if (![project, id, title, status].every(s => typeof s === 'string')) throw Error('Invalid workspace row');
      return { project, id, title, status, archived: !!archived };
    });
  }
  return snapshot;
}

function fileQuery(rows, { list, project, status, includeArchived, q }) {
  const scope = rows.filter(r => (project == null || project === r.project) &&
    (status == null || status === r.status) && (includeArchived || !r.archived));
  const exact = r => [r.project, r.id].some(v => v.toLowerCase() === q);
  const matches = list === 'doneLog' && q && scope.some(exact) ? scope.filter(exact) :
    scope.filter(r => [r.project, r.id, r.title].some(v => v.toLowerCase().includes(q)));
  const counts = new Map();
  for (const r of matches) counts.set(r.status, (counts.get(r.status) || 0) + 1);
  return { rows: matches, total: scope.length, counts: Object.fromEntries(counts) };
}

function createQueries({ root, readSnapshot, sqlite = false }) {
  if (!path.isAbsolute(root) || typeof readSnapshot !== 'function') throw Error('Invalid workspace');
  let closed = false, worker, sequence = 0, started = 0, settled = 0;
  const pending = new Map();

  function index(snapshot, filter) {
    if (!worker) {
      const w = new Worker(require.resolve('./workspace-index'), { workerData: { root } });
      worker = w;
      w.on('message', ({ id, result }) => {
        pending.get(id)?.(result);
        pending.delete(id);
      });
      const stop = () => {
        if (worker !== w) return;
        worker = undefined;
        for (const resolve of pending.values()) resolve(null);
        pending.clear();
      };
      w.on('error', stop);
      w.on('exit', stop);
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, resolve);
      try { worker.postMessage({ id, snapshot, filter }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }

  async function run(filter) {
    if (closed) throw Error('Closed workspace');
    // First reads can resolve out of order. Fence the FIFO writer even when
    // the newer read failed (for example, access was revoked).
    const ticket = ++started;
    let snapshot;
    try { snapshot = projectSnapshot(await readSnapshot()); }
    finally { settled = Math.max(settled, ticket); }
    if (sqlite && ticket < settled) throw Error('Workspace changed');
    if (closed) throw Error('Closed workspace');
    let result;
    if (sqlite) {
      try { result = await index(snapshot, filter); }
      catch { /* Worker unavailable. Source errors must still propagate. */ }
    }
    const backend = result ? 'sqlite' : 'file';
    const data = !filter ? {} : result ?
      { rows: result.positions.map(i => snapshot[filter.list][i]), counts: result.counts, total: result.total } :
      fileQuery(snapshot[filter.list], filter);
    // The producer checks authorization on every read, including after fallback.
    if (closed || (await readSnapshot()).revision !== snapshot.revision || closed)
      throw Error('Workspace changed');
    return { ...data, backend, revision: snapshot.revision };
  }

  return {
    async query({ kind, project = null, status = null, includeArchived = true, q = '' }) {
      const list = lists.get(kind);
      if (!list || typeof q !== 'string' || typeof includeArchived !== 'boolean' ||
          ![project, status].every(s => s === null || typeof s === 'string')) throw Error('Invalid query');
      return run({ list, project, status, includeArchived, q: q.trim().toLowerCase() });
    },
    rebuild: () => run(null),
    async close() {
      closed = true;
      await worker?.terminate();
    }
  };
}

module.exports = { createQueries };
