'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createBackupService, retention } = require('../backup');
const sync = require('../sync');

const expected = {
  'projects.md':'| 프로젝트 | 작업 목록 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n| demo | ledger/demo.md | 업무 | | | 개발 |\n',
  'ledger/demo.md':'## AP-3 복원 확인\n- 상태: 진행 중\n',
  'ledger/archive/demo.md':'## AP-30 AP-3 follow-up\n- 상태: 끝남\n',
  'decisions/D003.md':'---\nproject: demo\ntask: AP-3\nstatus: answered\nanswered_by: human\n---\n## 답\n확인\n',
  'decisions/archive/D030.md':'---\nstatus: applied\nanswered_by: human\n---\n## 답\n보관\n',
  'requests/job.md':'요청','standards/demo/dev.md':'기준','reports/check.md':'확인',
  'handover/demo.md':'인계','settings/tabs.json':'{"start":"mine","order":["mine"]}',
  'runs/AP-3/metrics.json':'{"count":1}',
};
for (const n of 'spec demo-spec plan report verify-app review summary retro user-test pr-review skip-review team-share lead-dev'.split(' '))
  expected['runs/AP-3/' + n + '.md'] = '기록 ' + n;

async function tree(root) {
  const out = {};
  for (const name of await fs.readdir(root,{recursive:true})) {
    const p = path.join(root,name);
    if ((await fs.lstat(p)).isFile()) out[name.split(path.sep).join('/')] = await fs.readFile(p);
  }
  return out;
}

async function fixture(t,draft = 'draft-a') {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'backup-'));
  const root = path.join(dir,'root'), vault = path.join(dir,'vault'), restoreParent = path.join(dir,'restore');
  const outside = path.join(dir,'outside');
  for (const p of [root,vault,restoreParent]) await fs.mkdir(p,{mode:0o700});
  await fs.writeFile(outside,'untouched');
  const existing = path.join(restoreParent,'space-' + '0'.repeat(32));
  await fs.mkdir(existing);
  await fs.writeFile(path.join(existing,'prior'),'existing');
  t.after(async () => {
    for (const name of await fs.readdir(dir,{recursive:true})) {
      const file = path.join(dir,name);
      if ((await fs.lstat(file)).isSymbolicLink()) await fs.unlink(file);
    }
    await fs.rm(dir,{recursive:true});
  });
  const excluded = ['runtime/free.md','runtime/index.sqlite','runtime/index.sqlite-wal','runtime/index.sqlite-shm',
    'runtime/index.sqlite-journal','reports/store.db','reports/store.sqlite-wal','reports/store-shm','reports/store-journal',
    'reports/runtime/inside.md','settings/backup/prior.md','settings/device.json','settings/integrations.json',
    'standards/demo/dev-log.md','runs/AP-3/scratch/file.md','runs/AP-3/scratch.zip','reports/alerts/msg.md',
    '.git/config','reports/check.tmp.md','runs/AP-3/' + draft + '.md'];
  for (const [rel,data] of Object.entries({...expected,...Object.fromEntries(excluded.map((p,i) => [p,'PRIVATE-'+i+'!']))})) {
    await fs.mkdir(path.dirname(path.join(root,rel)),{recursive:true});
    await fs.writeFile(path.join(root,rel),data);
  }
  const source = await tree(root);
  const alerts = [], key = crypto.randomBytes(32);
  const opts = {root,vault,restoreParent,workspaceId:'demo',getKey:() => key,notify:event => alerts.push(event)};
  const service = createBackupService(opts);
  const file = id => path.join(vault,id + '.hdb');
  const preserved = async () => {
    assert.deepEqual(await tree(root),source);
    assert.equal(await fs.readFile(outside,'utf8'),'untouched');
    assert.equal(await fs.readFile(path.join(existing,'prior'),'utf8'),'existing');
  };
  return {root,vault,restoreParent,opts,key,service,file,source,excluded,alerts,preserved,outside,existing};
}

// Independent reader and authenticated malformed fixtures.
function decode(bytes,key) {
  const d = crypto.createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  d.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]));
}
async function forged(f,doc,change) {
  doc = structuredClone(doc);
  doc.id = crypto.randomBytes(16).toString('hex');
  change(doc);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm',f.key,iv);
  await fs.writeFile(f.file(doc.id),Buffer.concat([iv,c.update(JSON.stringify(doc)),c.final(),c.getAuthTag()]));
  return doc.id;
}
function fail(code) { throw Object.assign(Error('/PRIVATE-PATH/ BODY-MARKER'),{code}); }
function inject(t,method,when,code = 'EACCES') {
  const original = fs[method];
  return t.mock.method(fs,method,async (...args) => {
    if (when(...args)) fail(code);
    return original(...args);
  }).mock;
}
function compare(actual,source) {
  const {'settings/sync-received.json':pending,...business} = actual;
  assert.ok(pending);
  assert.deepEqual(business,Object.fromEntries(Object.keys(expected).map(p => [p,source[p]])));
}

test('independent source equality, private inventory, sync holds and runtime exclusions',async t => {
  const inventories = [];
  for (const draft of ['draft-a','draft-b']) {
    const f = await fixture(t,draft);
    const saved = await f.service.backup('manual');
    assert.equal(saved.code,'SAVED');
    const bytes = await fs.readFile(f.file(saved.id));
    const doc = decode(bytes,f.key);
    inventories.push(doc.omissions);
    assert.deepEqual(doc.omissions.filter(x => x.path.includes('draft-')),[{path:'runs/AP-3/'+draft+'.md',reason:'UNOFFICIAL'}]);
    assert.ok(doc.omissions.every(x => Object.keys(x).join() === 'path,reason' && !path.isAbsolute(x.path)));
    assert.ok(!bytes.includes(draft) && !bytes.includes(f.key) && !bytes.includes('복원 확인'));
    assert.deepEqual((await fs.readdir(f.vault)).sort(),[saved.id+'.hdb',saved.id+'.hdb.ok']);
    assert.deepEqual(doc.omissions.map(x=>x.path).sort(),['reports/check.tmp.md','reports/runtime','reports/store.db','reports/store.sqlite-wal','reports/store-shm','reports/store-journal','reports/alerts','runs/AP-3/'+draft+'.md','runs/AP-3/scratch','runs/AP-3/scratch.zip','settings/backup','settings/device.json','settings/integrations.json','standards/demo/dev-log.md'].sort());
    assert.ok(!JSON.stringify(await f.service.status()).includes(draft));
    for (const p of f.excluded) {
      assert.ok(!doc.files.some(x => x.path === p || Buffer.from(x.data,'base64').includes(f.source[p])));
    }
    const r = await f.service.restore({id:saved.id});
    assert.equal(r.code,'RESTORED');
    const actual = await tree(r.path);
    compare(actual,f.source);
    const pending = sync.create(r.path).receivedList();
    assert.equal(pending.error,undefined);
    assert.deepEqual(pending.items.map(x => x.path).sort(),['decisions/D003.md','decisions/archive/D030.md','requests/job.md','standards/demo/dev.md']);
    await fs.unlink(path.join(r.path,'runs/AP-3/report.md'));
    const missing = await tree(r.path);
    assert.throws(() => compare(missing,f.source),assert.AssertionError);
    await f.preserved();
  }
  assert.equal(inventories[0].length,inventories[1].length);
  assert.notDeepEqual(inventories[0],inventories[1]);
});

test('KST rollover, shared lock, update stub 0/0/1 and retry, safe alerts',async t => {
  const f = await fixture(t);
  const external = ['spawn','exec','execFile','spawnSync'].map(name => t.mock.method(require('node:child_process'),name,() => fail('EXTERNAL')));
  external.push(t.mock.method(globalThis,'fetch',() => fail('EXTERNAL')));
  const logs = ['log','warn','error'].map(name => t.mock.method(console,name,() => {}));
  let time = '2026-12-22T14:59:59.000Z';
  const service = () => createBackupService({...f.opts,now:() => time});
  const old = await service().backup('daily');
  const prior = await fs.readFile(f.file(old.id));
  assert.equal(old.code,'SAVED');
  assert.equal((await service().backup('daily')).code,'ALREADY_DONE');
  time = '2026-12-22T15:00:00.000Z';
  const pause = Promise.withResolvers(), resume = Promise.withResolvers();
  const rename = fs.rename;
  const hook = t.mock.method(fs,'rename',async (a,b) => {
    if (a.endsWith('.partial')) { pause.resolve(); await resume.promise; }
    return rename(a,b);
  });
  const daily = service().backup('daily');
  await pause.promise;
  let calls = 0, attempt;
  const caller = service();
  const used = new Set([old.id]);
  function continuation(n,r) {
    if (n !== attempt || !r.ok || !r.id || used.has(r.id) || !caller.consumePreUpdate(n,r)) return;
    used.add(r.id);
    calls++;
  }
  async function update(code) {
    const n = attempt = {};
    const r = await caller.backup('pre-update',n);
    assert.equal(r.code,code);
    if (!r.ok) assert.deepEqual(r,{ok:false,code,at:time});
    continuation(n,r);
    return r;
  }
  assert.deepEqual(await service().backup('manual'),{ok:false,code:'BUSY',at:time});
  await update('BUSY');
  assert.equal(calls,0);
  const busy = await service().status();
  assert.deepEqual(busy.keep,[old.id]);
  assert.equal(busy.lastSuccess,old.at);
  await f.preserved();
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  resume.resolve();
  const next = await daily;
  hook.mock.restore();
  used.add(next.id);
  const before = await service().status();
  assert.equal(next.code,'SAVED');
  assert.equal(before.rows.length,2);
  const fault = inject(t,'rename',a => a.endsWith('.partial'),'ENOSPC');
  time = '2026-12-22T15:00:01.000Z';
  await update('ENOSPC');
  assert.equal(calls,0);
  const after = await service().status();
  for (const k of ['rows','keep','candidates','lastSuccess']) assert.deepEqual(after[k],before[k]);
  assert.equal(after.lastSuccess,next.at);
  assert.deepEqual(after.lastFailure,{code:'ENOSPC',at:time});
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  await f.preserved();
  fault.restore();
  const fresh = await update('SAVED');
  assert.equal(decode(await fs.readFile(f.file(fresh.id)),f.key).kind,'pre-update');
  continuation(attempt,fresh);
  assert.equal(calls,1);
  assert.deepEqual(f.alerts.map(x => x.code),['BUSY','BUSY','ENOSPC']);
  assert.ok(f.alerts.every(x => Object.keys(x).sort().join() === 'at,code'));
  assert.doesNotMatch(JSON.stringify([after,f.alerts]),/PRIVATE|BODY-MARKER|draft/);
  for (const spy of [...logs,...external]) assert.equal(spy.mock.callCount(),0);
});

test('retention preview keeps 7 days, 4 weeks, 12 months, manual and update',() => {
  const rows = Array.from({length:500},(_,id) => ({kind:'daily',id,at:new Date(Date.UTC(2026,11,27-id)).toISOString()}));
  rows.push({kind:'manual',id:501,at:rows[499].at},{kind:'pre-update',id:502,at:rows[499].at});
  const {keep,candidates} = retention(rows);
  assert.deepEqual(keep,[0,1,2,3,4,5,6,7,14,21,27,57,88,118,149,180,210,241,271,302,330,501,502]);
  assert.equal(candidates.length,rows.length-keep.length);
});

test('corruption, wrong key or workspace, invalid authenticated paths and checksums',async t => {
  const f = await fixture(t);
  const {id} = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(id));
  const doc = decode(prior,f.key);
  for (const opt of [{workspaceId:'other'},{getKey:() => crypto.randomBytes(32)}])
    assert.equal((await createBackupService({...f.opts,...opt}).restore({id})).ok,false);
  for (const input of ['../outside','/absolute','C:\\escape',id+'/',[id]]) assert.equal((await f.service.restore({id:input})).ok,false);
  const bad = crypto.randomBytes(16).toString('hex');
  const corrupted = Buffer.from(prior);
  corrupted[14] ^= 1;
  await fs.writeFile(f.file(bad),corrupted);
  assert.equal((await f.service.restore({id:bad})).code,'INVALID');
  for (const rel of ['../outside','/outside','ledger\\x.md','ledger/CON.md','ledger/demo.md','ledger/DEMO.md',
    'runtime/a.md','reports/store.sqlite-wal','reports/store-shm','reports/store-journal','settings/device.json','standards/demo/dev-log.md']) {
    const invalid = await forged(f,doc,d => d.files.push({...d.files[0],path:rel}));
    assert.equal((await f.service.restore({id:invalid})).ok,false,rel);
  }
  for (const mutate of [d => d.files[0].sha256 = '0'.repeat(64),d => d.files[0].size++,
    d => d.files.push(...['é','e\u0301'].map(s => ({...d.files[0],path:'ledger/'+s+'.md'})))]) {
    const invalid = await forged(f,doc,mutate);
    assert.equal((await f.service.restore({id:invalid})).ok,false);
  }
  assert.deepEqual(await fs.readdir(f.restoreParent),[path.basename(f.existing)]);
  assert.deepEqual(await fs.readFile(f.file(id)),prior);
  await f.preserved();
});

test('listing and reading failures, recovery, real deletion, optional missing archive',async t => {
  const f = await fixture(t);
  const good = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(good.id));
  for (const [method,rel] of [['readdir','decisions'],['readdir','decisions/archive'],['open','runs/AP-3/report.md']]) {
    const hook = inject(t,method,p => p === path.join(f.root,rel));
    assert.equal((await f.service.backup('manual')).code,'EACCES');
    hook.restore();
    assert.deepEqual((await f.service.status()).keep,[good.id]);
    assert.deepEqual(await fs.readFile(f.file(good.id)),prior);
    await f.preserved();
  }
  const recovered = await f.service.backup('manual');
  const paths = async id => decode(await fs.readFile(f.file(id)),f.key).files.map(x => x.path);
  assert.deepEqual(await paths(recovered.id),await paths(good.id));
  await fs.unlink(path.join(f.root,'decisions/archive/D030.md'));
  await fs.rmdir(path.join(f.root,'decisions/archive'));
  const removed = await f.service.backup('manual');
  assert.deepEqual(await paths(removed.id),(await paths(good.id)).filter(p => p !== 'decisions/archive/D030.md'));
});

test('interrupted capture or restore, changed bytes and failed pending-write stay unpublished',async t => {
  const f = await fixture(t);
  const {id} = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(id));
  for (const [action,method,condition,code] of [
    ['backup','rename',p => p.endsWith('.partial'),'EINTR'],
    ['restore','open',p => p.endsWith('sync-received.json'),'EACCES'],
    ['restore','rename',p => path.basename(p).startsWith('.partial-'),'EINTR']]) {
    const hook = inject(t,method,condition,code);
    const out = action === 'backup' ? await f.service.backup('manual') : await f.service.restore({id});
    hook.restore();
    assert.equal(out.ok,false);
    assert.equal(out.path,undefined);
    assert.deepEqual((await f.service.status()).keep,[id]);
    assert.deepEqual((await fs.readdir(f.restoreParent)).filter(n => !n.startsWith('.')),[path.basename(f.existing)]);
    await f.preserved();
    assert.deepEqual(await fs.readFile(f.file(id)),prior);
  }
  const open = fs.open;
  const changed = path.join(f.root,'ledger/demo.md');
  const hook = t.mock.method(fs,'open',async (p,...args) => {
    if (p.endsWith('.partial') && args[0] === 'wx') await fs.writeFile(changed,'changed');
    return open(p,...args);
  });
  assert.equal((await f.service.backup('daily')).code,'CHANGED');
  hook.mock.restore();
  assert.equal(await fs.readFile(changed,'utf8'),'changed');
  await fs.writeFile(changed,f.source['ledger/demo.md']);
  assert.equal((await f.service.backup('daily')).code,'SAVED');
  assert.deepEqual(await fs.readFile(f.file(id)),prior);
});

test('links, overlapping or public roots, existing destination and invalid tabs',async t => {
  const f = await fixture(t);
  const {id} = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(id));
  const p = path.join(f.root,'ledger/linked.md');
  for (const link of [fs.symlink,fs.link]) {
    await link(f.outside,p);
    assert.equal((await f.service.backup('manual')).code,'UNSAFE');
    await fs.unlink(p);
    const other = 'a'.repeat(32);
    await link(f.outside,f.file(other));
    assert.equal((await f.service.restore({id:other})).code,'UNSAFE');
    await fs.unlink(f.file(other));
  }
  const alias = path.join(f.root,'alias');
  await fs.symlink(f.restoreParent,alias,'dir');
  assert.equal((await createBackupService({...f.opts,restoreParent:alias}).restore({id})).code,'UNSAFE');
  await fs.unlink(alias);
  assert.equal((await createBackupService({...f.opts,vault:f.root}).backup('manual')).code,'UNSAFE');
  const random = t.mock.method(crypto,'randomBytes',n => Buffer.alloc(n));
  assert.equal((await f.service.restore({id})).code,'EXISTS');
  random.mock.restore();
  const stat = fs.lstat;
  const mode = t.mock.method(fs,'lstat',async (p,...args) => {
    const st = await stat(p,...args);
    if (p === f.vault) st.mode |= 0o044;
    return st;
  });
  if (process.platform !== 'win32') assert.equal((await f.service.backup('manual')).code,'UNSAFE');
  mode.mock.restore();
  await f.preserved();
  await fs.writeFile(path.join(f.root,'settings/tabs.json'),'{"start":"mine","device":"PRIVATE"}');
  assert.equal((await f.service.backup('manual')).ok,false);
  assert.deepEqual(await fs.readFile(f.file(id)),prior);
});

test('status and notify failure flags, unknown error details never escape',async t => {
  const f = await fixture(t);
  const service = createBackupService({...f.opts,getKey:() => fail('PRIVATE'),notify:() => fail('PRIVATE')});
  inject(t,'open',p => p.endsWith('.status'));
  const r = await service.backup('manual');
  assert.deepEqual(r,{ok:false,code:'IO',at:r.at,statusError:true,notifyError:true});
});

test('pre-update requires the original one-use receipt for this service and attempt, even across restart', async t => {
  const f = await fixture(t);
  const {backup,consumePreUpdate} = f.service;
  const daily = await backup('daily');
  const legacy = await backup('pre-update');
  const first = {}, current = {};
  const previous = await backup('pre-update',first);
  const fresh = await backup('pre-update',current);
  for (const r of [daily,legacy,previous,fresh]) assert.equal(r.code,'SAVED');
  assert.equal(consumePreUpdate(current,daily),false);
  assert.equal(consumePreUpdate(current,legacy),false);
  assert.equal(consumePreUpdate(current,previous),false);
  assert.equal(consumePreUpdate(current,{...fresh}),false);
  assert.equal(consumePreUpdate(current,{...fresh,id:daily.id}),false);
  assert.equal(consumePreUpdate({},fresh),false);
  assert.equal(consumePreUpdate(current,undefined),false);
  assert.equal(createBackupService(f.opts).consumePreUpdate(current,fresh),false);
  assert.equal(consumePreUpdate(current,fresh),true);
  assert.equal(consumePreUpdate(current,fresh),false);
  assert.equal((await backup('pre-update',current)).ok,false);
  assert.equal(consumePreUpdate(current,previous),false);

  // Cross a real process boundary without transporting the key or any documents.
  const child = require('node:child_process').spawnSync(process.execPath,['-e',`
    const {createBackupService} = require('./backup');
    const {root,vault,restoreParent,rows} = JSON.parse(require('fs').readFileSync(0));
    const service = createBackupService({root,vault,restoreParent,workspaceId:'demo'});
    for (const row of rows) if (service.consumePreUpdate({},row) !== false) process.exit(1);
  `],{cwd:path.resolve(__dirname,'..'),env:{HOME:f.root,USERPROFILE:f.root,APPDATA:f.root,LOCALAPPDATA:f.root},
    input:JSON.stringify({root:f.root,vault:f.vault,restoreParent:f.restoreParent,rows:[daily,legacy,previous,fresh]})});
  assert.equal(child.status,0);
  assert.equal(consumePreUpdate(first,previous),false);
  await f.preserved();
});

test('R1 keeps the journal ledger and excludes actual SQLite sidecars',async t => {
  const f = await fixture(t);
  const rel = 'ledger/demo-journal.md';
  await fs.writeFile(path.join(f.root,rel),'## AP-31 기록\r\n- 상태: 진행 중\r\n');
  const sides = ['-wal','-shm','-journal'].map(s => 'ledger/demo.sqlite'+s);
  for (const p of sides) await fs.writeFile(path.join(f.root,p),'sidecar');
  const source = await tree(f.root);
  const saved = await f.service.backup('manual');
  assert.equal(saved.code,'SAVED');
  const doc = decode(await fs.readFile(f.file(saved.id)),f.key);
  for (const p of sides) assert.ok(doc.omissions.some(x => x.path === p && x.reason === 'TRANSIENT'));
  const restored = await f.service.restore({id:saved.id});
  assert.equal(restored.code,'RESTORED');
  const actual = await tree(restored.path);
  assert.deepEqual(actual[rel],source[rel]);
  delete actual[rel];
  compare(actual,source);
  const legacy = await forged(f,doc,d => {
    d.version = 1;
    d.files = d.files.filter(x => x.path !== rel);
    d.omissions.push({path:rel,reason:'TRANSIENT'});
  });
  assert.equal((await f.service.status()).rows.length,2);
  compare(await tree((await f.service.restore({id:legacy})).path),source);
});

for (const phase of ['second walk','publication']) test('R1 rejects source changes during '+phase,async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const before = await f.service.status();
  const method = phase === 'second walk' ? 'readdir' : 'rename';
  const original = fs[method];
  let visits = 0;
  const target = path.join(f.root,'ledger/demo.md');
  const hook = t.mock.method(fs,method,async (p,...args) => {
    if (method === 'readdir' ? p === path.join(f.root,'decisions') && ++visits === 2 : p.endsWith('.partial'))
      await fs.writeFile(target,'changed');
    return original(p,...args);
  });
  const attempt = {};
  const out = await f.service.backup('pre-update',attempt);
  hook.mock.restore();
  assert.equal(await fs.readFile(target,'utf8'),'changed');
  assert.deepEqual([out.code,out.ok,!!out.id,f.service.consumePreUpdate(attempt,out)],['CHANGED',false,false,false]);
  const after = await f.service.status();
  for (const k of ['rows','keep','candidates','lastSuccess']) assert.deepEqual(after[k],before[k]);
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  assert.deepEqual(f.alerts,[{code:'CHANGED',at:out.at}]);
});

for (const kind of ['daily','restore','pre-update']) test('R1 preserves committed '+kind+' after lock cleanup failure',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const attempt = {}, lock = path.join(f.vault,'.lock');
  const invoke = () => kind === 'restore' ? f.service.restore({id:old.id}) : f.service.backup(kind,{});
  const hook = inject(t,'rmdir',p => p === lock);
  const out = kind === 'pre-update' ? await f.service.backup(kind,attempt) : await invoke();
  hook.restore();
  const status = await createBackupService(f.opts).status();
  assert.equal(status.ok,true);
  assert.equal(status.rows.length,kind === 'restore' ? 1 : 2);
  assert.equal(out.ok,false);
  assert.equal(f.service.consumePreUpdate(attempt,out),false);
  assert.equal(out.code,'CLEANUP');
  assert.equal(out.committed,kind === 'restore' ? 'RESTORED' : 'SAVED');
  assert.equal(out.id,kind === 'restore' ? old.id : status.rows.find(r => r.kind === kind).id);
  assert.deepEqual(status.lastFailure,{code:'CLEANUP',at:out.at});
  assert.deepEqual(f.alerts,[status.lastFailure]);
  if (kind === 'restore') {
    assert.deepEqual((await fs.readdir(f.restoreParent)).sort(),[path.basename(f.existing),path.basename(out.path)].sort());
    compare(await tree(out.path),f.source);
  }
  assert.equal((await invoke()).code,'BUSY');
  await fs.rmdir(lock);
  const retry = await invoke();
  if (kind === 'restore') {
    assert.equal(path.dirname(out.path),f.restoreParent);
    assert.notEqual(retry.path,out.path);
    compare(await tree(out.path),f.source);
    compare(await tree(retry.path),f.source);
    assert.ok(!JSON.stringify(status).includes(out.path));
  } else {
    assert.equal(retry.code,kind === 'daily' ? 'ALREADY_DONE' : 'SAVED');
    assert.equal(decode(await fs.readFile(f.file(out.id)),f.key).id,out.id);
    assert.equal((await f.service.status()).rows.length,kind === 'daily' ? 2 : 3);
  }
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  await f.preserved();
});

test('R1 final catalog rename ENOSPC preserves the old copy and blocks update',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const native = require('node:fs'), rename = native.renameSync;
  const hook = t.mock.method(native,'renameSync',(a,b) => {
    if (b.endsWith('.hdb')) fail('ENOSPC');
    return rename(a,b);
  });
  const attempt = {};
  const result = await f.service.backup('pre-update',attempt);
  hook.mock.restore();
  assert.deepEqual(result,{ok:false,code:'ENOSPC',at:result.at});
  assert.equal(f.service.consumePreUpdate(attempt,result),false);
  assert.deepEqual((await f.service.status()).keep,[old.id]);
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  assert.equal((await f.service.backup('manual')).code,'SAVED');
  await f.preserved();
});

test('R3 child writes checked ledger during final decisions stat',async t => {
  const f = await fixture(t);
  const ledger = path.join(f.root,'ledger/demo.md');
  await fs.writeFile(ledger,'original');
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const before = await f.service.status();
  const native = require('node:fs'), stat = native.lstatSync;
  let checked = false, wrote = false, calls = 0;
  const hook = t.mock.method(native,'lstatSync',(p,opts) => {
    if (opts?.bigint && p === ledger) checked = true;
    if (opts?.bigint && checked && !wrote && p === path.join(f.root,'decisions')) {
      require('node:child_process').execFileSync(process.execPath,['-e',
        "require('fs').writeFileSync(process.argv[1],'changed')",ledger]);
      wrote = true;
    }
    return stat(p,opts);
  });
  const attempt = {}, result = await f.service.backup('pre-update',attempt);
  hook.mock.restore();
  assert.equal(wrote,true);
  assert.equal(await fs.readFile(ledger,'utf8'),'changed');
  if (f.service.consumePreUpdate(attempt,result)) calls++;
  const after = await f.service.status();
  assert.deepEqual([result.code,result.ok,!!result.id,calls,after.rows.length],['CHANGED',false,false,0,1]);
  for (const k of ['rows','keep','candidates','lastSuccess']) assert.deepEqual(after[k],before[k]);
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  assert.deepEqual(f.alerts,[{code:'CHANGED',at:result.at}]);
  const fresh = {}, saved = await f.service.backup('pre-update',fresh);
  assert.equal(saved.code,'SAVED');
  for (let i=0;i<2;i++) if (f.service.consumePreUpdate(fresh,saved)) calls++;
  assert.equal(calls,1);
  const restored = await f.service.restore({id:saved.id});
  assert.equal(await fs.readFile(path.join(restored.path,'ledger/demo.md'),'utf8'),'changed');
});

test('R3 ciphertext without proof stays invisible during verification and after restart',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const before = await f.service.status();
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  const rename = fs.rename;
  const hook = t.mock.method(fs,'rename',async (a,b) => {
    if (b.endsWith('.hdb.ok')) {
      paused.resolve(path.basename(b,'.hdb.ok'));
      await resume.promise;
      fail('EINTR');
    }
    return rename(a,b);
  });
  const attempt = {}, saving = f.service.backup('pre-update',attempt);
  const id = await paused.promise;
  const hidden = async () => {
    const status = await createBackupService(f.opts).status();
    for (const k of ['rows','keep','candidates','lastSuccess']) assert.deepEqual(status[k],before[k]);
    assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  };
  try {
    await hidden();
    assert.equal(decode(await fs.readFile(f.file(id)),f.key).id,id);
  } finally { resume.resolve(); }
  const out = await saving;
  hook.mock.restore();
  assert.equal(out.ok,false);
  assert.equal(f.service.consumePreUpdate(attempt,out),false);
  await hidden();
  const restarted = createBackupService(f.opts);
  assert.equal((await restarted.restore({id})).code,'INVALID');
  assert.equal((await restarted.restore({id:old.id})).code,'RESTORED');
  assert.equal((await restarted.backup('daily')).code,'SAVED');
  await fs.copyFile(f.file(old.id)+'.ok',f.file(id)+'.ok');
  assert.equal((await restarted.restore({id})).code,'INVALID');
  assert.equal((await restarted.status()).code,'INVALID');
  assert.ok(f.alerts.every(x => Object.keys(x).sort().join() === 'at,code'));
  await f.preserved();
});

test('R3 mutation inside actual archive rename, including ABA and symlink replacement',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const native = require('node:fs'), rename = native.renameSync;
  const ledger = path.join(f.root,'ledger/demo.md');
  for (const mode of ['write','ABA','link']) {
    let hit = false;
    const hook = t.mock.method(native,'renameSync',(a,b) => {
      if (!b.endsWith('.hdb')) return rename(a,b);
      hit = true;
      if (mode === 'link') {
        rename(ledger,ledger+'.moved');
        native.symlinkSync(f.outside,ledger);
      } else native.writeFileSync(ledger,'changed');
      const result = rename(a,b);
      if (mode === 'ABA') native.writeFileSync(ledger,f.source['ledger/demo.md']);
      return result;
    });
    const attempt = {}, out = await f.service.backup('pre-update',attempt);
    hook.mock.restore();
    assert.equal(hit,true);
    assert.deepEqual([out.code,!!out.id,f.service.consumePreUpdate(attempt,out)],['CHANGED',false,false]);
    assert.deepEqual((await f.service.status()).keep,[old.id]);
    assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
    if (mode === 'link') {
      await fs.unlink(ledger);
      await fs.rename(ledger+'.moved',ledger);
    } else await fs.writeFile(ledger,f.source['ledger/demo.md']);
    await f.preserved();
  }
});

test('R3 unknown revision semantics or proof ENOSPC cannot authorize',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('manual');
  const prior = await fs.readFile(f.file(old.id));
  const native = require('node:fs');
  for (const code of ['CHANGED','ENOSPC']) {
    const hook = code === 'CHANGED' ? t.mock.method(native,'statfsSync',() => ({type:0})).mock :
      inject(t,'rename',a => a.endsWith('.proof'),code);
    const attempt = {}, out = await f.service.backup('pre-update',attempt);
    hook.restore();
    assert.deepEqual([out.code,!!out.id,f.service.consumePreUpdate(attempt,out)],[code,false,false]);
    assert.deepEqual((await f.service.status()).keep,[old.id]);
    assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  }
  await f.preserved();
});

test('R3 process exits at publication before validation, stale lock cannot confer proof',async t => {
  const f = await fixture(t);
  const old = await f.service.backup('daily');
  const prior = await fs.readFile(f.file(old.id));
  const child = require('node:child_process').spawnSync(process.execPath,['-e',`
    const native = require('node:fs'), rename = native.renameSync;
    const input = JSON.parse(native.readFileSync(0));
    native.renameSync = (a,b) => {
      rename(a,b);
      if (b.endsWith('.hdb')) process.exit(47);
    };
    require('./backup').createBackupService({...input, getKey:() => Buffer.from(input.key,'hex')})
      .backup('pre-update',{}).then(() => process.exit(1));
  `],{cwd:path.resolve(__dirname,'..'),env:require('./helpers/isolated-env').isolatedEnv(f.root,{TMPDIR:os.tmpdir()}),
    input:JSON.stringify({...f.opts,key:f.key.toString('hex')})});
  assert.equal(child.status,47);
  const [orphan] = (await fs.readdir(f.vault)).filter(n => n.endsWith('.hdb') && n !== old.id+'.hdb');
  const id = path.basename(orphan,'.hdb');
  const service = createBackupService(f.opts);
  assert.deepEqual((await service.status()).keep,[old.id]);
  assert.equal((await service.backup('pre-update',{})).code,'BUSY');
  await fs.rmdir(path.join(f.vault,'.lock'));
  assert.equal((await service.restore({id})).code,'INVALID');
  assert.deepEqual((await service.status()).keep,[old.id]);
  assert.equal(service.consumePreUpdate({},{id,ok:true,code:'SAVED'}),false);
  assert.deepEqual(await fs.readFile(f.file(old.id)),prior);
  await f.preserved();
});

test('업무 선택은 그대로 복원하고 잘못된 선택과 중복 키는 거부한다', async t => {
  const f = await fixture(t);
  const file = path.join(f.root,'settings/tabs.json');
  const selected = '{"start":"mine","saveId":"11111111-1111-4111-8111-111111111111","previousSaveIds":["22222222-2222-4222-8222-222222222222"],"workTypes":["planning","design"]}';
  await fs.writeFile(file,selected);
  const saved = await f.service.backup('manual');
  assert.equal(saved.ok,true);
  const restored = await f.service.restore({id:saved.id});
  assert.equal(restored.ok,true);
  assert.equal(await fs.readFile(path.join(restored.path,'settings/tabs.json'),'utf8'),selected);
  for (const value of ['[]','["other"]','["general","general"]','["general"],"work\\u0054ypes":["development"]']) {
    await fs.writeFile(file,'{"start":"mine","workTypes":'+value+'}');
    assert.equal((await f.service.backup('manual')).ok,false);
  }
});
