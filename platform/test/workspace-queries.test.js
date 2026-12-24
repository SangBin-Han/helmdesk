'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const { createQueries } = require('../workspace-queries');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-query-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  return root;
}
const file = root => path.join(root, 'runtime', 'workspace-index.sqlite');
const row = (id, title, archived = false, status = '완료', project = 'App') =>
  ({ project, id, title, status, archived });
const recent = row('AP-3', '최근');
const old = row('AP-30', 'AP-3 후속', true);
const shared = row('AP-7', '배포 %_?', false);
const current = row('D20', '배포', false, 'open');
const archived = row('D2', '결정', true, 'answered');
function snapshot(data) {
  return { revision: JSON.stringify(data), tasks: [], decisions: [], doneLog: [], ...data };
}
function open(t, root, sqlite, readSnapshot) {
  const api = createQueries({ root, sqlite, readSnapshot });
  t.after(() => api.close());
  return api;
}
function expectRows(result, backend, rows, counts, total = rows.length) {
  assert.equal(result.backend, backend);
  assert.deepEqual(result.rows, rows);
  assert.equal(result.total, total);
  assert.deepEqual(result.counts, counts);
}

for (const backend of ['file', 'sqlite']) {
  test(backend + ' scopes before exact matches and counts', async t => {
    const root = temp(t);
    const tasks = [recent, shared, old];
    let doneLog = [old, shared];
    const api = open(t, root, backend === 'sqlite', () => snapshot({ tasks, doneLog }));
    const search = () => api.query({ kind: 'doneLog', q: ' ap-3 ' });
    expectRows(await search(), backend, [old], { 완료: 1 }, 2);
    const full = [recent, old, shared];
    doneLog = full;
    expectRows(await search(), backend, [recent], { 완료: 1 }, 3);
    // Simulate the browser selecting unread from the full list before searching.
    doneLog = full.filter(r => r.id === 'AP-30');
    expectRows(await search(), backend, [old], { 완료: 1 });
    doneLog = full;
    expectRows(await search(), backend, [recent], { 완료: 1 }, 3);
    expectRows(await api.query({ kind: 'doneLog' }), backend, full, { 완료: 3 });
    expectRows(await api.query({ kind: 'task' }), backend, tasks, { 완료: 3 });
    expectRows(await api.query({ kind: 'task', q: '배포 %_?' }), backend, [shared], { 완료: 1 }, 3);
    expectRows(await api.query({ kind: 'task', q: "' OR 1=1" }), backend, [], {}, 3);
    expectRows(await api.query({ kind: 'task', project: 'App', status: '완료', includeArchived: false }),
      backend, [recent, shared], { 완료: 2 });
    expectRows(await api.query({ kind: 'task', project: 'other' }), backend, [], {});
    await assert.rejects(api.query({ kind: '__proto__' }));
    assert.equal(fs.existsSync(file(root)), backend === 'sqlite');
  });

  test(backend + ' rejects either listing error, recovers and removes only deleted files', async t => {
    const root = temp(t);
    const dir = path.join(root, 'decisions'), archive = path.join(dir, 'archive');
    fs.mkdirSync(archive, { recursive: true });
    const a = path.join(dir, 'D20.json'), b = path.join(archive, 'D2.json');
    fs.writeFileSync(a, JSON.stringify(current));
    fs.writeFileSync(b, JSON.stringify(archived));
    let denied;
    // Contract stub for the checked producer. No access mode changes.
    function read(folder) {
      if (denied === folder) throw Object.assign(Error('denied'), { code: 'EACCES' });
      let names;
      try { names = fs.readdirSync(folder); }
      catch (e) {
        if (folder === archive && e.code === 'ENOENT') return [];
        throw e;
      }
      return names.filter(n => n.endsWith('.json')).map(n => JSON.parse(fs.readFileSync(path.join(folder, n))));
    }
    const api = open(t, root, backend === 'sqlite', () => snapshot({ decisions: [...read(dir), ...read(archive)] }));
    const query = () => api.query({ kind: 'decision' });
    const good = await query();
    expectRows(good, backend, [current, archived], { open: 1, answered: 1 });
    const bytes = () => fs.existsSync(file(root)) ? fs.readFileSync(file(root)) : null;
    const before = bytes();
    for (denied of [dir, archive]) {
      await assert.rejects(query(), { code: 'EACCES' });
      await assert.rejects(api.rebuild(), { code: 'EACCES' });
      assert.deepEqual(bytes(), before);
      denied = null;
      assert.deepEqual(await query(), good);
    }
    fs.unlinkSync(b);
    const one = await query();
    assert.notEqual(one.revision, good.revision);
    expectRows(one, backend, [current], { open: 1 });
    fs.rmdirSync(archive);
    assert.deepEqual(await query(), one);
    fs.unlinkSync(a);
    expectRows(await query(), backend, [], {});
    fs.rmdirSync(dir);
    await assert.rejects(query(), { code: 'ENOENT' });
  });
}

test('external edit, archive, duplicate keys, version migration, file rollback, fresh restore', async t => {
  const root = temp(t), restored = temp(t);
  const source = r => path.join(r, 'source.json');
  const read = r => () => snapshot(JSON.parse(fs.readFileSync(source(r))));
  const write = decisions => fs.writeFileSync(source(root), JSON.stringify({ decisions }));
  write([current, archived]);
  const api = open(t, root, true, read(root));
  const query = { kind: 'decision', q: '배포' };
  expectRows(await api.query(query), 'sqlite', [current], { open: 1 }, 2);
  const changed = row('D20', '배포 확인', true, 'answered');
  write([archived, changed, changed]);
  expectRows(await api.query(query), 'sqlite', [changed, changed], { answered: 2 }, 3);
  await api.close();
  const db = new DatabaseSync(file(root));
  db.exec('PRAGMA user_version=88; DROP TABLE entries');
  db.close();
  const bytes = fs.readFileSync(source(root));
  const legacy = open(t, root, false, read(root));
  const expected = await legacy.query(query);
  expectRows(expected, 'file', [changed, changed], { answered: 2 }, 3);
  const restarted = open(t, root, true, read(root));
  assert.deepEqual(await restarted.query(query), { ...expected, backend: 'sqlite' });
  await restarted.close();
  for (const suffix of ['-wal', '-shm', '-journal', '.tmp']) fs.writeFileSync(file(root) + suffix, 'excluded');
  // Synthetic source-only restore. Authenticated restore is checked separately.
  fs.copyFileSync(source(root), source(restored));
  assert.deepEqual(fs.readdirSync(restored), ['source.json']);
  const files = open(t, restored, false, read(restored));
  assert.deepEqual(await files.query(query), expected);
  assert.equal(fs.existsSync(file(restored)), false);
  const rebuilt = open(t, restored, true, read(restored));
  assert.equal((await rebuilt.rebuild()).backend, 'sqlite');
  assert.ok(fs.statSync(file(restored)).size > 0);
  for (const request of [query, { kind: 'decision' }, { kind: 'decision', status: 'open' }])
    assert.deepEqual(await rebuilt.query(request), { ...await files.query(request), backend: 'sqlite' });
  assert.deepEqual(fs.readFileSync(source(restored)), bytes);
  assert.deepEqual(fs.readFileSync(source(root)), bytes);
});

for (const mode of ['sqlite', 'locked', 'corrupt', 'file']) {
  test(mode + ' fences late deletion and revocation across roots', async t => {
    const root = temp(t), other = temp(t);
    const peer = row('AP-3', 'other');
    const request = { kind: 'task', q: 'AP-3' };
    const second = open(t, other, true, () => snapshot({ tasks: [peer] }));
    const checkPeer = async () => expectRows(await second.query(request), 'sqlite', [peer], { 완료: 1 });
    await checkPeer();
    let tasks = [recent], allowed = true, gate;
    const emit = Worker.prototype.emit;
    t.mock.method(Worker.prototype, 'emit', function (name, ...args) {
      if (name === 'message' && gate?.worker) {
        gate.worker = false;
        gate.arrived();
        gate.release.then(() => emit.call(this, name, ...args));
        return true;
      }
      return emit.call(this, name, ...args);
    });
    const api = open(t, root, mode !== 'file', async () => {
      if (mode === 'file' && gate && --gate.calls === 0) {
        gate.arrived();
        await gate.release;
      }
      if (!allowed) throw Error('revoked');
      return snapshot({ tasks });
    });
    const query = () => api.query(request);
    await query();
    if (mode === 'locked') {
      const db = new DatabaseSync(file(root));
      db.exec('BEGIN EXCLUSIVE');
      t.after(() => db.close());
    }
    if (mode === 'corrupt') fs.writeFileSync(file(root), 'bad database');
    const backend = mode === 'sqlite' ? mode : 'file';
    expectRows(await query(), backend, [recent], { 완료: 1 });
    for (const revoke of [false, true]) {
      tasks = [recent];
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      gate = { worker: mode !== 'file', calls: 2, arrived: entered.resolve, release: release.promise };
      const late = query();
      await entered.promise; // Hold the worker reply (or final file read) until the next request completes.
      if (revoke) allowed = false;
      else tasks = [];
      const check = async () => {
        if (revoke) await assert.rejects(query(), /revoked/);
        else expectRows(await query(), backend, [], {});
      };
      await check();
      release.resolve();
      await assert.rejects(late, revoke ? /revoked/ : /changed/);
      await check();
      await checkPeer();
    }
  });
}

test('unsupported worker and linked index fail over without touching the target', async t => {
  const root = temp(t), other = temp(t);
  const read = () => snapshot({ tasks: [recent] });
  const api = open(t, root, true, read);
  const mock = t.mock.method(Worker.prototype, 'postMessage', () => { throw Error('unsupported'); });
  expectRows(await api.query({ kind: 'task' }), 'file', [recent], { 완료: 1 });
  mock.mock.restore();
  const target = path.join(other, 'target');
  fs.writeFileSync(target, 'untouched');
  fs.mkdirSync(path.dirname(file(root)));
  fs.linkSync(target, file(root));
  assert.equal((await api.rebuild()).backend, 'file');
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
  fs.unlinkSync(file(root));
  fs.rmdirSync(path.dirname(file(root)));
  fs.symlinkSync(other, path.dirname(file(root)), 'junction');
  try { assert.equal((await api.rebuild()).backend, 'file'); }
  finally { fs.unlinkSync(path.dirname(file(root))); }
  assert.deepEqual(fs.readdirSync(other), ['target']);
});

test('external index row loss cannot silently return zero for an unchanged source', async t => {
  const root = temp(t);
  const api = open(t, root, true, () => snapshot({ tasks: [recent] }));
  const query = () => api.query({ kind: 'task' });
  await query();
  const db = new DatabaseSync(file(root));
  db.exec('DELETE FROM entries');
  db.close();
  expectRows(await query(), 'sqlite', [recent], { 완료: 1 });
});

function diskState(root) {
  const db = new DatabaseSync(file(root), { readOnly: true });
  try {
    return { ...db.prepare('SELECT revision,(SELECT count(*) FROM entries) AS n FROM source').get() };
  } finally { db.close(); }
}

for (const operation of ['query', 'rebuild']) {
  for (const revoke of [false, true]) {
    test('late first read ' + operation + ' preserves deletion, revoke=' + revoke, async t => {
      const root = temp(t), other = temp(t);
      const a = snapshot({ revision: 'A', tasks: [row('AP-3', 'first', false, 'open')] });
      const peer = row('AP-3', 'peer');
      const second = open(t, other, true, () => snapshot({ revision: 'peer', tasks: [peer] }));
      const request = { kind: 'task' };
      expectRows(await second.query(request), 'sqlite', [peer], { 완료: 1 });
      const held = Promise.withResolvers(), entered = Promise.withResolvers();
      let source = a, pause = false, denied = false;
      const api = open(t, root, true, () => {
        if (denied) throw Error('revoked');
        if (!pause) return source;
        pause = false;
        entered.resolve();
        return held.promise;
      });
      expectRows(await api.query(request), 'sqlite', a.tasks, { open: 1 });
      pause = true;
      const late = operation === 'query' ? api.query(request) : api.rebuild();
      await entered.promise;
      source = snapshot({ revision: 'B' });
      expectRows(await api.query(request), 'sqlite', [], {});
      assert.deepEqual(diskState(root), { revision: 'B', n: 0 });
      denied = revoke;
      held.resolve(a);
      await assert.rejects(late, /changed|revoked/);
      // Inspect both databases before any API read could repair them.
      assert.deepEqual(diskState(root), { revision: 'B', n: 0 });
      assert.deepEqual(diskState(other), { revision: 'peer', n: 1 });
      expectRows(await second.query(request), 'sqlite', [peer], { 완료: 1 });
      denied = false;
      expectRows(await api.query(request), 'sqlite', [], {});
    });
  }
}

for (const filter of [{}, { project: 'App', status: 'open', q: 'AP-3' }]) {
  test('negative ordinal with unchanged revision ' + JSON.stringify(filter), async t => {
    const root = temp(t);
    const read = () => snapshot({ revision: 'A', tasks: [row('AP-3', 'first', false, 'open')] });
    const files = open(t, root, false, read);
    const request = { kind: 'task', ...filter };
    const expected = { ...await files.query(request), backend: 'sqlite' };
    let api = open(t, root, true, read);
    assert.deepEqual(await api.query(request), expected);
    for (const restart of [false, true]) {
      if (restart) await api.close();
      const db = new DatabaseSync(file(root));
      try { db.exec('UPDATE entries SET pos=-1'); }
      finally { db.close(); }
      if (restart) api = open(t, root, true, read);
      assert.deepEqual(await api.query(request), expected);
      assert.deepEqual(diskState(root), { revision: 'A', n: 1 });
    }
  });
}
