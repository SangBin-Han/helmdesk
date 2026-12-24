'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {collector,updateGate,projectSnapshot,list}=require('../state-collector');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');

test('one independent collection, rejected late sample, recovery, expiry and disabled profile',async()=>{
  let calls=0,key='A',time=1,gate=Promise.withResolvers();
  const opts={source:()=>key,now:()=>time,sample:()=>{calls++;return gate.promise;}};
  const c=collector({...opts,enabled:true});
  const p=c.tick();
  assert.equal(c.tick(),p);
  await Promise.resolve();
  for(let i=0;i<100;i++)assert.equal(c.read(key).verifiedSessions,false);
  assert.equal(calls,1);
  key='B';
  gate.resolve({verifiedSessions:true,sessions:[{task:'old'}]});
  await p;
  assert.deepEqual(c.read(key).sessions,[]);
  gate=Promise.withResolvers();
  const late=c.tick();c.invalidate();gate.resolve({verifiedSessions:true,sessions:[]});await late;
  assert.equal(c.read(key).verifiedSessions,false);
  await c.tick();
  assert.equal(c.read(key).verifiedSessions,true);
  time+=30000;
  assert.equal(c.read(key).verifiedSessions,false);
  assert.equal(c.read(key).checkedAt,1);
  gate=Promise.withResolvers();
  const fail=c.tick();gate.reject(Error('private'));await fail;
  assert.equal(c.read(key).verifiedSessions,false);
  const count=calls;
  await collector({...opts,enabled:false}).tick();
  assert.equal(calls,count);
});
test('both directory errors propagate, optional missing archive, real deletion and recovery',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mc97-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'decisions'));
  assert.deepEqual(list(root,'decisions/archive',true),[]);
  fs.mkdirSync(path.join(root,'decisions/archive'));
  for(const dir of ['decisions','decisions/archive']){
    const target=path.join(root,dir),file=path.join(target,'D003.md');
    fs.writeFileSync(file,'ok');
    const read=()=>list(root,dir,dir.endsWith('archive'));
    assert(read().includes('D003.md'));
    const orig=fs.readdirSync;
    const mock=t.mock.method(fs,'readdirSync',p=>{if(p===target)throw Object.assign(Error(),{code:'EACCES'});return orig(p);});
    assert.throws(read,{code:'EACCES'});
    mock.mock.restore();
    assert(read().includes('D003.md'));
    fs.unlinkSync(file);assert(!read().includes('D003.md'));
  }
});
test('separate ordered doneLog and per-workspace revisions',()=>{
  const s={projects:[{name:'demo',tasks:[{id:'AP-3',status:'끝남',title:'recent'}],doneArchived:[]}],
    decisions:[],doneLog:[{id:'AP-30',title:'AP-3 follow-up',project:'demo',archived:true}]};
  const a=projectSnapshot(s,'a');
  assert.notEqual(a.revision,projectSnapshot(s,'b').revision);
  assert.deepEqual(a.doneLog.map(x=>x.id),['AP-30']);
  assert.deepEqual(a.tasks.map(x=>x.id),['AP-3']);
});
test('only a successful unused ID returned by this pre-update attempt can continue',async()=>{
  const gate=updateGate(),id='a'.repeat(32);
  let calls=0;
  const apply=()=>{calls++;return [200];};
  const stub=result=>({status(){throw Error('stale');},backup:async kind=>{assert.equal(kind,'pre-update');return result;}});
  for(const r of [null,{ok:true},{ok:true,code:'ALREADY_DONE',id},{ok:false,code:'BUSY',id},{ok:false,code:'ENOSPC'}])
    assert.equal((await gate(stub(r),apply))[0],503);
  assert.equal(calls,0);
  let saved;
  const success={eligibility:()=>()=>true,consumePreUpdate:(attempt,r)=>saved===r && saved.attempt===attempt,backup:(kind,attempt)=>saved={ok:true,code:'SAVED',id,attempt}};
  const authorize=()=>()=>true;
  await Promise.all([gate(success,apply,authorize),gate(success,apply,authorize)]);
  await gate(success,apply,authorize);
  assert.equal((await updateGate()(stub(saved),apply))[0],503);
  assert.equal((await updateGate()(stub({ok:true,code:'SAVED',id}),apply))[0],503);
  assert.equal(calls,1);
});
test('final proof and grant are synchronous, single-use and scoped to the active attempt',async()=>{
  for(const mode of ['ok','expired','withdrawn','changed','unknown']){
    let active=true, intact=true, retained;
    const service={backup:()=>({ok:true,code:'SAVED',id:'a'.repeat(32)}),
      eligibility:()=>()=>intact,consumePreUpdate:()=>true};
    await updateGate()(service,async finish=>{
      retained=finish;
      if(mode==='expired') return;
      await Promise.resolve();
      if(mode==='withdrawn') active=false;
      if(mode==='changed') intact=false;
      if(mode==='unknown') active=Promise.resolve(true);
      assert.equal(finish(),mode==='ok');
      assert.equal(finish(),false);
    },()=>()=>active);
    assert.equal(retained(),false);
  }
});
test('expired or revoked attempt never resumes after late completion',async()=>{
  let calls=0;
  const late=Promise.withResolvers(),gate=updateGate(15),apply=()=>{calls++;return [200];};
  const saved={ok:true,code:'SAVED',id:'c'.repeat(32)};
  const service={eligibility:()=>()=>true,backup:()=>late.promise,consumePreUpdate:()=>true};
  assert.equal((await gate(service,apply))[0],503);
  late.resolve(saved);
  assert.equal((await gate(service,apply,()=>{throw Error('revoked');}))[0],503);
  assert.equal(calls,0);
});
