'use strict';

const fs = require('node:fs/promises');
const native = require('node:fs');
const { constants } = native;
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { syncPath } = require('./sync-check');
const { instructionKind } = require('./sync');

const kinds = ['manual', 'daily', 'pre-update'];
const idPattern = /^[a-f0-9]{32}$/;
const randomId = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const MB = 1024 * 1024;
const official = /^(spec[\w-]*|[\w-]*-spec[\w-]*|plan[\w-]*|report|verify[\w-]*|review|summary[\w-]*|retro[\w-]*|user-[\w-]+|pr-[\w-]+|skip-review|team-share|metrics|lead-[\w-]+)\.(md|json)$/;
const areas = ['projects.md','ledger','decisions','reports','requests','handover','standards','runs','settings'];
const failures = ['BUSY','EACCES','EPERM','ENOSPC','INVALID','UNSAFE','CHANGED','LIMIT','IO','KEY','EXISTS','STATUS','CLEANUP'];
function check(value, code = 'INVALID') {
  if (!value) throw Object.assign(Error(code), { code });
}

function safe(rel) {
  return typeof rel === 'string' && rel.length <= 300 && !rel.includes('..') &&
    rel.split('/').every(s => s && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(s) &&
      !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i.test(s));
}

// Keep exclusions ahead of the document and tidy allowlists.
function omission(rel) {
  const [area, folder, file] = rel.split('/');
  if (/(^|\/)(runtime|cache|scratch|alerts|logs|backup|\.git)(\/|$)|\.(db|sqlite3?|tmp|log|bak|cache)([.-]|$)|-(wal|shm|journal)$/i.test(rel)) return 'TRANSIENT';
  if (area === 'settings') return rel === 'settings/tabs.json' ? null : 'DEVICE';
  if (area === 'standards' && /(?:^|[\/-])log\.md$/i.test(rel)) return 'LOG';
  if (area === 'runs') return /^[\w-]{1,40}$/.test(folder) && file && official.test(file) &&
    rel === 'runs/' + folder + '/' + file ? null : 'UNOFFICIAL';
  return syncPath(rel) && rel.endsWith('.md') ? null : 'UNSUPPORTED';
}

function validateTabs(bytes) {
  const t = require('./tab-settings').parseTabs(new TextDecoder('utf8',{fatal:true}).decode(bytes));
  const id = s => typeof s === 'string' && /^[a-z]{1,20}$/.test(s);
  check(t && Object.keys(t).every(k => ['start','hidden','order','savedAt','saveId','workTypes','previousSaveIds'].includes(k)));
  check(['start','hidden','order'].some(k => Object.hasOwn(t,k)));
  if ('start' in t) check(t.start === '' || id(t.start));
  for (const k of ['hidden','order']) if (k in t)
    check(Array.isArray(t[k]) && t[k].length <= 30 && t[k].every(id) && new Set(t[k]).size === t[k].length);
  check(!t.hidden?.includes(t.start));
  if ('savedAt' in t) check(new Date(t.savedAt).toISOString() === t.savedAt);
  if ('saveId' in t) check(typeof t.saveId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(t.saveId));
}

async function directory(p, protect = false) {
  const s = await fs.lstat(p);
  check(s.isDirectory() && await fs.realpath(p) === p, 'UNSAFE');
  if (protect) {
    if (process.platform === 'win32') {
      const acl = require('./win-acl');
      const {user,sddl} = await acl.inspect([p]);
      check(acl.allowed(sddl[0],'folder',user), 'UNSAFE');
    } else check(s.uid === process.getuid() && !(s.mode & 0o077), 'UNSAFE');
  }
  return [s.dev,s.ino];
}

async function read(p, max, stamps) {
  const s = await fs.lstat(p,{bigint:true});
  check(s.isFile() && s.nlink === 1n && await fs.realpath(p) === p, 'UNSAFE');
  check(s.size <= max, 'LIMIT');
  const h = await fs.open(p, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const bytes = await h.readFile();
    const end = await h.stat({bigint:true});
    check(['dev','ino','size','ctimeNs','mtimeNs','nlink'].every(k => end[k] === s[k]) && BigInt(bytes.length) === s.size, 'CHANGED');
    stamps?.push(stamp(p,s));
    return bytes;
  } finally { await h.close(); }
}

async function write(p, bytes) {
  const h = await fs.open(p,'wx',0o600);
  try { await h.writeFile(bytes); await h.sync(); } finally { await h.close(); }
}

function stamp(p,s) {
  return [p,s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs,s.nlink,s.mode];
}

// Publish the immutable ciphertext at P. It has no catalog authority yet.
// On the tested local Darwin volume, require a strict change-time fence
// between every source version and P. Reject other devices and ambiguous ticks.
function publish(stamps,staged,final) {
  const fence = native.lstatSync(staged,{bigint:true});
  // Local test allowlist only. A mount type number is not a portable filesystem ID.
  const testedMountType = 26;
  check(process.platform === 'darwin' && native.statfsSync(staged).type === testedMountType,'CHANGED');
  for (const previous of stamps) {
    check(previous[1] === fence.dev && previous[4] > 0n && previous[4] < fence.ctimeNs,'CHANGED');
    const [p] = previous;
    const current = native.lstatSync(p,{bigint:true,throwIfNoEntry:false});
    check(current && isDeepStrictEqual(previous,stamp(p,current)),'CHANGED');
  }
  check(!native.lstatSync(final,{throwIfNoEntry:false}),'EXISTS');
  native.renameSync(staged,final);
}

async function capture(root) {
  const files = [], omissions = [], stamps = [];
  let remaining = 32 * MB;
  async function visit(rel) {
    check(files.length + omissions.length < 10000, 'LIMIT');
    check(safe(rel), 'UNSAFE');
    const p = path.join(root,rel);
    const st = await fs.lstat(p,{bigint:true});
    check(!st.isSymbolicLink(), 'UNSAFE');
    const [area, sub] = rel.split('/');
    const descend = rel === area && area !== 'projects.md' ||
      rel === area + '/' + sub && (
        (['ledger','decisions'].includes(area) && sub === 'archive') ||
        (['runs','standards'].includes(area) && !['runtime','cache','scratch','logs','backup'].includes(sub.toLowerCase()) && !sub.startsWith('.')));
    if (descend && (st.isDirectory() || rel === area || sub === 'archive')) {
      await directory(p);
      stamps.push(stamp(p,st));
      for (const name of (await fs.readdir(p)).sort()) await visit(rel + '/' + name);
      return;
    }
    const reason = omission(rel);
    if (reason) { omissions.push({path:rel,reason}); return; }
    const bytes = await read(p,Math.min(remaining,4 * MB),stamps);
    remaining -= bytes.length;
    files.push({path:rel,size:bytes.length,sha256:hash(bytes),data:bytes.toString('base64')});
  }
  await directory(root);
  stamps.push(stamp(root,await fs.lstat(root,{bigint:true})));
  const names = await fs.readdir(root);
  for (const area of areas) {
    if (names.includes(area)) await visit(area);
    else check(!['projects.md','ledger','decisions'].includes(area),'INVALID');
  }
  return {files,omissions,stamps};
}

function validate(doc, workspaceId, id) {
  check([1,2].includes(doc.version) && doc.workspaceId === workspaceId && doc.id === id && kinds.includes(doc.kind));
  check(new Date(doc.at).toISOString() === doc.at && Array.isArray(doc.files) && Array.isArray(doc.omissions));
  check(doc.files.length + doc.omissions.length <= 10000,'LIMIT');
  const names = new Set();
  let total = 0;
  for (const f of doc.files) {
    check(safe(f.path) && !omission(f.path),'UNSAFE');
    const canonical = f.path.normalize('NFC').toUpperCase();
    check(!names.has(canonical),'UNSAFE');
    names.add(canonical);
    const bytes = Buffer.from(f.data,'base64');
    check(bytes.toString('base64') === f.data && bytes.length === f.size && hash(bytes) === f.sha256);
    total += bytes.length;
    check(bytes.length <= 4 * MB && total <= 32 * MB,'LIMIT');
    if (f.path === 'settings/tabs.json') validateTabs(bytes);
  }
  check(names.has('PROJECTS.MD'));
  for (const item of doc.omissions) {
    check(safe(item.path) && item.reason);
    // Older v1 inventories classified these documents as transient. Their bytes are absent.
    const legacy = item.reason === 'TRANSIENT' && /-(wal|shm|journal)\./i.test(item.path);
    check(legacy || omission(item.path) === item.reason);
  }
}

function seal(doc,key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm',key,iv);
  const body = cipher.update(JSON.stringify(doc));
  return Buffer.concat([iv,body,cipher.final(),cipher.getAuthTag()]);
}

// A v2 archive needs positive, authenticated evidence even after a crash.
// Bind the proof to the exact encrypted bytes, never just a filename or ID.
function proof(bytes,key) {
  const proofKey = crypto.hkdfSync('sha256',key,Buffer.alloc(0),'HelmDesk verified v2',32);
  return crypto.createHmac('sha256',proofKey).update(bytes).digest();
}

async function load(file,key,workspaceId,id,staging = false) {
  const bytes = await read(file,64 * MB);
  let doc;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    decipher.setAuthTag(bytes.subarray(-16));
    doc = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12,-16)),decipher.final()]).toString());
  } catch { check(false,'INVALID'); }
  validate(doc,workspaceId,id);
  if (!staging && doc.version === 2) {
    let token;
    try { token = await read(file + '.ok',32); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    check(token.equals(proof(bytes,key)));
  }
  return doc;
}

const localDay = at => new Date(Date.parse(at) + 9 * 3600000).toISOString().slice(0,10);
function retention(rows) {
  const buckets = [new Set(),new Set(),new Set()];
  const keep = [], candidates = [];
  for (const row of [...rows].sort((a,b) => b.at.localeCompare(a.at))) {
    const day = localDay(row.at);
    const week = Math.floor((Date.parse(day) / 86400000 + 3) / 7);
    const selected = [day,week,day.slice(0,7)].map((key,i) => {
      if (row.kind !== 'daily' || buckets[i].has(key) || buckets[i].size >= [7,4,12][i]) return false;
      buckets[i].add(key);
      return true;
    });
    (row.kind !== 'daily' || selected.includes(true) ? keep : candidates).push(row.id);
  }
  return {keep,candidates};
}

async function absent(p) {
  try { await fs.lstat(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  check(false,'EXISTS');
}

async function restoreTree(parent,doc,at) {
  const dest = path.join(parent,'space-' + randomId());
  await absent(dest);
  // Only a completed directory is returned. Interrupted stages stay private.
  const stage = await fs.mkdtemp(path.join(parent,'.partial-'));
  const dirs = new Set(['']);
  const items = [];
  async function put(rel,bytes) {
    let dir = '';
    for (const part of rel.split('/').slice(0,-1)) {
      dir = path.join(dir,part);
      const p = path.join(stage,dir);
      if (!dirs.has(dir)) await fs.mkdir(p,{mode:0o700});
      dirs.add(dir);
      await directory(p);
    }
    const p = path.join(stage,rel);
    await write(p,bytes);
    check((await read(p,4 * MB)).equals(bytes));
  }
  for (const area of ['ledger','decisions']) {
    await fs.mkdir(path.join(stage,area),{mode:0o700});
    dirs.add(area);
  }
  for (const f of doc.files) {
    const bytes = Buffer.from(f.data,'base64');
    const kind = instructionKind(f.path,bytes.toString());
    // sync.js needs its legacy content identifier, separate from the archive checksum.
    if (kind) items.push({kind,path:f.path,at,from:'restore',seq:items.length+1,sha:crypto.createHash('sha1').update(bytes).digest('hex')});
    await put(f.path,bytes);
  }
  const pending = Buffer.from(JSON.stringify({seq:items.length,items}));
  await put('settings/sync-received.json',pending);
  check(isDeepStrictEqual((await capture(stage)).files,doc.files),'CHANGED');
  await absent(dest);
  check((await read(path.join(stage,'settings/sync-received.json'),4 * MB)).equals(pending),'CHANGED');
  await fs.rename(stage,dest);
  return dest;
}

// Server-only inputs. Dedicate one private vault and one stable key per workspace.
// Never forward restore paths or keys to browser clients.
function createBackupService({root,vault,restoreParent,workspaceId,getKey,notify = () => {},now = () => new Date()}) {
  const lock = path.join(vault,'.lock');
  const failure = path.join(vault,'.failure');
  let lastFailure = null;
  async function roots() {
    const paths = [root,vault,restoreParent];
    check(typeof workspaceId === 'string' && workspaceId.length > 0 && workspaceId.length <= 256);
    for (const [i,p] of paths.entries()) {
      check(path.isAbsolute(p) && path.resolve(p) === p,'UNSAFE');
      await directory(p,i !== 0);
      for (const [j,q] of paths.entries()) {
        if (i === j) continue;
        const rel = path.relative(p.toUpperCase(),q.toUpperCase());
        check(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),'UNSAFE');
      }
    }
  }
  async function catalog(key) {
    const rows = [];
    for (const name of (await fs.readdir(vault)).sort()) {
      if (!/^[a-f0-9]{32}\.hdb$/.test(name)) continue;
      const id = name.slice(0,-4);
      const doc = await load(path.join(vault,name),key,workspaceId,id);
      if (doc) rows.push({kind:doc.kind,at:doc.at,id});
    }
    return rows.sort((a,b) => b.at.localeCompare(a.at));
  }
  async function run(kind,request) {
    const at = new Date(now()).toISOString();
    let locked = false, protectedVault = false, result;
    try {
      await roots();
      protectedVault = true;
      check(kinds.includes(kind) || kind === 'restore' || kind === 'status');
      if (kind !== 'status') {
        try { await fs.mkdir(lock,{mode:0o700}); }
        catch (e) { if (e.code === 'EEXIST') check(false,'BUSY'); throw e; }
        locked = true;
      }
      const key = await getKey();
      check(Buffer.isBuffer(key) && key.length === 32,'KEY');
      if (kind === 'restore') {
        const id = request?.id;
        check(typeof id === 'string' && idPattern.test(id) && Object.keys(request).length === 1,'UNSAFE');
        const doc = await load(path.join(vault,id + '.hdb'),key,workspaceId,id);
        check(doc,'INVALID');
        result = {ok:true,code:'RESTORED',at,id,path:await restoreTree(restoreParent,doc,at)};
      } else if (kind === 'status') {
        const rows = await catalog(key);
        try {
          const saved = JSON.parse(await read(failure,1024));
          check(failures.includes(saved.code) && new Date(saved.at).toISOString() === saved.at);
          if (!lastFailure || saved.at > lastFailure.at) lastFailure = {code:saved.code,at:saved.at};
        } catch (e) { if (e.code !== 'ENOENT') check(false,'STATUS'); }
        result = {ok:true,code:'STATUS_OK',at,lastFailure:lastFailure && {...lastFailure},lastSuccess:rows[0]?.at ?? null,rows,...retention(rows)};
      } else if (kind === 'daily' && (await catalog(key)).some(r => r.kind === kind && localDay(r.at) === localDay(at))) {
        result = {ok:true,code:'ALREADY_DONE',at};
      } else {
        const id = randomId();
        const tmp = path.join(vault,id + '.partial');
        const final = path.join(vault,id + '.hdb');
        const before = await capture(root);
        const doc = {version:2,workspaceId,id,kind,at,files:before.files,omissions:before.omissions};
        validate(doc,workspaceId,id);
        const bytes = seal(doc,key);
        await write(tmp,bytes);
        check(isDeepStrictEqual(await load(tmp,key,workspaceId,id,true),doc));
        check(isDeepStrictEqual(before,await capture(root)),'CHANGED');
        await absent(final);
        await absent(final + '.ok');
        const staged = path.join(lock,id + '.hdb');
        await fs.rename(tmp,staged);
        try { publish(before.stamps,staged,final); }
        catch (e) { native.renameSync(staged,tmp); throw e; }
        // Each source interval starts before P and ends after P. Compare the
        // entire tree (including directory membership, bytes and revisions).
        // A later edit after its post-read cannot change the snapshot at P.
        // Never move an unproved final out from under concurrent readers.
        try { check(isDeepStrictEqual(before,await capture(root)),'CHANGED'); }
        catch (e) {
          if (['ENOENT','ENOTDIR','UNSAFE','INVALID','ELOOP'].includes(e.code)) check(false,'CHANGED');
          throw e;
        }
        await write(tmp + '.proof',proof(bytes,key));
        await fs.rename(tmp + '.proof',final + '.ok');
        result = {ok:true,code:'SAVED',at,id};
      }
    } catch (e) {
      result = {ok:false,code:failures.includes(e.code) ? e.code : 'IO',at};
    } finally {
      if (locked) try { await fs.rmdir(lock); } catch {
        // Keep committed identity server-side. Cleanup trouble must never grant a receipt.
        pending = null;
        if (result.ok && ['SAVED','RESTORED'].includes(result.code))
          result = {...result,ok:false,code:'CLEANUP',committed:result.code};
        else if (result.ok) result = {ok:false,code:'CLEANUP',at};
        else result.cleanupError = true;
      }
    }
    if (!result.ok) {
      const event = {code:result.code,at};
      lastFailure = event;
      if (protectedVault) try {
        const temp = path.join(vault,randomId() + '.status');
        await write(temp,JSON.stringify(event));
        await fs.rename(temp,failure);
      } catch { result.statusError = true; }
      try { await notify({...event}); } catch { result.notifyError = true; }
    }
    return result;
  }
  // An attempt is a new server-owned object, never an HTTP field or a saved ID.
  // A replacement attempt invalidates even an earlier response still in flight.
  const attempts = new WeakSet();
  let pending = null;
  async function backup(kind,attempt) {
    if (kind !== 'pre-update') return run(kinds.includes(kind) ? kind : null);
    pending = null;
    if (attempt === undefined) return run(kind); // Legacy save, never authorizes an update.
    if (!attempt || typeof attempt !== 'object' || attempts.has(attempt)) return run(null);
    attempts.add(attempt);
    const slot = pending = {attempt};
    const result = await run(kind);
    if (slot === pending && result.ok && result.code === 'SAVED') slot.receipt = Object.freeze(result);
    return result;
  }
  function consumePreUpdate(attempt,result) {
    if (!pending?.receipt || pending.attempt !== attempt || pending.receipt !== result) return false;
    pending = null;
    return true;
  }
  return {backup,consumePreUpdate,status:() => run('status'),restore:req => run('restore',req)};
}

module.exports = {createBackupService,retention};
