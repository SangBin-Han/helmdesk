'use strict';
const {createHash,randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');

function collector({enabled,sample,source,now=Date.now,ttl=30000}) {
  let latest, checkedAt=null, pending, generation=0;
  const invalidate=()=>{generation++; latest=null;};
  function read(key) {
    if (latest && (key!==latest.key || now()-checkedAt>=ttl || now()<checkedAt)) invalidate();
    return {sessions:latest?.sessions||[],verifiedSessions:!!latest,checkedAt,workers:latest?.workers||null};
  }
  function tick() {
    if (!enabled || pending) return pending;
    const epoch=generation;
    pending=Promise.resolve().then(async()=>{
      if(epoch!==generation) return;
      const key=source();
      if(!key || epoch!==generation) return invalidate();
      const allowed=()=>epoch===generation && source()===key;
      const result=await sample(allowed);
      if (!key || epoch!==generation || !result.verifiedSessions || source()!==key) return invalidate();
      latest={key,sessions:result.sessions,workers:result.workers,inventory:result.inventory};
      checkedAt=now();
    }).catch(invalidate).finally(()=>{pending=null;});
    return pending;
  }
  // Keep terminal handles out of the state response.
  function resources(key) {
    const {workers}=read(key);
    return workers && latest?.inventory || null;
  }
  return {tick,read,invalidate,resources};
}

function list(root,dir,optional) {
  try {return fs.readdirSync(path.join(root,dir));}
  catch(e){if(optional && e.code==='ENOENT') return []; throw e;}
}
function projectSnapshot(s,scope) {
  const row=(project,{id,title,status,archived})=>({project,id,title,status,archived:!!archived});
  const tasks=s.projects.flatMap(p=>[...p.tasks,...p.doneArchived].map(t=>row(p.name,t)));
  const decisions=s.decisions.map(d=>row(d.project||'',{...d,title:(d.sections['질문']||'').split(/\r?\n/)[0]}));
  const doneLog=s.doneLog.map(t=>row(t.project,{...t,status:'끝남'}));
  return {revision:digest([scope,tasks,decisions,doneLog]),tasks,decisions,doneLog};
}
// R3 validates the encrypted payload and proof together. Pin both files across
// the asynchronous catalog and authority checks in a trusted private vault.
function protectedBackup(service,vault) {
  let latest;
  function stamp(result){
    const file=path.join(vault,result.id+'.hdb');
    return [vault,file,file+'.ok'].map((p,i)=>{
      const st=fs.lstatSync(p,{bigint:true});
      if((i===0?!st.isDirectory():!st.isFile() || st.nlink!==1n) || (st.mode&0o077n)!==0n) throw Error('unsafe');
      return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/');
    }).join('|');
  }
  return Object.freeze({...service,async backup(kind,attempt){
    if(kind!=='pre-update') return service.backup(kind,attempt);
    const slot=latest={};
    const result=await service.backup(kind,attempt);
    if(attempt && latest===slot && result?.ok===true && result.code==='SAVED'){
      slot.before=stamp(result);
      slot.receipt=result;
    }
    return result;
  },async eligibility(result){
    const slot=latest;
    if(!slot || slot.receipt!==result || stamp(result)!==slot.before) throw Error('invalid');
    const catalog=await service.status();
    if(!catalog.ok || catalog.code!=='STATUS_OK' ||
        !catalog.rows.some(r=>r.id===result.id && r.kind==='pre-update' && r.at===result.at)) throw Error('invalid');
    return ()=>latest===slot && stamp(result)===slot.before;
  }});
}
function updateGate(timeout=120000) {
  const used=new Set();
  let busy=false;
  return async(service,apply,authorize)=>{
    const fail=()=>[503,{error:'업데이트 전 백업을 확인하지 못했습니다.'}];
    if (busy || !service) return fail();
    busy=true;
    const expires=Date.now()+timeout;
    let live=true;
    try {
      let result, eligible, current;
      const attempt=Object.freeze({});
      let timer;
      try {
        const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),timeout);});
        result=await Promise.race([service.backup('pre-update',attempt),deadline]);
        if(result?.ok!==true || result.code!=='SAVED' || typeof result.id!=='string' ||
           !/^[a-f0-9]{32}$/.test(result.id) || used.has(result.id)) return fail();
        eligible=await Promise.race([service.eligibility(result),deadline]);
        current=await Promise.race([authorize(),deadline]);
        if(current()!==true || eligible()!==true || Date.now()>=expires ||
           service.consumePreUpdate(attempt,result)!==true) return fail();
      } catch {return fail();}
      finally {clearTimeout(timer);}
      used.add(result.id);
      // Never renew the original receipt or allow a retained callback after return.
      return await apply(()=>{
        if(!live) return false;
        live=false;
        return current()===true && eligible()===true && Date.now()<expires;
      });
    } finally {live=false;busy=false;}
  };
}
function notices(root) {
  let version=randomUUID(), at=Date.now(), watchers=[];
  function dirty(){version=randomUUID();at=Date.now();}
  function start(){
    for(const dir of ['','ledger','ledger/archive','decisions','decisions/archive','settings','runs']) {
      try {
        const w=fs.watch(path.join(root,dir),{persistent:false,recursive:dir==='runs'},(_,file)=>{if(file!=='runtime') dirty();});
        w.on('error',dirty);
        watchers.push(w);
      } catch { /* Periodic reconciliation also covers newly created directories. */ }
    }
  }
  return {start,dirty,close(){watchers.forEach(w=>w.close());},
    version(){if(Date.now()-at>=15000)dirty();return version;}};
}
module.exports={protectedBackup,collector,list,projectSnapshot,updateGate,notices,digest};
