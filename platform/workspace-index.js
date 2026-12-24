'use strict';

const { parentPort, workerData: { root } } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const version = 1;
const invalidPosition = "list=? AND (typeof(pos)<>'integer' OR pos<0 OR pos>=?)";
const directory = path.join(root, 'runtime');
const filename = path.join(directory, 'workspace-index.sqlite');

function checkPath() {
  if (!fs.lstatSync(root).isDirectory()) throw Error('Invalid root');
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  if (!fs.lstatSync(directory).isDirectory() ||
      fs.realpathSync(directory) !== path.join(fs.realpathSync(root), 'runtime')) throw Error('Unsafe runtime');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(filename + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Unsafe index');
  }
}

// Never trust a revision stored by a previous worker or a modified database.
let lastFile;
function stamp() {
  const s = fs.statSync(filename, { bigint: true });
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

function synchronize(db, snapshot, rebuild) {
  if (db.prepare('PRAGMA user_version').get().user_version !== version || rebuild) {
    db.exec(`DROP TABLE IF EXISTS entries;
      DROP TABLE IF EXISTS source;
      CREATE TABLE source(root TEXT, revision TEXT);
      CREATE TABLE entries(list TEXT, pos INTEGER, project TEXT, status TEXT,
        archived INTEGER, p TEXT, id TEXT, title TEXT, PRIMARY KEY(list,pos)) WITHOUT ROWID;
      CREATE INDEX scope ON entries(list,project,status);
      PRAGMA user_version=${version}`);
  }
  const source = db.prepare('SELECT root,revision FROM source').get();
  if (lastFile === stamp() && source?.root === root && source.revision === snapshot.revision) return;

  const put = db.prepare(`INSERT INTO entries VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(list,pos) DO UPDATE SET project=excluded.project,status=excluded.status,
      archived=excluded.archived,p=excluded.p,id=excluded.id,title=excluded.title
    WHERE (project,status,archived,p,id,title) IS NOT
      (excluded.project,excluded.status,excluded.archived,excluded.p,excluded.id,excluded.title)`);
  const truncate = db.prepare('DELETE FROM entries WHERE ' + invalidPosition);
  for (const list of ['tasks', 'decisions', 'doneLog']) {
    snapshot[list].forEach(({ project, status, archived, id, title }, i) =>
      put.run(list, i, project, status, +archived, project.toLowerCase(), id.toLowerCase(), title.toLowerCase()));
    truncate.run(list, snapshot[list].length);
  }
  db.exec('DELETE FROM source');
  db.prepare('INSERT INTO source VALUES (?,?)').run(root, snapshot.revision);
}

function search(db, length, { list, project, status, includeArchived, q }) {
  // Validate the full scope before using any filtered positions or aggregates.
  const invalid = db.prepare('SELECT 1 FROM entries WHERE ' + invalidPosition + ' LIMIT 1');
  if (invalid.get(list, length)) throw Error('Invalid index position');
  const where = ['list=?'];
  const args = [list];
  if (project !== null) { where.push('project=?'); args.push(project); }
  if (status !== null) { where.push('status=?'); args.push(status); }
  if (!includeArchived) where.push('archived=0');
  const scope = ' FROM entries WHERE ' + where.join(' AND ');
  const total = db.prepare('SELECT count(*) AS n' + scope).get(...args).n;
  let match = scope;
  if (q) {
    const exact = scope + ' AND (p=? OR id=?)';
    if (list === 'doneLog' && db.prepare('SELECT 1' + exact).get(...args, q, q)) {
      match = exact;
      args.push(q, q);
    } else {
      match += ' AND (instr(p,?) OR instr(id,?) OR instr(title,?))';
      args.push(q, q, q);
    }
  }
  const positions = db.prepare('SELECT pos' + match + ' ORDER BY pos').all(...args).map(r => r.pos);
  const counts = db.prepare('SELECT status,count(*) AS n' + match + ' GROUP BY status').all(...args);
  return { positions, counts: Object.fromEntries(counts.map(r => [r.status, r.n])), total };
}

function execute(snapshot, filter) {
  checkPath();
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
    synchronize(db, snapshot, !filter);
    const result = filter ? search(db, snapshot[filter.list].length, filter) : {};
    db.exec('COMMIT');
    lastFile = stamp();
    return result;
  } finally {
    db.close();
  }
}

parentPort.on('message', ({ id, snapshot, filter }) => {
  let result = null;
  try { result = execute(snapshot, filter); }
  catch { /* Never expose database diagnostics or paths to callers. */ }
  parentPort.postMessage({ id, result });
});
