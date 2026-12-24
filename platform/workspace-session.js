'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID:uid}=require('node:crypto');
const registry=require('./workspaces').web;
const install=path.resolve(__dirname,'..');
const same=require('node:util').isDeepStrictEqual;
const valid=id=>typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
function requireThat(ok,code=409) {
  if (!ok) throw Object.assign(Error('workspace'),{status:code});
}
function keys(o,fields) {
  return !!o && typeof o==='object' && !Array.isArray(o) &&
    same(Object.keys(o).sort(),fields.split(' ').filter(Boolean).sort());
}

// Also embedded in the trusted parent. Only canonical operation names cross IPC.
function allowed({method,route,query,body},local) {
  if(route==='update') {
    if(local || !query || typeof query!=='object' || Array.isArray(query)) return false;
    const n=Object.keys(query).length;
    if(method==='GET') return body===null && (!n || (n===1 && query.blocks==='1'));
    if(method!=='POST' || n || !body || typeof body!=='object' || Array.isArray(body)) return false;
    const size=Object.keys(body).length;
    if(body.action==='apply') return size===2 && typeof body.commit==='string' && /^[0-9a-f]{40}$/.test(body.commit);
    if(body.action==='seen') return size===2 && typeof body.version==='string' && /^\d+\.\d+\.\d+$/.test(body.version);
    return size===1 && ['on','off','check'].includes(body.action);
  }
  const reads='state load version doc structure report integrations';
  const writes='settings/tabs';
  const get=method==='GET';
  const list=get ? reads+(local?'':' metrics resources restart-safety stars shutdown day project-ops team team/operation guides guide sync sync/received sync/conflict') :
    writes+(local?'':' page/editing auto-restart restart-failed/dismiss screen-check/done project-ops team/preview team/apply guide/save guide/ask queue/first sync integrations deploy/mark alerts/ack report/digest shutdown todo/done todo/ask review/skip request request/approve request/drop collect pr/request worker/stopped');
  if(typeof route!=='string' || (!get && method!=='POST') || (!list.split(' ').includes(route) &&
    (local || get || !/^decisions\/[a-zA-Z0-9_-]+\/answer$/.test(route)))) return false;
  if(get ? body!==null : !body || typeof body!=='object' || Array.isArray(body)) return false;
  if(!query || typeof query!=='object' || Array.isArray(query)) return false;
  if(route==='state' && get && Object.keys(query).length===2)
    return (!local && ['home','cards'].includes(query.view) && typeof query.known==='string' && /^[a-zA-Z0-9_-]{43}$/.test(query.known)) ||
      ['task','decision','doneLog'].includes(query.kind) && typeof query.q==='string' && query.q.length<=256;
  if(route==='state' && get && Object.keys(query).length===1)
    return (!local && query.view==='cards') || ['summary','home','version'].includes(query.view) || (typeof query.decision==='string' && /^D\d{3,}$/.test(query.decision));
  const spec={doc:'path',guide:'path',team:'project',guides:'project','sync/received':'path','sync/conflict':'id n','team/operation':'id',report:'date',metrics:'date',stars:'date',day:'date'};
  const fields=Object.keys(query);
  return (!fields.length || get && spec[route] && fields.length===spec[route].split(' ').length && fields.sort().join(' ')===spec[route]) &&
    Object.values(query).every(v=>typeof v==='string' && v.length<=1024) &&
    (route!=='settings/tabs'||Object.keys(body).every(k=>['start','hidden','order','baseRevision','saveId','workTypes'].includes(k)));
}
const first={method:'GET',route:'state',query:{view:'summary'},body:null};
function project(route,{code,value},root) {
  if(code!==200) return {code,value:{error:'요청을 처리하지 못했습니다.',...(route==='settings/tabs' && {tabs:value.tabs})}};
  const fields={
    state:'projects decisions generatedAt dependencies reviewDetails cardFacts homeCompleted completed doneDays doneLog unknownStates localProfile roleDefaults myPrs deploy integrations tabs leads queue lifecycle trustGaps restart screenChecks requests requestLog drafts collect sync alertBrief alertBoard sessions verifiedSessions checkedAt version historyRevision decision rows counts backend total',
    version:'running disk restart auto',load:'cpu localProfile',structure:'skills rules stages repos state',
    report:'date dates time rows completed excluded historyFailures eventCount digest answered pm work digestNote alerts pmOf sync',
    integrations:'saved firstRun features sources kinds',doc:'path text dir entries truncated size more mtime', 'settings/tabs':'ok tabs'
  };
  const out=fields[route]?Object.fromEntries(fields[route].split(' ').filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]])):value;
  if(route==='state' && out.projects) out.profileKind='company';
  if(route==='report') out.sync=out.sync.map(({t,act,note,pushed,pulled,conflicts,ok})=>({t,act,note,pushed,pulled,conflicts,ok}));
  return {code,value:JSON.parse(JSON.stringify(out,(k,v)=>{
    if(['device','localRoot','credentials','cwd','stack','error','env','root'].includes(k)) return undefined;
    return typeof v==='string'?v.replaceAll(root,'[작업 공간]'):v;
  }))};
}
function childFacts(row) {
  const root=process.env.AI_TEAM_ROOT;
  requireThat(root===row.root && fs.realpathSync(root)===root);
  const st=fs.lstatSync(root,{bigint:true});
  requireThat(String(st.dev)===row.dev && String(st.ino)===row.ino);
  const {device,port}=require('./start').profile(root);
  const {agents}=JSON.parse(fs.readFileSync(path.join(root,'platform/config.json'),'utf8'));
  requireThat(port===row.port);
  return {mode:device.mode??'local',roles:['orchestrator','pm','worker','collector'].map(k=>agents[k]),rights:'read-tabs'};
}
if(require.main===module && process.send && process.env.AI_TEAM_LOCAL==='1') {
  const deny=()=>{throw Error('restricted');};
  for(const k of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) require('node:child_process')[k]=deny;
  require('node:net').Server.prototype.listen=deny;
  require('node:net').Socket.prototype.connect=deny;
  global.fetch=deny;
  // Only installed code and version metadata may be read outside the selected root.
  // Recheck deeper documents as well as the shallow profile scan.
  const root=process.env.AI_TEAM_ROOT;
  const inside=(base,file)=>file===base || file.startsWith(base+path.sep);
  for(const method of ['readFileSync','readdirSync','opendirSync','openSync']) {
    const original=fs[method];
    fs[method]=function(file,...args) {
      if(typeof file!=='string') return deny();
      const abs=path.resolve(file);
      if(inside(root,abs)) {
        for(let p=abs;;p=path.dirname(p)) {
          const st=fs.lstatSync(p,{throwIfNoEntry:false});
          if(st && !st.isDirectory() && !(st.isFile() && st.nlink===1 && p===abs)) deny();
          if(p===root) break;
        }
      } else if(!inside(__dirname,abs) && !['VERSION.json','CHANGELOG.md'].some(x=>abs===path.join(install,x))) deny();
      if(method==='openSync' && args[0]!=='r' && args[0]!==fs.constants.O_RDONLY &&
         !(args[0]==='wx' && abs===path.join(root,'settings','tabs.json.'+process.pid+'.tmp'))) deny();
      return original.call(this,file,...args);
    };
  }
  process.once('disconnect',()=>process.exit());
  let identity;
  process.on('message',async ({id,run,row,proof,call})=>{
    try {
      requireThat(allowed(call,true) && same(proof,childFacts(row)));
      identity??={run,row,proof};
      requireThat(same(identity,{run,row,proof}));
      const result=await require('./server').internal(call);
      requireThat(same(proof,childFacts(row)));
      process.send({id,identity,result:project(call.route,result,row.root)});
    } catch { process.send({id,failed:true}); }
  });
}
function launch(identity) {
  const child=require('node:child_process').fork(__filename,[],{
    cwd:install,execPath:process.execPath,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
    env:{AI_TEAM_LOCAL:'1',AI_TEAM_ROOT:identity.row.root,NOTIFY:'off',SWEEP_MS:'0'}
  });
  const pending=new Map();
  function stop() {
    if(child.exitCode===null && !child.killed) child.kill();
    for(const p of pending.values()) p.reject(Error('closed'));
    pending.clear();
  }
  child.once('error',stop).once('exit',stop);
  child.on('message',msg=>{
    const p=pending.get(msg.id);
    if(!p) return;
    pending.delete(msg.id);
    if(msg.failed || !same(identity,msg.identity)) return p.reject(Error('invalid'));
    p.resolve(project(p.route,msg.result,identity.row.root));
  });
  return {stop,alive:()=>child.connected && !child.killed,call(call) {
    requireThat(child.connected && allowed(call,true),403);
    const id=uid();
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject,route:call.route});
      child.send({...identity,call,id});
    });
  }};
}

function create(internal,send) {
  const pinned=registry.installation(), seeds=new Map(), sessions=new Map();
  const installed=()=>requireThat(same(pinned,registry.installation()),403);
  function sweep() {
    for(const [k,v] of seeds) if(v.until<Date.now()) seeds.delete(k);
    for(const [k,s] of sessions) if(s.until<Date.now() && !s.busy && !s.writes) {
      s.child?.stop(); sessions.delete(k);
    }
  }
  const timer=setInterval(sweep,30000);
  timer.unref();
  function page(req,res) {
    installed(); sweep();
    const seed=uid(),host=req.headers.host;
    seeds.set(seed,{host,until:Date.now()+60000});
    const read=f=>fs.readFileSync(path.join(__dirname,f),'utf8');
    const html=read('workspace-shell.html').replace('/*BOOT*/',()=>JSON.stringify({
      seed,source:Buffer.from(read('index.html')).toString('base64'),namespace:registry.hash(pinned)
    })).replace('/*ROUTES*/',()=>allowed.toString());
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; frame-src 'self' about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src http://"+host+"/api/workspaces/"});
    res.end(html);
  }
  function present(s,db) {
    if(!s.row) return;
    const row=db.rows.find(x=>x.id===s.row.id);
    requireThat(row && same({...row,name:s.row.name},s.row) && (!s.child || s.child.alive()));
    registry.compatible(db.rows);
    requireThat(same(s.proof,registry.facts(row,db.rows)));
  }
  function list(s,db) {
    present(s,db);
    let available=true;
    try { registry.compatible(db.rows); } catch { available=false; }
    return {version:db.version,selected:s.row?.id??null,restore:db.web.state!=='shown',
      rows:db.rows.map(x=>({...registry.summary(x),available}))};
  }
  function transition(s,b,ticket) {
    requireThat(keys(b,'ticket request next version target') && valid(b.request) && valid(b.next) &&
      !s.used.has(b.next) && !s.used.has(b.request) && !s.saves.has(b.next) && !s.saves.has(b.request) &&
       b.request!==b.next && b.target===ticket.input.id && b.version===ticket.version);
    const record={state:'pending',start:s.generation,until:Date.now()+120000};
    s.records.clear();
    s.records.set(b.request,record);
    s.used.add(b.request);
    s.used.add(b.next);
    s.busy=true;
    const run=uid();
    let candidate;
    function check(db) {
      installed();
      present(s,db);
      requireThat(s.until>Date.now() && ticket.until>Date.now() && db.version===ticket.version);
      const plan=registry.propose(db,ticket.input,ticket.id);
      requireThat(same(plan,ticket.plan));
      return plan;
    }
    return (async()=>{
      try {
        requireThat(!s.writes && !s.uncertain);
        await registry.lockedAsync(db=>{
          const {row,proof}=check(db);
          s.preparing=row?.id;
          if(row && row.id!=='installation') candidate=launch({row,proof,run});
        });
        if(s.preparing) {
          let timeout;
          try {
            const response=await Promise.race([candidate?candidate.call(first):internal(first),
              new Promise((_,reject)=>{ timeout=setTimeout(()=>reject(Error()),10000); })]);
            requireThat(response.code===200 && Array.isArray(response.value.projects) && (!candidate||response.value.localProfile));
          } finally { clearTimeout(timeout); }
        }
        await registry.lockedAsync(db=>{
          const {row,proof}=check(db);
          requireThat(!candidate || candidate.alive());
          const previous=s.child;
          Object.assign(s,{generation:s.generation+1,secret:b.next,run,row,proof,child:candidate,ticket:null,receipt:null});
          Object.assign(record,{state:'committed',generation:s.generation,run});
          candidate=null;
          previous?.stop();
        });
      } catch {
        record.state='rejected';
        candidate?.stop();
      } finally { s.busy=false; s.preparing=null; }
      return record;
    })();
  }
  async function handle(req,res,action,read) {
    let writer,receipt,grant,seed;
    try {
      installed(); sweep();
      const h=req.headers, host=h.host;
      requireThat(req.method==='POST' && req.socket.remoteAddress==='127.0.0.1' && h.origin==='http://'+host &&
        h['sec-fetch-site']==='same-origin' && h['sec-fetch-mode']==='cors' && h['sec-fetch-dest']==='empty' &&
        h['x-decision-page']==='1' && h['content-type']==='application/json',403);
      const s=sessions.get(h['x-workspace']);
      const auth=()=>{
        installed();
        requireThat(s && s.host===host && s.until>Date.now(),403);
        if(action==='status') return requireThat(h['x-recovery']===s.recovery,403);
        requireThat(!s.busy && h['x-generation']===String(s.generation) && h['x-access']===s.secret);
        if(action==='data'||action==='receipt') requireThat(h['x-run']===s.run && s.row);
      };
      if(action!=='bootstrap') auth();
      let db;
      if(action==='data') {
        db=await registry.snapshotAsync();
        present(s,db);
        if(h['x-write']==='1') { writer=s; s.writes++; }
      }
      const [bad,b]=await read(req,100000);
      requireThat(!bad,bad);
      installed();
      if(action==='bootstrap') {
        grant=seeds.get(b.seed);
        requireThat(keys(b,'seed') && grant?.host===host && grant.until>Date.now(),403);
        seeds.delete(seed=b.seed);
        const doc=uid(),secret=uid(),recovery=uid(),run=uid();
        const session={secret,recovery,run,host,generation:0,writes:0,used:new Set([secret]),saves:new Map(),records:new Map(),until:Date.now()+300000};
        const menu=list(session,await registry.snapshotAsync());
        sessions.set(doc,session);
        return send(res,200,{doc,secret,recovery,run,generation:0,menu});
      }
      auth();
      if(action==='status') {
        const record=s.records.get(b.request);
        requireThat(keys(b,'request start') && record && record.start===b.start && record.until>Date.now(),403);
        const {state,start,generation,run}=record;
        return send(res,200,{state,start,generation,run});
      }
      // A receipt conveys only the outcome of this document's last admitted save.
      // No registry read, session renewal, workspace data or new write after removal.
      if(action==='receipt') {
        const r=s.receipt;
        requireThat(keys(b,'saveId') && r && r.run===s.run && r.saveId===b.saveId && r.until>Date.now(),403);
        return send(res,200,{state:r.state});
      }
      s.until=Date.now()+300000;
      if(action==='release' && keys(b,'')) {
        s.until=0;
        sweep();
        return send(res,200,{ok:true});
      }
      if(!db) {
        db=await registry.snapshotAsync();
        present(s,db);
      }
      if(action==='list' && keys(b,'')) return send(res,200,list(s,db));
      if(action==='list' && keys(b,'cancel') && valid(b.cancel)) {
        // Invalidate a delayed apply before classifying the two-file snapshot.
        if(s.ticket?.ticket===b.cancel) s.ticket=null;
        return send(res,200,await registry.lockedAsync(current=>list(s,current)));
      }
      if(action==='detail' && keys(b,'id')) {
        const row=db.rows.find(x=>x.id===b.id);
        requireThat(row);
        return send(res,200,{root:row.root,name:row.name,version:db.version});
      }
      if(action==='data') {
        requireThat(keys(b,'method route query body') && allowed(b,!!s.child) && !!writer===(b.method==='POST'),403);
        let result;
        if(b.route==='settings/tabs' && valid(b.body.saveId)) {
          const {saveId}=b.body;
          const workspaces=s.saves.get(saveId) || new Set();
          requireThat(!s.used.has(saveId) && !workspaces.has(s.row.id) && s.receipt?.state!=='pending');
          workspaces.add(s.row.id);
          s.saves.set(saveId,workspaces);
          receipt=s.receipt={run:s.run,saveId,state:'pending',until:Date.now()+120000};
        }
        // Keep the original request and installation grant live through merge dispatch.
        const currentUpdate=()=>{
          auth();
          const current=registry.snapshot();
          present(s,current);
          return writer===s && s.writes===1 && !s.uncertain && !s.child &&
            s.row.id==='installation' && s.row.root===install && current.version===db.version &&
            sessions.get(h['x-workspace'])===s && !req.aborted && !res.destroyed;
        };
        try { result=await (s.child?s.child.call(b):internal(b,async()=>{
          const current=await registry.snapshotAsync();
          auth();
          present(s,current);
          if(b.route==='update' && b.body?.action==='apply') return currentUpdate;
        })); }
        catch(e) {
          if(writer) s.uncertain=true;
          if(receipt) receipt.state='unknown';
          throw e;
        }
        if(receipt) {
          receipt.state=result.code===200 && result.value.tabs?.saveId===receipt.saveId ? 'committed' :
            [400,403,409].includes(result.code) ? 'rejected' : 'unknown';
        }
        auth();
        try { present(s,await registry.snapshotAsync()); auth(); }
        catch(e) {
          if(!receipt) throw e;
          return send(res,200,{state:receipt.state});
        }
        result.validateRead?.();
        return send(res,200,result);
      }
      if(action==='preview') {
        requireThat(keys(b,'version input') && db.version===b.version && keys(b.input,'op id root name') &&
          [b.input.root,b.input.name].every(x=>typeof x==='string') && (b.input.id===null||typeof b.input.id==='string'),400);
        const id=uid(),plan=registry.propose(db,b.input,id),ticket=uid();
        s.ticket={...b,id,plan,ticket,until:Date.now()+60000,generation:s.generation};
        const expected=b.input.op==='select'?null:registry.hash(registry.postimage(db,plan.index,plan.data));
        return send(res,200,{ticket,expected,row:plan.row,old:plan.old,proof:plan.proof});
      }
      if(action==='switch'||action==='apply') {
        const t=s.ticket;
        requireThat(t && t.generation===s.generation && t.ticket===b.ticket && t.until>Date.now());
        s.ticket=null;
        const local=t.plan.proof?.rights==='read-tabs';
        requireThat(!local || h['x-trust']==='confirmed',403);
        if(action==='switch') {
          requireThat(t.input.op==='select');
          const record=await transition(s,b,t);
          installed();
          return send(res,200,record);
        }
        requireThat(keys(b,'ticket') && t.input.op!=='select');
        const result=await registry.lockedAsync(async current=>{
          present(s,current);
          requireThat(current.version===t.version);
          const p=registry.propose(current,t.input,t.id);
          requireThat(same(p,t.plan));
          if(p.old && p.old.id!==p.row?.id) for(const session of sessions.values())
            requireThat(session.row?.id!==p.old.id && session.preparing!==p.old.id,423);
          await registry.commitAsync(current,p.index,p.data);
          const after=await registry.snapshotAsync(true);
          requireThat(after.version===registry.hash(registry.postimage(current,p.index,p.data)));
          return list(s,after);
        });
        return send(res,200,result);
      }
      requireThat(false,403);
    } catch(e) {
      // AP-135: 접근 권한을 확인하지 못했으면 503이다(win-acl.js). 접근은 409와 똑같이 거부한다.
      // 첫 연결은 세션을 만들지 못했으므로 같은 seed로 다시 시도할 수 있게 되돌린다. 유효 시간은 늘리지 않는다.
      if(e.status===503 && seed) seeds.set(seed,grant);
      // workspace-shell.html은 첫 공간을 열 때 preview의 409만 다시 시도한다. 그래서 preview는 409로 둔다.
      if(e.status===503 && action==='preview') e.status=409;
      return send(res,receipt?503:e.status||409,{error:'작업 공간과 설정을 다시 확인하세요.'}); }
    finally { if(writer) writer.writes--; }
  }
  return {page,handle,close() {
    clearInterval(timer);
    for(const s of sessions.values()) s.until=0;
    sweep();
  }};
}
module.exports={create,allowed};
