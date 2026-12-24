'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict'),test=require('node:test');
const {randomUUID:uuid}=require('node:crypto');
const {fork}=require('node:child_process');
const {once}=require('node:events');
const {isolatedEnv}=require('./helpers/isolated-env');
const source=path.resolve(__dirname,'..');
function fixture(base,letter,port,mode) {
  const root=path.join(base,letter);
  for(const d of ['platform','settings','ledger','decisions','runs/MC-1','reports']) fs.mkdirSync(path.join(root,d),{recursive:true});
  const write=(file,value)=>fs.writeFileSync(path.join(root,file),typeof value==='string'?value:JSON.stringify(value));
  write('decisions/D901.md','---\nproject: demo\nstatus: answered\n---\n## 질문\nOnly-'+letter+'\n');
  write('projects.md','| demo | ledger/demo.md | sample | | | |\n');
  write('ledger/demo.md','## MC-1 Only-'+letter+'\n- 상태: 진행 중\n- 사용자 할 일: 확인 runs/MC-1/report.md\n');
  write('runs/MC-1/report.md','Only-'+letter);
  write('reports/2026-12-17.jsonl',[{kind:'sync',...(letter==='A'?{}:{device:'DEVICE_CANARY',path:'/private/INTERNAL_CANARY'}),note:'Only-'+letter},
    {kind:'sync',act:'lost',by:'BY_CANARY_'+letter},
    {kind:'sync',act:'take',from:'FROM_CANARY_'+letter,pulled:3}
  ].map(row=>JSON.stringify(row)).join('\n'));
  write('settings/device.json',{port,mode,id:'DEVICE_CANARY',folder:path.join(base,'forbidden')});
  write('settings/integrations.json',{code:'none',mail:'none',chat:'none',docs:'none'});
  write('platform/config.json',{agents:{pm:'pm',worker:({A:'claude',B:'codex',C:'antigravity'})[letter],orchestrator:'lead',collector:'collector'}});
  if(letter!=='A') write('platform/server.js',"throw Error('foreign code')");
  return root;
}
function boot() {
  const http=require('node:http'),cp=require('node:child_process');
  const listen=http.Server.prototype.listen,launch=cp.fork;
  const root=process.cwd();
  http.Server.prototype.listen=function(port,host) {
    return listen.call(this,port,host,()=>process.send({port:this.address().port}));
  };
  cp.spawnSync=()=>({status:1,stdout:'',stderr:''});
  // AP-135: 접근 확인(win-acl.js)도 spawn을 쓴다. 그 PowerShell만 실행하고 나머지 외부 명령은 막는다.
  const spawn=cp.spawn,acl=require(path.join(root,'platform/win-acl')).POWERSHELL;
  cp.spawn=(bin,...rest)=>{if(bin===acl) return spawn(bin,...rest);throw Error('external disabled');};
  let fault,held,offset=0;
  const now=Date.now,rename=fs.renameSync;
  Date.now=()=>now()+offset;
  process.on('message',m=>{
    if(m.advance) offset+=m.advance;
    if(held && m.fault==='resume') { held(); held=null; }
    fault=m.fault;
    process.send({ack:true});
  });
  fs.renameSync=(from,to)=>{
    if(fault==='before') throw Error('pre');
    rename(from,to);
    if(fault==='after') throw Error('post');
  };
  cp.fork=(file,args,opts)=>{
    if(fault==='launch') throw Error('launch');
    assert.equal(file,path.join(root,'platform/workspace-session.js'));
    assert.equal(opts.cwd,root);assert.equal(opts.execPath,process.execPath);
    assert.deepEqual(opts.execArgv,[]);assert.deepEqual(args,[]);
    assert.deepEqual(Object.keys(opts.env).sort(),['AI_TEAM_LOCAL','AI_TEAM_ROOT','NOTIFY','SWEEP_MS']);
    assert.deepEqual(opts.stdio,['ignore','ignore','ignore','ipc']);
    const child=launch(file,args,opts);
    const send=child.send.bind(child);
    child.send=m=>{
      if(fs.existsSync('probe')) {
        fs.appendFileSync('trace','child '+m.call.method+' /api/'+m.call.route+'\n');
        const {id,run,row,proof}=m;
        return child.emit('message',{id,identity:{run,row,proof},result:{code:200,value:{sync:[]}}});
      }
      if(fault==='hold' && m.call.method==='POST') {
        held=()=>send(m);
        return process.send({waiting:true});
      }
      if(fault==='delay' && m.call.method==='POST') {
        process.send({waiting:true});
        return setTimeout(()=>send(m),300);
      }
      if(fault==='timeout') return;
      return send(m);
    };
    process.send({child:child.pid});
    return child;
  };
  global.fetch=()=>{throw Error('external disabled');};
  require(path.join(root,'platform/server'));
  process.once('disconnect',()=>process.exit());
}
async function lab(base) {
  const home=path.join(base,'home');fs.mkdirSync(home,{mode:0o700,recursive:true});
  const probe=require('node:net').createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const cliProbe=require('node:net').createServer().listen(0,'127.0.0.1');
  await once(cliProbe,'listening');
  const cliPort=cliProbe.address().port;
  await new Promise(resolve=>cliProbe.close(resolve));
  const A=fixture(base,'A',port,'local'),B=fixture(base,'B',cliPort,'folder'),C=fixture(base,'C',27102,'git');
  for(const file of fs.readdirSync(source).filter(x=>/\.(js|html)$/.test(x)).concat('integrations'))
    fs.cpSync(path.join(source,file),path.join(A,'platform',file),{recursive:true});
  // Instrument only this temporary server. Stop before any business handler.
  if(process.argv[2]!=='browser') {
    const file=path.join(A,'platform/server.js');
    const code=fs.readFileSync(file,'utf8');
    const stamp='pageWriteAt = Date.now();';
    const guard='    if (LOCAL) {';
    const pos=code.indexOf(guard,code.indexOf(stamp));
    assert.ok(pos>0 && code.includes(stamp));
    const hook=`    if(!LOCAL && fs.existsSync('probe')) {
      fs.appendFileSync('trace','dispatch '+req.method+' '+url.pathname+'\\n');
      return send(res,200,{});
    }
`;
    fs.writeFileSync(file,code.slice(0,pos).replace(stamp,"{ pageWriteAt = Date.now(); if(fs.existsSync('probe')) fs.appendFileSync('trace','stamp\\n'); }")+hook+code.slice(pos));
  }
  const child=fork(__filename,['boot'],{cwd:A,execArgv:[],env:isolatedEnv(home,{PORT:String(port),NOTIFY:'off',SWEEP_MS:'0',TEST_MARK:'ENV_CANARY'})});
  const children=[];
  child.on('message',m=>{if(m.child) children.push(m.child);});
  await once(child,'message');
  return {child,A,B,C,home,children,url:'http://127.0.0.1:'+port};
}
if(process.argv[2]==='heartbeat') {
  let tick=0;
  process.on('disconnect',()=>process.exit());
  setInterval(()=>process.send({tick:++tick,id:process.pid,root:process.cwd()}),25);
} else if(process.argv[2]==='boot') boot();
else if(process.argv[2]==='browser') {
  lab(fs.realpathSync(process.argv[3])).then(({url,child})=>{
    console.log(url);
    process.on('SIGTERM',()=>child.disconnect());
    process.stdin.once('data',()=>child.disconnect());
  });
} else {
const table={
    GET:'update state load version metrics resources restart-safety report stars doc structure shutdown day project-ops team team/operation guides guide sync sync/received sync/conflict integrations',
    POST:'update page/editing auto-restart restart-failed/dismiss screen-check/done project-ops team/preview team/apply guide/save guide/ask queue/first sync integrations settings/tabs deploy/mark alerts/ack decisions/D1/answer report/digest shutdown todo/done todo/ask review/skip request request/approve request/drop collect pr/request worker/stopped'
  };
test('managed transport matrix',()=>{
  const {allowed}=require('../workspace-session');
  for(const [method,paths] of Object.entries(table)) for(const route of paths.split(' ')) {
    const call={method,route,body:method==='POST'?(route==='update'?{action:'check'}:{}):null,query:{}};
    assert.ok(allowed(call,false),route);
    assert.equal(!!allowed(call,true),method==='POST'?route==='settings/tabs':'state load version doc structure report integrations'.split(' ').includes(route),route);
    assert.ok(!allowed({...call,query:{workspaces:'1'}},false));
    assert.ok(!allowed({...call,route:'../'+route},false));
  }
  assert.ok(allowed({method:'GET',route:'team',query:{project:'demo'},body:null},false));
});
test('managed sessions',async t=>{
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'switch-')));
  const {child,A,B,C,home,children,url}=await lab(base);
  t.after(async()=>{child.disconnect();await once(child,'exit');fs.rmSync(base,{recursive:true,force:true});});
  const worker=fork(__filename,['heartbeat'],{cwd:A,env:isolatedEnv(home),execArgv:[]});
  t.after(()=>worker.disconnect());
  const [initial]=await once(worker,'message');
  const continuity=async()=>{
    const [m]=await once(worker,'message');
    assert.equal(m.id,initial.id);assert.equal(m.root,A);assert.ok(m.tick>initial.tick);
    initial.tick=m.tick;
  };
  const fault=async(fault,advance=0)=>{
    child.send({fault,advance});assert.ok((await once(child,'message'))[0].ack);
  };
  const headers={origin:url,'sec-fetch-site':'same-origin','sec-fetch-dest':'empty','x-decision-page':'1','content-type':'application/json'};
  async function post(action,body,a={},extra={}) {
    const h={...headers,...(a.doc && {'x-workspace':a.doc,'x-access':a.secret,'x-generation':String(a.generation),'x-recovery':a.recovery,'x-run':a.run}),...extra};
    if(body.method==='POST') h['x-write']='1';
    const res=await fetch(url+'/api/workspaces/'+action,{method:'POST',headers:h,body:JSON.stringify(body)});
    return {code:res.status,...await res.json()};
  }
  async function open() {
    const seed=await new Promise((resolve,reject)=>{
      require('node:http').get(url,{headers:{'sec-fetch-mode':'navigate','sec-fetch-dest':'document'}},res=>{
        let html='';res.on('data',s=>html+=s);res.on('end',()=>resolve(html.match(/"seed":"([^"]+)"/)?.[1]));
      }).on('error',reject);
    });
    assert.ok(seed);
    const a=await post('bootstrap',{seed});assert.equal(a.code,200);
    assert.equal((await post('bootstrap',{seed})).code,403);
    return a;
  }
  const a=await open(),second=await open();
  const wrong=await fetch(url+'/api/state',{headers:{'x-workspace':'invalid'}});
  assert.equal(wrong.status,403);
  const forged=await fetch(url+'/api/workspaces/bootstrap',{method:'POST',body:'{}'});
  assert.equal(forged.status,403);
  const invalidHost=await new Promise((resolve,reject)=>{
    require('node:http').get(url,{headers:{host:'example.invalid'}},r=>{r.resume();resolve(r.statusCode)}).on('error',reject);
  });
  assert.equal(invalidHost,403);
  const list=(s=a)=>post('list',{},s);
  const preview=async(op,id=null,root='',name='',s=a)=>post('preview',{input:{op,id,root,name},version:(await list(s)).version},s);
  const trust={'x-trust':'confirmed'};
  const apply=(p,s=a)=>post('apply',{ticket:p.ticket},s,trust);
  const select=async(id,s=a)=>{
    const p=await preview('select',id,'','',s);assert.equal(p.code,200);
    const b={ticket:p.ticket,request:uuid(),version:(await list(s)).version,next:uuid(),target:id};
    const old={...s};
    const r=await post('switch',b,s,trust);
    assert.equal(r.state,'committed','switch '+id+' '+r.code);
    const status={request:b.request,start:s.generation};
    const record=await post('status',status,old);
    assert.equal(record.state,'committed');
    assert.equal(record.secret,undefined);
    assert.equal((await post('status',status,s===a?second:a)).code,403);
    assert.equal((await post('switch',b,old,trust)).code,409);
    Object.assign(s,{generation:record.generation,run:record.run,secret:b.next});
    return old;
  };
  const data=(route='state',query={},body=null,s=a)=>post('data',{method:body?'POST':'GET',route,query,body},s);
  async function probe(local,stale) {
    const marker=path.join(A,'probe'),trace=path.join(A,'trace');
    fs.writeFileSync(marker,'');
    async function attempt(method,route,session,code,expected=[],query={}) {
      fs.writeFileSync(trace,'');
      const body=method==='POST'?(route==='settings/tabs'?{saveId:uuid()}:route==='update'?{action:'check'}:{}):null;
      const result=await data(route,query,body,session);
      assert.equal(result.code,code,route);
      assert.deepEqual(fs.readFileSync(trace,'utf8').split('\n').filter(Boolean),expected,route);
      if(code!==200) assert.doesNotMatch(JSON.stringify(result),/Only-|CANARY/);
    }
    try {
      for(const [method,paths] of Object.entries(table)) for(const route of paths.split(' ')) {
        const permit=!local || (method==='GET'?'state load version doc structure report integrations'.split(' ').includes(route):route==='settings/tabs');
        const events=[(local?'child':'dispatch')+' '+method+' /api/'+route];
        if(!local && method==='POST' && route!=='page/editing') events.unshift('stamp');
        await attempt(method,route,a,permit?200:403,permit?events:[]);
        if(stale) await attempt(method,route,stale,409);
      }
      await attempt('GET','update',a,local?403:200,local?[]:['dispatch GET /api/update'],{blocks:'1'});
      await attempt('GET','update',a,403,[],{blocks:'0'});
      for(const body of [{action:'check'},{action:'seen',version:'0.7.6'},{action:'on'},{action:'off'},{action:'apply',commit:'a'.repeat(40)}]) {
        fs.writeFileSync(trace,'');
        assert.equal((await data('update',{},body)).code,local?403:200);
        assert.equal(fs.readFileSync(trace,'utf8'),local?'':'stamp\ndispatch POST /api/update\n');
      }
      await attempt('GET','state',a,403,[],{workspaces:'1'});
      await attempt('POST','request',{...a,run:uuid()},409);
    } finally { fs.unlinkSync(marker); }
  }
  const check=async letter=>{
    const r=await data();
    const home=await data('state',{view:'home'});
    assert.equal(home.code,200);
    assert.match(JSON.stringify(home.value.projects),new RegExp('Only-'+letter));
    assert.doesNotMatch(JSON.stringify(home.value),/DEVICE_CANARY|ENV_CANARY|localRoot/);
    const summary=await data('state',{view:'summary'});
    assert.equal(summary.value.decisions[0].sections['질문'],'Only-'+letter);
    assert.equal((await data('state',{decision:'D901'})).value.decision.sections['질문'],'Only-'+letter);
    const notice=await data('state',{view:'version'});
    assert.deepEqual(Object.keys(notice.value),['version']);
    assert.equal((await data('state',{kind:'decision',q:'Only-'+letter})).value.rows.length,1);
    assert.equal(r.code,200);assert.equal(r.value.projects[0].tasks[0].title,'Only-'+letter);
    assert.equal(r.value.roleDefaults.worker.service,({A:'claude',B:'codex',C:'antigravity'})[letter]);
    assert.doesNotMatch(JSON.stringify(r.value),/DEVICE_CANARY|ENV_CANARY|localRoot/);
    assert.equal((await data('doc',{path:'runs/MC-1/report.md'})).value.text,'Only-'+letter);
    const report=(await data('report',{date:'2026-12-17'})).value;
    assert.equal(report.sync[0].note,'Only-'+letter);
    assert.deepEqual(report.sync.map(x=>x.act),['','lost','take']);
    assert.equal(String(report.sync[2].pulled),'3');
    if(letter==='A') assert.deepEqual(report.sync.slice(1).map(x=>x.note),['BY_CANARY_A','FROM_CANARY_A']);
    else assert.doesNotMatch(JSON.stringify(report),/DEVICE_CANARY|INTERNAL_CANARY|BY_CANARY|FROM_CANARY/);
  };
  await select('installation');await check('A');await probe(false);
  // Both transports use the real handler, synthetic installation and no connectors.
  const tabFile=path.join(A,'settings/tabs.json');
  const connector=path.join(A,'settings/integrations.json');
  const initialConnector=fs.readFileSync(connector);
  const sharedId=uuid();
  async function checkKeys(endpoint,requestHeaders,file,body,envelope=x=>x) {
    const before=fs.existsSync(file)?fs.readFileSync(file):null;
    for(const key of ['order','ord\\u0065r']) {
      const raw=JSON.stringify(envelope(body)).replace('"order":','"'+key+'":[],"order":');
      const response=await fetch(endpoint,{method:'POST',headers:requestHeaders,body:raw});
      assert.equal(response.status,400);
      assert.deepEqual(fs.existsSync(file)?fs.readFileSync(file):null,before);
    }
  }
  for(const managed of [false,true]) {
    const sendTabs=async body=>{
      if(managed)return (await data('settings/tabs',{},body)).code;
      return (await fetch(url+'/api/settings/tabs',{method:'POST',headers,body:typeof body==='string'?body:JSON.stringify(body)})).status;
    };
    const state=async()=>managed?(await data()).value:(await (await fetch(url+'/api/state')).json());
    const read=async()=>{const s=await state();assert.equal(s.integrations.features.prTab,false);return s.tabs;};
    const old=async(extra={})=>({baseRevision:(await read()).revision,saveId:uuid(),start:'',hidden:['later'],order:['future','mine'],...extra});
    const stale=await old();
    if(managed) await checkKeys(url+'/api/workspaces/data',{...headers,'x-workspace':a.doc,'x-access':a.secret,
      'x-generation':String(a.generation),'x-recovery':a.recovery,'x-run':a.run,'x-write':'1'},tabFile,stale,
      body=>({method:'POST',route:'settings/tabs',query:{},body}));
    else await checkKeys(url+'/api/settings/tabs',headers,tabFile,stale);
    assert.equal(await sendTabs(await old()),200);
    assert.deepEqual((await read()).workTypes,['general']);
    assert.equal(await sendTabs(stale),409);
    fs.writeFileSync(tabFile,'{"start":""}');
    assert.equal(await sendTabs(await old()),200);
    assert.ok(!Object.hasOwn(await read(),'workTypes'));
    const prior=await old();
    const workTypes=['development','design'];
    const request={baseRevision:prior.baseRevision,saveId:uuid(),workTypes};
    assert.equal(await sendTabs(request),200);
    assert.deepEqual((await read()).order,['future','mine']);
    assert.deepEqual((await read()).hidden,['later']);
    assert.equal(await sendTabs(await old({saveId:request.saveId})),409);
    assert.equal(await sendTabs(prior),409);
    assert.equal(await sendTabs(await old()),200);
    const edit=await old({saveId:managed?sharedId:uuid(),start:'mine',workTypes:['design']});
    assert.equal(await sendTabs(edit),200);
    assert.equal(await sendTabs(await old({workTypes:['planning']})),200);
    const snapshot=await read(), bytes=fs.readFileSync(tabFile);
    assert.deepEqual(snapshot.workTypes,['planning']);
    assert.equal(await sendTabs({...edit,baseRevision:snapshot.revision}),409);
    assert.deepEqual(fs.readFileSync(tabFile),bytes);
    assert.deepEqual(await read(),snapshot);
    assert.equal(await sendTabs(await old({workTypes})),200);
    const good=fs.readFileSync(tabFile);
    assert.deepEqual(JSON.parse(good).workTypes,workTypes);
    assert.deepEqual((await read()).workTypes,workTypes);
    assert.equal(await sendTabs(await old({extra:true})),managed?403:400);
    if(!managed)assert.equal(await sendTabs(JSON.stringify(await old()).replace('{','{"start":"mine",')),400);
    const invalid=[[],null,42,'general',['development',false],['design','design'],['bad'],['__proto__'],['general\n'],[['design']],{}];
    for(const value of invalid)assert.equal(await sendTabs(await old({workTypes:value})),400);
    assert.deepEqual(fs.readFileSync(tabFile),good);
    const fallback=await old();
    for(const bad of ['{}','{','{"hidden":[0]}','{"start":null}','{"start":"","saveId":42}',
      '{"start":"","st\\u0061rt":"mine"}',Buffer.of(255),...invalid.map(workTypes=>JSON.stringify({start:'',workTypes}))]){
      fs.writeFileSync(tabFile,bad);
      const broken=await read();
      assert.equal(broken.saved,false);assert.equal(broken.revision,null);
      assert.equal(await sendTabs(await old()),400);
      assert.equal(await sendTabs({...fallback,saveId:uuid()}),409);
      assert.deepEqual(fs.readFileSync(tabFile),Buffer.from(bad));
    }
    fs.writeFileSync(tabFile,good);
    assert.deepEqual((await read()).workTypes,workTypes);
    assert.deepEqual(fs.readFileSync(connector),initialConnector);
    fs.unlinkSync(tabFile);
  }
  const change=(file,extra)=>{
    const original=fs.readFileSync(file);
    fs.writeFileSync(file,JSON.stringify({...JSON.parse(original),...extra}));
    return ()=>fs.writeFileSync(file,original);
  };
  for(const [file,values] of [
    ['settings/device.json',{port:27109}],['settings/device.json',{mode:'git'}],
    ['platform/config.json',{agents:{orchestrator:'lead',worker:'claude',pm:'pm',collector:'collector'}}]
  ]) {
    const p=await preview('add',null,B);
    const restore=change(path.join(B,file),values);
    assert.equal((await apply(p)).code,409);
    restore();
  }
  const stale=await preview('add',null,B);
  fs.renameSync(B,B+'.old');fixture(base,'B',JSON.parse(fs.readFileSync(B+'.old/settings/device.json')).port,'folder');
  assert.equal((await apply(stale)).code,409);
  fs.rmSync(B,{recursive:true});fs.renameSync(B+'.old',B);
  const received=path.join(B,'settings/sync-received.json');
  fs.writeFileSync(received,JSON.stringify({seq:1,items:[{}]}));
  assert.equal((await preview('add',null,B)).code,409);fs.unlinkSync(received);
  for(const root of [A,B+'/runs',B+'/../B','relative','//share/test',base+'/missing'])
    assert.notEqual((await preview('add',null,root)).code,200);
  const untrusted=await preview('add',null,B);
  assert.equal((await post('apply',{ticket:untrusted.ticket},a)).code,403);
  assert.equal(children.length,0);
  const modeRestore=change(path.join(B,'settings/device.json'),{mode:'local'});
  assert.equal((await preview('add',null,B)).proof.mode,'local');modeRestore();
  const b=await preview('add',null,B);assert.equal(b.code,200,'B preview');
  assert.equal((await apply(b,second)).code,409);
  assert.equal((await apply(b)).code,200);
  assert.equal(b.expected,(await list()).version,'exact postimage of both registries');
  const restorePort=change(path.join(C,'settings/device.json'),{port:b.row.port});
  assert.equal((await preview('add',null,C)).code,409);restorePort();
  const c=await preview('add',null,C);assert.equal((await apply(c)).code,200);
  const cliPort=b.row.port;
  const standalone=require('node:child_process').spawn(process.execPath,['platform/start.js','--local'],{
    cwd:A,env:isolatedEnv(home,{AI_TEAM_ROOT:B}),stdio:['ignore','pipe','ignore']});
  t.after(()=>standalone.kill());
  await once(standalone.stdout,'data');
  const cliURL='http://127.0.0.1:'+cliPort;
  const prefix=(await (await fetch(cliURL)).text()).match(/data-local="([^"]+)"/)[1];
  const cliApi=(route,body)=>fetch(cliURL+prefix+'/api/'+route,body?{method:'POST',
    headers:{'x-decision-page':'1','content-type':'application/json'},body:JSON.stringify(body)}:{});
  for(const route of ['update','update?blocks=1']) assert.equal((await cliApi(route)).status,403);
  for(const action of ['check','seen','on','off','apply']) assert.equal((await cliApi('update',{action})).status,403);
  const replay=await preview('edit','installation',A,'renamed');
  const old=await select(b.row.id);await check('B');await probe(true,old);
  assert.equal((await data('state',{},null,old)).code,409);
  for(const query of [{view:'home'},{view:'summary'},{view:'version'},{decision:'D901'},{kind:'decision',q:'Only-A'}])
    assert.equal((await data('state',query,null,old)).code,409);
  assert.equal((await fetch(cliURL+'/api/state?view=version')).status,409);
  for(const op of ['request','decisions/D1/answer','auto-restart']) assert.equal((await data(op,{},{})).code,403);
  assert.equal((await data('state',{workspaces:'1'})).code,403);
  await select(b.row.id,second);
  await checkKeys(cliURL+prefix+'/api/settings/tabs',{'x-decision-page':'1'},path.join(B,'settings/tabs.json'),
    {order:['mine'],saveId:uuid(),baseRevision:(await data()).value.tabs.revision});
  assert.equal((await data('settings/tabs',{},{saveId:sharedId,baseRevision:(await data()).value.tabs.revision,workTypes:['general']})).code,200);
  const baseRevision=(await data()).value.tabs.revision;
  const save={baseRevision,saveId:uuid(),start:'mine'};
  const receipt=(saveId,s=second)=>post('receipt',{saveId},s);
  await data('settings/tabs',{},save,second);
  assert.equal((await data()).value.tabs.saveId,save.saveId);
  assert.equal((await data('settings/tabs',{},{...save,saveId:uuid(),start:'usage'})).code,409);
  const baseCLI=(await (await cliApi('state')).json()).tabs.revision;
  assert.equal(baseCLI,(await data()).value.tabs.revision);
  const cliSave={baseRevision:baseCLI,start:'usage',saveId:uuid()};
  assert.equal((await cliApi('settings/tabs',cliSave)).status,200);
  const loser={...cliSave,start:'mine',saveId:uuid()};
  assert.equal((await data('settings/tabs',{},loser)).code,409);
  assert.deepEqual(await receipt(loser.saveId,a),{code:200,state:'rejected'});
  assert.equal((await data()).value.tabs.saveId,cliSave.saveId);
  assert.deepEqual(await receipt(save.saveId),{code:200,state:'committed'});
  assert.equal((await receipt(save.saveId,a)).code,403);
  assert.equal((await receipt(save.saveId,{...second,run:uuid()})).code,409);
  await select(c.row.id);await check('C');await probe(true,old);
  assert.equal((await apply(await preview('remove',b.row.id))).code,423);
  await select('installation');await check('A');await probe(false,old);
  assert.equal((await data('settings/tabs',{},save,old)).code,409);
  assert.equal((await apply(replay)).code,409);
  assert.equal(children.length,3);await continuity();
  const registryDir=path.join(home,'.mission-control',fs.readdirSync(path.join(home,'.mission-control'))[0]);
  const v1=path.join(registryDir,'workspaces.json'),web=path.join(registryDir,'workspace-web.json');
  const pair=()=>[v1,web].map(f=>fs.existsSync(f)?fs.readFileSync(f,'utf8'):null);
  const before=pair();
  const rename=()=>preview('edit',b.row.id,B,'Bee');
  const cancelled=await rename();
  assert.equal((await post('list',{cancel:cancelled.ticket},a)).version,(await list()).version);
  assert.equal((await apply(cancelled)).code,409);
  const locked=await rename();
  fs.mkdirSync(v1+'.lock');
  assert.equal((await apply(locked)).code,409);fs.rmdirSync(v1+'.lock');
  await fault('before');
  assert.equal((await apply(await rename())).code,409);
  assert.deepEqual(pair(),before);
  await fault('after');
  const renamed=await rename();
  await apply(renamed); // discard reply
  assert.equal((await post('list',{cancel:renamed.ticket},a)).version,renamed.expected);
  assert.equal(pair()[1],before[1]);assert.equal(JSON.parse(pair()[0]).entries[0].name,'Bee');
  await fault();
  const pending=await preview('edit',b.row.id,B,'Different');
  assert.equal((await apply(await preview('edit','installation',A,'Home',second),second)).code,200);
  assert.equal((await apply(pending)).code,409);
  assert.notEqual((await list()).version,pending.expected);
  const switchRequest=async(s,id)=>{
    const p=await preview('select',id,'','',s);
    const request=uuid();
    const result=await post('switch',{ticket:p.ticket,request,next:uuid(),target:id,version:(await list(s)).version},s,trust);
    assert.equal(result.state,'rejected');
    return {start:s.generation,request};
  };
  await fault('launch');await switchRequest(a,c.row.id);await check('A');
  await fault('timeout');const expired=await switchRequest(a,c.row.id);await continuity();
  assert.equal((await post('status',expired)).code,403);
  await fault(null,121000);assert.equal((await post('status',expired,a)).code,403);
  const latest=(await data('state',{},null,second)).value.tabs;
  await fault('delay');
  const paused=once(child,'message');
  const saving=data('settings/tabs',{},{baseRevision:latest.revision,start:'mine',saveId:uuid()},second);
  assert.ok((await paused)[0].waiting);
  await switchRequest(second,c.row.id);
  const updated=await saving;assert.equal(updated.code,200);
  assert.notEqual(latest.revision,updated.value.tabs.revision);
  await fault();
  const req=require('node:http').request(url+'/api/workspaces/data',{method:'POST',headers:{
    ...headers,'sec-fetch-mode':'cors','x-write':'1','x-workspace':second.doc,'x-run':second.run,
    'x-generation':String(second.generation),'x-access':second.secret}});
  const response=once(req,'response');
  req.write('{"method":"POST",');
  await switchRequest(second,c.row.id);
  req.end('"route":"settings/tabs","query":{},"body":{}}');
  const [res]=await response;res.resume();assert.equal(res.statusCode,200);
  assert.equal(fs.existsSync(path.join(A,'settings/tabs.json')),false);
  assert.equal(fs.existsSync(path.join(C,'settings/tabs.json')),false);
  const doc=path.join(B,'runs/MC-1/report.md');
  fs.renameSync(doc,doc+'.old');fs.symlinkSync(path.join(A,'projects.md'),doc);
  assert.equal((await data('doc',{path:'runs/MC-1/report.md'},null,second)).code,409);
  fs.unlinkSync(doc);fs.renameSync(doc+'.old',doc);
  const tabs=path.join(B,'settings/tabs.json');
  fs.renameSync(tabs,tabs+'.old');fs.symlinkSync(path.join(A,'projects.md'),tabs);
  assert.equal((await data('settings/tabs',{},{...save,saveId:uuid()},second)).code,409);
  fs.unlinkSync(tabs);fs.renameSync(tabs+'.old',tabs);
  fs.renameSync(C,C+'.missing');
  assert.equal((await list(second)).code,200);
  assert.equal((await apply(await preview('remove',c.row.id))).code,200);
  fs.renameSync(C+'.missing',C);
  const revision=(await data('state',{},null,second)).value.tabs.revision;
  const admitted={baseRevision:revision,start:'decisions',saveId:uuid()};
  await fault('hold');
  const held=once(child,'message');
  const pendingSave=data('settings/tabs',{},admitted,second);
  assert.ok((await held)[0].waiting);
  const cli=require('node:child_process').spawnSync(process.execPath,['-e',`
    const w=require('./platform/workspaces').forTest;
    w.update(w.read()[0],true);
  `],{cwd:A,env:isolatedEnv(home)});
  assert.equal(cli.status,0);assert.equal((await list(second)).code,409);await check('A');
  assert.notEqual(JSON.parse(fs.readFileSync(tabs)).saveId,admitted.saveId);
  assert.deepEqual(await receipt(admitted.saveId),{code:200,state:'pending'});
  await fault('resume');
  const delivered=await pendingSave;
  assert.equal(JSON.parse(fs.readFileSync(tabs)).saveId,admitted.saveId);
  assert.deepEqual(delivered,{code:200,state:'committed'});
  assert.deepEqual(await receipt(admitted.saveId),delivered);
  const afterRemoval=fs.readFileSync(tabs,'utf8');
  assert.equal((await receipt(uuid())).code,403);
  assert.equal((await data('state',{},null,second)).code,409);
  assert.equal((await data('settings/tabs',{},{baseRevision:require('../tab-settings').load(B).revision,saveId:uuid(),start:'mine'},second)).code,409);
  assert.equal(fs.readFileSync(tabs,'utf8'),afterRemoval);
  assert.deepEqual(await receipt(admitted.saveId),delivered);
  for(const root of [A,C]) assert.ok(!fs.existsSync(path.join(root,'settings/tabs.json')));
  await continuity();
  await fault(null,115000);
  assert.deepEqual(await receipt(admitted.saveId),delivered);
  await fault(null,5001);
  assert.equal((await receipt(admitted.saveId)).code,403);
  assert.equal((await post('release',{},second)).code,200);
  assert.equal((await list(second)).code,403);
  await select(null);
  await apply(await preview('remove','installation'));
  const fresh=await open();assert.deepEqual(fresh.menu.rows,[]);assert.ok(fresh.menu.restore);
  await apply(await preview('restore'));assert.equal((await list()).selected,null);
  const replacement=await preview('edit','installation',B);
  assert.equal((await apply(replacement)).code,200);
  assert.equal(JSON.parse(pair()[0]).entries.length,0);
  const alias=await preview('edit',replacement.row.id,B,'별칭');
  assert.equal(alias.row.id,replacement.row.id);await apply(alias);
  const next=await preview('edit',alias.row.id,C);
  assert.notEqual(next.row.id,alias.row.id);await apply(next);
  await select(next.row.id);await check('C');
  assert.equal((await data('request',{},{})).code,403);
  await select(null);await apply(await preview('restore'));
  await select('installation');await check('A');await continuity();
  const saved=pair();
  // Legacy v1 has no knowledge of the installation alias.
  const colliding={...b.row,name:'A'};
  fs.writeFileSync(v1,JSON.stringify({version:1,entries:[colliding]}));
  const collision=pair();
  const lockedMenu=await open();
  assert.ok(lockedMenu.menu.rows.every(x=>!x.available));
  assert.equal((await preview('select',colliding.id,'','',lockedMenu)).code,409);
  assert.deepEqual(pair(),collision);
  fs.writeFileSync(v1,saved[0]);
  fs.writeFileSync(web,'{');
  assert.equal((await list()).code,409);fs.writeFileSync(web,saved[1]);
  assert.deepEqual(pair(),saved);
  for(const extra of [{origin:'null'},{'sec-fetch-site':'cross-site'},{'x-decision-page':''},{'content-type':'text/plain'}])
    assert.equal((await post('list',{},a,extra)).code,403);
  assert.equal((await post('list',{long:'a'.repeat(100001)},a)).code,413);
  assert.equal((await post('list',[],a)).code,400);
  const wasActive=(await list()).version;
  const pendingAdd=await preview('add',null,B);
  const concurrent=require('node:child_process').spawnSync(process.execPath,['-e',`
    const w=require('./platform/workspaces'),db=w.web.snapshot();
    const plan=w.web.propose(db,{op:'add',name:'',root:process.argv[1],id:null},require('crypto').randomUUID());
    w.forTest.update(plan.row,false,()=>{},db.version);
  `,B],{cwd:A,env:isolatedEnv(home)});
  assert.equal(concurrent.status,0);
  assert.equal((await apply(pendingAdd)).code,409);
  assert.notEqual((await list()).version,wasActive);
  const registered=JSON.parse(pair()[0]).entries[0];
  assert.equal(JSON.parse(pair()[0]).entries.length,1);
  await select(registered.id);
  const own=children.at(-1);
  process.kill(own,'SIGTERM');
  for(let i=0;i<40 && (await list()).code===200;i++) await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal((await list()).code,409);
  assert.equal((await cliApi('state')).status,200);
  assert.equal(standalone.exitCode,null);
  await fault(null,301000);assert.equal((await list()).code,403);
  await continuity();
});
}
