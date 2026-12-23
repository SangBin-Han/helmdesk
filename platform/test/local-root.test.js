'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const {spawn,spawnSync} = require('node:child_process');
const {once} = require('node:events');
const {isolatedEnv} = require('./helpers/isolated-env');

// AP-90: Windows에서 관리자 권한이나 개발자 모드가 없으면 심볼릭 링크를 만들 수 없다(EPERM).
// 그 경우 심볼릭 링크 사례만 건너뛰고 하드 링크 사례는 그대로 시험한다(AP-81과 같은 방식).
const canSymlink = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(),'mc-link-'));
  try { fs.writeFileSync(path.join(d,'x'),''); fs.symlinkSync(path.join(d,'x'),path.join(d,'y')); return true; }
  catch (e) { if (e.code === 'EPERM') { console.log('링크를 만들 권한이 없어 심볼릭 링크 사례를 건너뜀'); return false; } throw e; }
  finally { fs.rmSync(d,{recursive:true,force:true}); }
})();
const links = list => list.filter(link => canSymlink || link !== fs.symlinkSync);
// AP-90: workspaces.js의 storage()와 privatePath()는 process.getuid로 홈 폴더와 파일의 소유자를 확인한다.
// AP-91: Windows 확인은 win-acl.js가 한다. 아래 MC-58 시험은 chmod 권한 비트, HOME, child_process 차단(probe.cjs)에 의존해
// Windows에서는 의미가 없으므로 계속 건너뛰고, Windows 경로는 'Windows: 보호 ACL로 등록' 시험에서 확인한다.
const posixOwner = typeof process.getuid === 'function';
// AP-90: POSIX에서는 start.sh의 exec가 bash를 node로 바꿔 child.pid가 서버 pid다.
// Windows Git Bash에서는 node가 따로 뜬다. 그래서 그 포트를 듣는 프로세스의 pid를 netstat로 읽는다.
function serverPid(child, port) {
  if (process.platform !== 'win32') return child.pid;
  const out = spawnSync('netstat',['-ano','-p','TCP'],{encoding:'utf8'}).stdout || '';
  const line = out.split(/\r?\n/).find(l => l.includes('127.0.0.1:'+port+' ') && / LISTENING /.test(l));
  assert.ok(line,'no listening process on port '+port);
  return Number(line.trim().split(/\s+/).pop());
}

test('로컬 시작 경로에서 개인 → 회사 → 개인 설정과 쓰기를 분리한다', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mc52-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const home = path.join(dir,'personal'), work = path.join(dir,'work space');
  const source = path.resolve(__dirname,'..');
  async function fixture(root, name, agent) {
    const socket = net.createServer().listen(0,'127.0.0.1');
    await once(socket,'listening');
    const port = socket.address().port;
    socket.close();
    for (const d of ['platform','settings','ledger']) fs.mkdirSync(path.join(root,d),{recursive:true});
    fs.writeFileSync(path.join(root,'projects.md'),'');
    fs.writeFileSync(path.join(root,'ledger',name+'.md'),'');
    fs.writeFileSync(path.join(root,'platform/config.json'),JSON.stringify({agents:{orchestrator:agent,worker:agent,pm:agent,collector:agent}}));
    fs.writeFileSync(path.join(root,'settings/device.json'),JSON.stringify({port,mode:'git'}));
    return port;
  }
  const p = await fixture(home,'personal','claude'), w = await fixture(work,'work','codex');
  assert.notEqual(p,w);
  fs.copyFileSync(path.join(source,'../start.sh'),path.join(home,'start.sh'));
  for(const sub of ['','integrations']) {
    fs.mkdirSync(path.join(home,'platform',sub),{recursive:true});
    for(const file of fs.readdirSync(path.join(source,sub)).filter(f=>f.endsWith('.js')||f==='index.html'))
      fs.copyFileSync(path.join(source,sub,file),path.join(home,'platform',sub,file));
  }
  const mock = path.join(dir,'mock.cjs');
  fs.writeFileSync(mock,`
    const fail=()=>{console.trace();require('fs').appendFileSync('../effect','1');process.exit(90)};
    if (process.env.NO_PROFILE_READ) {
      const fs=require('fs'), read=fs.readFileSync;
      fs.readFileSync=function(file,...args){
        if (typeof file==='string' && (file.endsWith('.json') || file.endsWith('.md'))) fail();
        return read.call(this,file,...args);
      };
      require('net').Server.prototype.listen=fail;
    }
    global.fetch=fail;
    require('net').Socket.prototype.connect=fail;
    for(const k of ['spawn','spawnSync','exec','execFile','execSync','execFileSync']) require('child_process')[k]=fail;
    const load=require('module')._load;
    require('module')._load=function(name,...args){if(name==='./sync') fail();return load.call(this,name,...args)};
  `);
  const opts = root => ({cwd:home,env:isolatedEnv(dir,{PATH:process.env.PATH,NODE_OPTIONS:'--require=./../mock.cjs',
    PORT:'1',...(root===undefined?{}:{AI_TEAM_ROOT:root})}),encoding:'utf8',timeout:5000});
  function reject(root,...args) {
    const r=spawnSync('bash',['start.sh',...args],opts(root));
    assert.ifError(r.error);
    assert.equal(r.status,1,r.stderr);
    return r.stderr;
  }
  function refuseBeforeRead(root,pattern) {
    const options=opts(root);
    options.env.NO_PROFILE_READ='1';
    const r=spawnSync('bash',['start.sh','--local'],options);
    assert.equal(r.status,1,r.stderr);
    assert.match(r.stderr,pattern);
  }
  for(const root of ['', 'relative', path.join(dir,'missing'), dir, path.join(home,'ledger')]) reject(root);
  reject(undefined,'--profile','work');
  const snapshot = root => fs.readdirSync(root,{recursive:true}).sort().map(f=>{
    const file=path.join(root,f);
    return [f,fs.statSync(file).isFile()?fs.readFileSync(file,'hex'):null];
  });
  const legacy = path.join(dir,'legacy.cjs');
  fs.writeFileSync(legacy, `
    require('child_process').spawnSync=(_,args)=>{
      if(args[0]==='terminal' && args[1]==='list') return {status:0,stdout:JSON.stringify({result:{terminals:[{handle:'term_'+'a'.repeat(36),worktreePath:process.platform==='darwin'?process.cwd():require('path').resolve('..'),agentIdentity:'claude',title:'CoS',connected:true}]}})};
      if(args[0]==='terminal' && args[1]==='switch') return {status:0,stdout:''};
      if(args[0]!=='status') process.exit(90);
      return {status:0,stdout:JSON.stringify({result:{app:{running:true}}})};
    };
    global.fetch=async url=>{
      if(!url.startsWith('http://127.0.0.1:${p}/')) process.exit(90);
      return {ok:true,json:async()=>({localProfile:!!process.env.COLLISION,lifecycle:{checkedAt:1,orchestrator:'live'},projects:[],decisions:[]})};
    };
  `);
  fs.writeFileSync(path.join(home,"settings/integrations.json"),JSON.stringify({code:"none"}));
  const personalTabs = path.join(home,'settings/tabs.json');
  const workTabs = path.join(work,'settings/tabs.json');
  fs.writeFileSync(personalTabs,'{"start":"personal"}');
  for (const root of [home,work]) {
    fs.mkdirSync(path.join(root,'reports'));
    fs.writeFileSync(path.join(root,'reports/2026-12-17.md'),root===home?'private':'work');
    fs.mkdirSync(path.join(root,'runs/MC-1'),{recursive:true});
    fs.writeFileSync(path.join(root,'runs/MC-1/report.md'),root===home?'private':'work');
  }
  const before = snapshot(home);
  const legacyOpts=opts();
  delete legacyOpts.env.PORT;
  legacyOpts.env.NODE_OPTIONS='--require=./../legacy.cjs';
  assert.equal(spawnSync('bash',['start.sh'],legacyOpts).status,0);
  for (const root of ['.',home]) {
    const env={...legacyOpts.env,AI_TEAM_ROOT:root};
    assert.equal(spawnSync('bash',['start.sh'],{...legacyOpts,env}).status,0);
  }
  legacyOpts.env.COLLISION='1';
  assert.match(spawnSync('bash',['start.sh'],legacyOpts).stderr,/로컬 프로필이 사용 중/);
  // Exercise the real legacy handler without startup, automation or outbound I/O.
  fs.writeFileSync(path.join(dir,'serve.cjs'),`
    const http=require('http'), listen=http.Server.prototype.listen;
    http.Server.prototype.listen=function(port,host) {
      return listen.call(this,port,host,()=>console.log(host+':'+port));
    };
    require('child_process').spawnSync=()=>({status:1,stdout:'',stderr:''});
    require('child_process').spawn=()=>{throw Error('mock legacy worker')};
    const orig=require('module')._load;
    require('module')._load=function(name,...args){
      return name==='./sync'?{create:()=>({view:()=>({mode:'legacy'})})}:orig.call(this,name,...args)
    };
    require('./personal/platform/server');
  `);
  const origin=port=>'http://127.0.0.1:'+port;
  const api=(port,prefix,route,body)=>fetch(origin(port)+prefix+'/api/'+route,body?{
    method:'POST',headers:{'X-Decision-Page':'1','Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  async function serve(root,port,check) {
    const legacy=root==='legacy', options=opts(legacy?undefined:root);
    options.timeout=60000;
    let pid=0;
    if(legacy) Object.assign(options.env,{PORT:String(port),NOTIFY:'off',SWEEP_MS:'0',COLLECT_AT:'off'});
    const child=legacy?spawn(process.execPath,['../serve.cjs'],options):spawn('bash',['start.sh','--local'],options);
    const exit=once(child,'exit');
    let error='';
    child.stderr.on('data',b=>error+=b);
    try {
      const msg=await Promise.race([once(child.stdout,'data').then(([b])=>String(b)),exit.then(()=>error)]);
      assert.ok(msg.includes('127.0.0.1:'+port),msg);
      pid=serverPid(child,port);
      if(!legacy) assert.ok(msg.includes(root||home));
      const html=await (await fetch(origin(port))).text();
      const prefix=html.match(/data-local="(\/local\/[a-f0-9-]+)"/)?.[1]||'';
      assert.equal(Boolean(prefix),!legacy);
      const call=api.bind(null,port,prefix);
      const identity=async()=>{
        const res=await call('state');
        assert.equal(res.status,200,await res.clone().text());
        const s=await res.json();
        assert.equal(s.roleDefaults.worker.service,root===work?'codex':'claude');
        assert.deepEqual(s.projects.map(x=>x.name),[root===work?'work':'personal']);
        if (!legacy) { assert.equal(s.sync,null); assert.equal(s.localRoot,root||home); }
        return s.tabs.start;
      };
      await identity();
      await check({call,identity,prefix,pid});
    } finally {
      if(child.exitCode===null) child.kill('SIGINT');
      // AP-90: Windows에서는 bash를 끝내도 따로 뜬 node 서버가 남아 다음 시험의 포트를 잡는다.
      if(pid && pid!==child.pid) try { process.kill(pid); } catch { /* 이미 끝났다 */ }
      await exit;if(error)console.error(error);
    }
  }
  async function stale(port,prefix) {
    for(const [route,body] of [['state'],['settings/tabs',{start:'wrong'}]]) {
      const res=await api(port,prefix,route,body);
      assert.ok([403,404,409].includes(res.status),route+' stale '+res.status);
      assert.deepEqual(Object.keys(await res.json()),['error']);
    }
  }
  const workBefore=snapshot(work);
  const device=path.join(work,'settings/device.json'), original=fs.readFileSync(device);
  const reuse=()=>fs.writeFileSync(device,JSON.stringify({port:p,mode:'git'}));
  await serve('legacy',p,async personal=>{
    assert.equal(await personal.identity(),'personal');
    assert.match(reject(undefined,'--local'),/EADDRINUSE/);
    reuse();
    assert.match(reject(work,'--local'),/EADDRINUSE/);
    fs.writeFileSync(device,original);
    await serve(work,w,async ({call,pid})=>{
      assert.match(reject(work,'--local'),/EADDRINUSE/);
      assert.equal((await (await call('load')).json()).localProfile,true);
      assert.equal((await call('sync')).status,403);
      for(const route of ['sync','collect','shutdown']) assert.equal((await call(route,{act:'now'})).status,403);
      assert.equal((await (await call('doc?path=runs/MC-1/report.md')).json()).text,'work');
      for(const link of links([fs.symlinkSync,fs.linkSync])) {
        for(const dest of [workTabs+'.'+pid+'.tmp',workTabs]) {
          link(personalTabs,dest);
          assert.equal((await call('settings/tabs',{start:'mine',saveId:require('crypto').randomUUID(),baseRevision:(await (await call('state')).json()).tabs.revision||'invalid'})).status,409);
          assert.equal(fs.statSync(dest).ino,fs.statSync(personalTabs).ino);
          assert.deepEqual(snapshot(home),before);
          fs.unlinkSync(dest);
        }
      }
      assert.equal((await call('settings/tabs',{start:'mine',saveId:require('crypto').randomUUID(),baseRevision:(await (await call('state')).json()).tabs.revision||'invalid'})).status,200);
      assert.equal(JSON.parse(fs.readFileSync(workTabs)).start,'mine');
    });
    assert.match(reject(undefined,'--local'),/EADDRINUSE/);
    assert.equal(await personal.identity(),'personal');
    assert.deepEqual(snapshot(home),before);
  });
  console.log('persistent legacy identity, occupied ports, exclusive saves and work control passed');
  reuse();
  let retired;
  await serve(work,p,async ({prefix})=>{await stale(p,'');retired=prefix;});
  await serve('legacy',p,async ()=>stale(p,retired));
  await serve(undefined,p,async ({prefix})=>{await stale(p,retired);retired=prefix;});
  await serve(work,p,async ({prefix})=>{await stale(p,retired);retired=prefix;});
  await serve(undefined,p,async ()=>stale(p,retired));
  fs.writeFileSync(device,original);
  assert.equal(JSON.parse(fs.readFileSync(workTabs)).start,'mine');
  console.log('stale state and save refused both ways, legacy and local');
  for(const [to,from] of [['runs','runs'],['runs/MC-1/report.md','runs/MC-1/report.md'],
    ['reports/2026-12-17.md','reports/2026-12-17.md'],['ledger/work.md','ledger/personal.md'],['settings/tabs.json','settings/tabs.json']]) {
    const f=path.join(work,to);
    fs.renameSync(f,f+'.bak');
    for(const link of links(to==='runs'?[fs.symlinkSync]:[fs.symlinkSync,fs.linkSync])) {
      link(path.join(home,from),f);
      refuseBeforeRead(work,/링크/);
      fs.unlinkSync(f);
    }
    fs.renameSync(f+'.bak',f);
  }
  const alias=path.join(dir,'PERSONAL');
  if(fs.existsSync(alias)) {
    const nested=path.join(home,'nested');
    await fixture(nested,'nested','codex');
    for(const root of [alias,path.join(alias,'nested')]) refuseBeforeRead(root,/분리/);
    fs.rmSync(nested,{recursive:true});
    console.log('case aliases refused');
  } else console.log('case-sensitive volume: alias cases skipped');
  assert.deepEqual(snapshot(work).filter(([f])=>f.replace(/\\/g,'/')!=='settings/tabs.json'),workBefore);
  for(const rel of ['platform/config.json','settings/device.json']) {
    const f=path.join(work,rel), old=fs.readFileSync(f);
    fs.writeFileSync(f,'{}');reject(work);
    fs.writeFileSync(f,'{');reject(work);
    fs.unlinkSync(f);reject(work);
    if (canSymlink) { fs.symlinkSync(path.join(home,rel),f);reject(work);fs.unlinkSync(f); }
    fs.writeFileSync(f,old);
  }
  assert.deepEqual(snapshot(home),before);
  assert.equal(fs.existsSync(path.join(dir,'effect')),false);
});

test('등록 목록, 수동 전환, 복구와 포트 재사용', {skip: !posixOwner && 'process.getuid가 없는 OS(Windows): chmod·HOME에 의존하는 POSIX 시험이다. Windows 경로는 아래 Windows 시험에서 확인한다'}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mc58-')));
  const file = (...parts) => path.join(dir,...parts);
  const A=file('A'), B=file('B'), C=file('C'), D=file('D'), home=file('home');
  const write=(f,v)=>fs.writeFileSync(f,typeof v==='string'?v:JSON.stringify(v));
  const read=f=>fs.readFileSync(f,'utf8');
  const json=f=>JSON.parse(read(f));
  const device=root=>path.join(root,'settings/device.json');
  const config=root=>path.join(root,'platform/config.json');
  const tabs=root=>path.join(root,'settings/tabs.json');
  const servers=new Set();
  t.after(async()=>{
    for (const child of servers) if (child.exitCode===null && !child.signalCode) {
      child.kill(); await once(child,'exit');
    }
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const ports=[];
  while (ports.length<4) {
    const socket=net.createServer().listen(0,'127.0.0.1');
    await once(socket,'listening');
    const port=socket.address().port;
    if (!ports.includes(port)) ports.push(port);
    socket.close();
  }
  const [a,b,c,d]=ports;
  fs.mkdirSync(home,{mode:0o700});
  function fixture(root,port,mode,worker) {
    const name=path.basename(root);
    for (const sub of ['platform','ledger','settings','runs/MC-1','reports','requests'])
      fs.mkdirSync(path.join(root,sub),{recursive:true});
    write(path.join(root,'projects.md'),'| demo | ledger/demo.md | sample | | | |\n');
    write(path.join(root,'ledger/demo.md'),'## MC-1 Only-'+name+'\n- 상태: 대기\n');
    write(path.join(root,'runs/MC-1/report.md'),'Only-'+name);
    write(path.join(root,'reports/2026-12-17.jsonl'),{kind:'sync',note:'Only-'+name});
    write(path.join(root,'requests/collect-state.json'),{lastAt:'2026-12-17T00:00:00Z',lastCount:1});
    write(config(root),{agents:{orchestrator:'lead-'+name.toLowerCase(),pm:'pm-'+name.toLowerCase(),worker,collector:'inbox-'+name.toLowerCase()}});
    write(device(root),{port,mode,folder:file('destination'),remote:file('destination'),id:'hidden-device'});
    write(path.join(root,'settings/integrations.json'),{code:'none',mail:'none',chat:'none',docs:'none'});
  }
  fixture(A,a,'local','claude'); fixture(B,b,'folder','codex');
  fixture(C,c,'git','antigravity'); fixture(D,d,undefined,'codex');
  const source=path.resolve(__dirname,'..');
  fs.copyFileSync(path.join(source,'../start.sh'),file('A/start.sh'));
  for (const sub of ['','integrations']) {
    fs.mkdirSync(file('A/platform',sub),{recursive:true});
    for (const f of fs.readdirSync(path.join(source,sub)).filter(f=>f.endsWith('.js')||f==='index.html'))
      fs.copyFileSync(path.join(source,sub,f),file('A/platform',sub,f));
  }
  const registry=path.join(home,'.mission-control',require('crypto').createHash('sha256').update(A).digest('hex'),'workspaces.json');
  const probe=file('probe.cjs');
  write(probe,`
    const fs=require('fs'), path=require('path'), cp=require('child_process'), env=process.env;
    const record=k=>fs.appendFileSync('../trace',k+'\\n');
    const fail=k=>()=>{record('DENY '+k);process.exit(90)};
    if (!env.PIPE) {
      process.stdin.isTTY=process.stdout.isTTY=true;
      const rl=require('readline'), create=rl.createInterface;
      rl.createInterface=o=>create({...o,terminal:false});
    }
    const original=require('module')._load;
    require('module')._load=function(name,...args){
      if(name==='./sync') {
        if (!env.PLAIN) fail('sync')();
        return {create:()=>({view:()=>null})};
      }
      const out=original.call(this,name,...args);
      if(name==='./terminal-display' && !out.instrumented) {
        out.instrumented=true;
        const create=out.createDisplay;
        out.createDisplay=o=>{const run=create(o);return cb=>{record('display');return run(cb)}};
      }
      return out;
    };
    global.fetch=fail('fetch');
    require('net').Socket.prototype.connect=fail('connect');
    require('dgram').createSocket=fail('udp');
    for(const k of ['spawn','exec','execFile','execSync','execFileSync','spawnSync','fork'])
      cp[k]=env.PLAIN ? ()=>{record('mock '+k);throw Error('mock')} : fail(k);
    if(env.PLAIN) cp.spawnSync=()=>{record('mock sync');return {status:1,stdout:'',stderr:''}};
    for(const k of ['readFileSync','readdirSync','openSync','lstatSync','statSync','accessSync','existsSync','realpathSync']){
      const orig=fs[k];
      fs[k]=Object.assign(function(f,...args){
        if(typeof f==='string') {
          const rel=path.relative(path.resolve('..'),path.resolve(f));
          if(rel.startsWith('destination')) fail('target')();
          if(/^([A-D])[/]/.test(rel) && !rel.startsWith('A/platform/') && !['A/CHANGELOG.md','A/VERSION.json'].includes(rel) && env.OWNER && rel[0]!==env.OWNER) fail('other root '+k+' '+rel)();
          if(env.PLAIN && !env.AI_TEAM_ROOT && /^[BCD]([/]|$)/.test(rel)) fail('list read')();
        }
        return orig.call(this,f,...args);
      },orig);
    }
    const listen=require('http').Server.prototype.listen;
    require('http').Server.prototype.listen=function(port,host,cb){
      env.OWNER=path.basename(env.AI_TEAM_ROOT||process.cwd());
      return listen.call(this,port,host,()=>{
        fs.writeFileSync('../roles-'+port,JSON.stringify(require('./A/platform/config').AGENTS));
        if(!env.PLAIN) cb();
        console.log('READY '+port);
      });
    };
    if(env.FAULT){
      const rename=fs.renameSync;
      fs.renameSync=(a,b)=>{if(env.FAULT==='after')rename(a,b);throw Error('simulated rename')};
    }
  `);
  write(file('trace'),'');
  const options=(env={})=>({cwd:A,env:isolatedEnv(home,{PATH:process.env.PATH,NODE_OPTIONS:'--require=../probe.cjs',
    NOTIFY:'off',SWEEP_MS:'0',AUTO_RESTART_MS:'1',COLLECT_AT:'off',...env}),timeout:8000,encoding:'utf8'});
  const register=['--register-local'], select=id=>['--local','--workspace',id];
  const add=(root,name='업무',color='파랑',answer='확인')=>['등록',name,color,root,answer];
  const remove=x=>['등록 해제',x.id,x.name];
  function cli(input,status=0,args=register,env={}) {
    const result=spawnSync('bash',['start.sh',...args],{...options(env),input:input.join('\n')+'\n'});
    assert.ifError(result.error);
    assert.equal(result.status,status,result.stdout+result.stderr);
    return result;
  }
  const url=p=>'http://127.0.0.1:'+p;
  const call=(p,prefix,route,body)=>fetch(url(p)+prefix+'/api/'+route,body?{method:'POST',
    headers:{'X-Decision-Page':'1','Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  async function noManagement(port) {
    for(const op of ['bootstrap','list','detail','preview','apply','switch','status','data','release'])
      assert.equal((await call(port,'','workspaces/'+op,{})).status,403);
  }
  async function start(root,args,env={}) {
    const port=json(device(root)).port;
    const child=spawn(env.PLAIN?process.execPath:'bash',env.PLAIN?['platform/server.js']:['start.sh',...args],{...options(env),timeout:180000});
    servers.add(child);
    let out='';
    child.stdin.end('확인\n');
    await new Promise((resolve,reject)=>{
      child.stdout.on('data',buf=>{out+=buf;if(out.includes('READY '+port)) resolve()});
      child.stderr.on('data',buf=>out+=buf);
      child.once('exit',n=>reject(Error(n+' '+out+read(file('trace')))));
    });
    assert.deepEqual(json(file('roles-'+port)),json(config(env.PLAIN?A:root)).agents);
    const html=await (await fetch(url(port))).text();
    const prefix=html.match(/data-local="(\/local\/[a-f0-9-]+)"/)?.[1]||'';
    if(prefix || env.AI_TEAM_ROOT) await noManagement(port);
    return {html,prefix,port,api:call.bind(null,port,prefix),stop:async()=>{
      if(child.exitCode!==null || child.signalCode) throw Error(read(file('trace')));
      const done=once(child,'exit');child.kill('SIGINT');await done;servers.delete(child);
    }};
  }
  const state=async s=>(await s.api('state')).json();
  const snapshot=root=>fs.readdirSync(root,{recursive:true}).sort().flatMap(f=>{
    const p=path.join(root,f);
    return fs.statSync(p).isFile()?[[f,read(p)]]:[];
  });
  const before=[A,B,C].map(snapshot);
  cli(add(B),1,register,{PIPE:'1'});
  cli(add(B,'업무','파랑','취소'));
  assert.ok(!fs.existsSync(registry));
  const personal=await start(A,[],{PLAIN:'1',PORT:String(a)});
  const list=()=>personal.api('state?workspaces=1');
  assert.deepEqual(await (await list()).json(),{entries:[]});
  const personalState=await state(personal);
  assert.equal(personalState.profileKind,'personal');
  assert.equal(personalState.projects[0].tasks[0].title,'Only-A');
  assert.equal((await (await personal.api('doc?path=runs/MC-1/report.md')).json()).text,'Only-A');
  assert.ok((await (await personal.api('report?date=2026-12-17')).text()).includes('Only-A'));
  assert.match(read(file('trace')),/display\nmock spawn/);
  const legacy=await start(B,[],{AI_TEAM_ROOT:B});
  assert.equal((await state(legacy)).profileKind,'company');
  assert.equal((await legacy.api('state?workspaces=1')).status,403);
  await legacy.stop();
  cli(add(B));
  const entries=()=>json(registry).entries;
  const [work]=entries();
  assert.deepEqual(Object.keys(work).sort(),['color','dev','id','ino','name','port','root']);
  assert.equal(fs.statSync(registry).mode & 0o777,0o600);
  const saved=read(registry);
  const registryDir=path.dirname(registry);
  fs.chmodSync(registryDir,0o770);cli(add(C,'연구실'),1);fs.chmodSync(registryDir,0o700);
  fs.renameSync(registry,registry+'.orig');
  for (const link of [fs.symlinkSync,fs.linkSync]) {
    link(registry+'.orig',registry);
    cli(add(C,'연구실'),1);
    fs.unlinkSync(registry);
  }
  fs.renameSync(registry+'.orig',registry);
  fs.chmodSync(C,0o000);
  try { cli(add(C,'연구실'),1); } finally { fs.chmodSync(C,0o700); }
  cli(['취소'],0,select(work.id));
  cli(['등록 해제',work.id,'다른 이름']);
  cli(add(C,'업무'),1);
  cli(add(C,'연구실','invalid'),1);
  cli(add(C,'연구실'),1,register,{PORT:String(c)});
  const linked=path.join(C,'runs/MC-1/report.md');
  fs.renameSync(linked,linked+'.orig');
  fs.linkSync(path.join(B,'runs/MC-1/report.md'),linked);
  cli(add(C,'연구실'),1);
  fs.unlinkSync(linked);fs.renameSync(linked+'.orig',linked);
  for (const root of [A,dir,home,path.dirname(registry),path.join(A,'ledger'),B,path.join(B,'ledger'),C+'/.','relative',C+'\x1b'])
    cli(add(root,'test'),1);
  fs.symlinkSync(C,file('alias'));cli(add(file('alias'),'alias'),1);fs.unlinkSync(file('alias'));
  for(const name of ['개인','ＰＥＲＳＯＮＡＬ','업무','  ','bad\u202e']) cli(add(C,name),1);
  for(const args of [[...register,'x'],select('bad'),[...select(work.id),'x']]) cli([],1,args);
  cli([],1,select(work.id),{AI_TEAM_ROOT:B});cli([],1,register,{AI_TEAM_PROFILE:'work'});
  const old=json(device(C));
  for (const changes of [{mode:'db'},{mode:'other'},{port:a},{port:4517},{port:b},{port:1023},{port:65536}]) {
    write(device(C),{...old,...changes});cli(add(C,'연구실'),1);
  }
  write(device(C),old);
  const agents=json(config(C));write(config(C),{agents:{...agents.agents,collector:undefined}});
  cli(add(C,'연구실'),1);write(config(C),agents);
  fs.renameSync(B,B+'.old');cli(add(C,'연구실'),1);
  fixture(B,b,'folder','codex');cli(['확인'],1,select(work.id));fs.renameSync(B,B+'.new');fs.renameSync(B+'.old',B);
  const bd=json(device(B));
  for (const changes of [{port:d},{mode:'db'}]) {
    write(device(B),{...bd,...changes});cli(['확인'],1,select(work.id));
  }
  write(device(B),bd);
  const bc=json(config(B));write(config(B),{});cli(['확인'],1,select(work.id));write(config(B),bc);
  fs.chmodSync(registry,0o640);cli(add(C,'연구실'),1);
  const bad=await list();assert.equal(bad.status,409);assert.deepEqual(await bad.json(),{error:'작업 공간 목록을 읽을 수 없습니다.'});
  fs.chmodSync(registry,0o600);
  fs.mkdirSync(registry+'.lock');cli(add(C,'연구실'),1);fs.rmdirSync(registry+'.lock');
  cli(add(C,'연구실'),1,register,{FAULT:'before'});
  assert.equal(read(registry),saved);
  assert.deepEqual(fs.readdirSync(path.dirname(registry)),['workspaces.json']);
  cli(add(C,'연구실','보라'),0,register,{FAULT:'after'});
  const lab=entries()[1];
  assert.equal(lab.name,'연구실');
  assert.ok(!read(registry).includes('destination'));
  assert.ok(!read(registry).includes('hidden-device'));
  const mark=read(file('trace'));
  assert.deepEqual(await (await list()).json(),{entries:[work,lab].map(({id,name,color})=>({id,name,color}))});
  assert.equal(read(file('trace')),mark);
  assert.deepEqual([A,B,C].map(snapshot),before);
  console.log('registration, atomic recovery, personal list bypass and refusal checks passed');
  async function verify(root,x,mode) {
    const server=await start(root,select(x.id));
    assert.ok(server.html.includes('<meta name="workspace" content="'+x.id+'">'));
    const s=await state(server);
    assert.equal(s.profileKind,'company');
    assert.equal(s.roleDefaults.worker.service,json(config(root)).agents.worker);
    assert.deepEqual(s.workspace,{id:x.id,name:x.name,color:x.color,mode});
    assert.equal(s.sync,null);
    assert.ok(!JSON.stringify(s).includes('destination'));
    assert.ok(!JSON.stringify(s).includes('hidden-device'));
    const marker='Only-'+path.basename(root);
    assert.equal(s.projects[0].tasks[0].title,marker);
    assert.equal((await (await server.api('doc?path=runs/MC-1/report.md')).json()).text,marker);
    assert.ok((await (await server.api('report?date=2026-12-17')).text()).includes(marker));
    assert.equal((await server.api('state?workspaces=1')).status,403);
    for(const route of ['page/editing','auto-restart','restart-failed/dismiss','screen-check/done','sync','collect','request','shutdown']) assert.equal((await server.api(route,{act:'now'})).status,403);
    return server;
  }
  const company=await verify(B,work,'folder');
  const collision=cli(['확인'],1,select(work.id));
  assert.match(collision.stderr,/EADDRINUSE/);assert.doesNotMatch(collision.stdout,/http:/);
  assert.equal((await state(company)).workspace.id,work.id);
  await company.stop();
  const labServer=await verify(C,lab,'git');
  assert.equal((await labServer.api('settings/tabs',{start:'mine',saveId:require('crypto').randomUUID(),baseRevision:(await state(labServer)).tabs.revision})).status,200);
  await labServer.stop();
  const again=await verify(C,lab,'git');
  assert.equal((await state(again)).tabs.start,'mine');
  await again.stop();
  assert.deepEqual([A,B].map(snapshot),before.slice(0,2));
  assert.deepEqual(snapshot(C).filter(([f])=>f.replace(/\\/g,'/')!=='settings/tabs.json'),before[2]);
  fs.renameSync(C,C+'.missing');cli(remove(lab));fs.renameSync(C+'.missing',C);
  write(device(D),{port:c});
  const longName='<img src=x onerror=alert(1)> '+ '실'.repeat(42);
  const race=()=>new Promise(resolve=>{
    const child=spawn('bash',['start.sh',...register],options());
    child.stdin.end(add(D,longName).join('\n')+'\n');
    child.on('exit',resolve);
  });
  assert.deepEqual((await Promise.all([race(),race()])).sort(),[0,1]);
  assert.equal(entries().length,2);
  const other=entries()[1];
  assert.notEqual(other.id,lab.id);
  const reuse=await verify(D,other,'local');
  for(const prefix of [labServer.prefix,again.prefix]) {
    for(const [route,body] of [['state'],['settings/tabs',{start:'mine'}]])
      assert.equal((await call(c,prefix,route,body)).status,409);
  }
  assert.ok(!fs.existsSync(tabs(D)));
  await reuse.stop();
  assert.equal((await state(personal)).profileKind,'personal');
  await personal.stop();
  for(const malformed of ['{',{version:1,entries:[work,{...other,id:work.id}]},{version:1,entries:[{...work,id:'bad'}]}]){
    write(registry,malformed);const bytes=read(registry);cli(add(C,'연구실'),1);assert.equal(read(registry),bytes);
  }
  // Verify the fallback without binding a fixed port or starting personal automation.
  const personalDevice=read(device(A));
  write(device(A),{});
  write(file('port.cjs'),`
    const load=require('module')._load;
    require('module')._load=function(name,...args){
      if(name==='./server') process.exit(process.env.PORT==='4517' && process.env.AI_TEAM_LOCAL==='1'?0:91);
      return load.call(this,name,...args);
    };
  `);
  cli([],0,['--local'],{NODE_OPTIONS:'--require=../probe.cjs --require=../port.cjs'});
  write(device(A),personalDevice);
  write(file('normal.cjs'),`
    require('child_process').spawnSync=(_,args)=>{
      if(args[0]==='terminal' && args[1]==='list') return {status:0,stdout:JSON.stringify({result:{terminals:[{handle:'term_'+'a'.repeat(36),worktreePath:process.platform==='darwin'?process.cwd():require('path').resolve('..'),agentIdentity:'lead-a',title:'CoS',connected:true}]}})};
      if(args[0]==='terminal' && args[1]==='switch') return {status:0,stdout:''};
      if(args[0]!=='status') process.exit(91);
      return {status:0,stdout:JSON.stringify({result:{app:{running:true}}})};
    };
    global.fetch=async url=>{
      if(!url.startsWith('http://127.0.0.1:'+process.env.EXPECT+'/')) process.exit(91);
      return {ok:true,json:async()=>({lifecycle:{checkedAt:1,orchestrator:'live'},projects:[],decisions:[]})};
    };
  `);
  cli([],0,[],{NODE_OPTIONS:'--require=../probe.cjs --require=../normal.cjs',PORT:String(d),EXPECT:String(d)});
  const local=await start(A,['--local']);
  assert.equal((await state(local)).profileKind,'personal');
  assert.equal((await local.api('state?workspaces=1')).status,403);
  await local.stop();
  const standalone=await start(B,['--local'],{AI_TEAM_ROOT:B});await standalone.stop();
  const corruptLegacy=await start(B,[],{AI_TEAM_ROOT:B});await corruptLegacy.stop();
  const unknown=await start(B,[],{PLAIN:'1',AI_TEAM_ROOT:B,PORT:String(b)});
  assert.equal((await unknown.api('state?workspaces=1')).status,403);
  await unknown.stop();
  assert.doesNotMatch(read(file('trace')),/DENY/);
  console.log('fresh roles, folder/git, C persistence, stale GET/POST, corrupt registry legacy and zero denied attempts passed');
});

// AP-91 (D310 선택지 1): Windows 소유자·ACL 확인 통합 시험(계획 5절 Windows 1~5). 위의 MC-58 시험은 chmod·HOME·child_process 차단에
// 의존하므로 Windows에서 건너뛰고, 같은 등록·읽기·해제 경로를 이 시험에서 실제 PowerShell과 icacls로 확인한다.
test('Windows: 보호 ACL로 등록·읽기·해제하고 다른 주체의 권한, 접합, 하드 링크를 거부한다', {skip: process.platform !== 'win32' && 'Windows 전용'}, async t => {
  const acl = require('../win-acl');
  const icacls = (...args) => spawnSync(path.join(process.env.SystemRoot,'System32','icacls.exe'),args,{encoding:'utf8'});
  const grant = (...args) => assert.equal(icacls(...args).status,0);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ap91-')));
  const saved = process.env.USERPROFILE;
  const file = require.resolve('../workspaces');
  t.after(() => {
    process.env.USERPROFILE = saved;
    delete require.cache[file];
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const user = acl.inspectSync([dir]).user;
  // 이 PC의 홈 폴더와 같은 모양: 상속 차단, 신뢰 주체 모든 권한, 다른 주체(Users) 수정 권한(규칙 가로 허용).
  // 임시 폴더는 다른 SID의 0x1301ff(하위 삭제 포함)를 상속하므로 그대로 쓰면 홈 규칙에서 거부된다.
  function home(name) {
    const h = path.join(dir,name);
    fs.mkdirSync(h);
    grant(h,'/inheritance:r','/grant:r','*'+user+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F','*S-1-5-32-545:(OI)(CI)M');
    process.env.USERPROFILE = h;
    assert.equal(os.homedir(),h);
    delete require.cache[file];
    return {home:h, ws:require(file)};
  }
  const root = path.join(dir,'root');
  fs.mkdirSync(root);
  const s = fs.lstatSync(root,{bigint:true});
  const entry = {id:require('crypto').randomUUID(),name:'업무',color:'blue',root,dev:String(s.dev),ino:String(s.ino),port:4601};
  const summary = [{id:entry.id,name:entry.name,color:entry.color}];
  const {home:h, ws} = home('home');
  const {read,update} = ws.forTest;
  const base = path.join(h,'.mission-control');
  const sub = path.join(base,require('crypto').createHash('sha256').update(path.resolve(__dirname,'../..')).digest('hex'));
  const registry = path.join(sub,'workspaces.json');
  assert.deepEqual(read(),[]);
  assert.ok(!fs.existsSync(base));

  // 1. 등록·선택·해제가 성공하고 base·dir·파일의 DACL이 보호 상태다.
  update(entry,false,() => {});
  assert.deepEqual(read(),[entry]);
  assert.deepEqual(ws.list(),summary);
  assert.deepEqual(await ws.listAsync(),summary);
  assert.deepEqual(fs.readdirSync(sub),['workspaces.json']);
  const r = acl.inspectSync([base,sub,registry]);
  assert.deepEqual(r.sddl.map((x,i) => acl.allowed(x,['folder','folder','file'][i],user)),[true,true,true]);
  for (const x of r.sddl.slice(0,2)) assert.match(x,/D:P/);
  assert.ok(r.sddl.every(x => !x.includes('BU)')));
  const ok = () => assert.deepEqual(read(),[entry]);

  // 2. dir에 Everyone 수정 권한을 더하면 거부된다.
  grant(sub,'/grant','*S-1-1-0:(M)');
  assert.throws(read,/폴더 권한/);
  await assert.rejects(ws.listAsync(),/폴더 권한/);
  assert.throws(() => update(entry,true),/폴더 권한/);
  grant(sub,'/remove:g','*S-1-1-0');
  ok();

  // 3. base를 접합으로 바꾸면 거부된다(접합은 관리자 권한 없이 만들 수 있다).
  fs.renameSync(base,base+'.real');
  fs.symlinkSync(base+'.real',base,'junction');
  assert.throws(read,/폴더 권한/);
  fs.unlinkSync(base);
  fs.renameSync(base+'.real',base);
  ok();

  // 4. workspaces.json에 하드 링크가 있으면 거부된다.
  fs.linkSync(registry,path.join(dir,'hard'));
  assert.throws(read,/폴더 권한/);
  fs.unlinkSync(path.join(dir,'hard'));
  ok();

  // 5. 홈 폴더에 Users 모든 권한을 더하면 거부된다.
  grant(h,'/grant:r','*S-1-5-32-545:(OI)(CI)F');
  assert.throws(read,/폴더 권한/);
  grant(h,'/grant:r','*S-1-5-32-545:(OI)(CI)M');
  ok();

  update(entry,true);
  assert.deepEqual(read(),[]);
  assert.deepEqual(await ws.listAsync(),[]);

  // 보호 ACL 없이 미리 만든 .mission-control(다른 주체가 먼저 만든 경우와 같은 상속 ACL)은 등록과 읽기에서 거부된다.
  const other = home('home2');
  fs.mkdirSync(path.join(other.home,'.mission-control'));
  assert.throws(() => other.ws.forTest.update(entry,false,() => {}),/폴더 권한/);
  assert.throws(other.ws.forTest.read,/폴더 권한/);
  assert.ok(!fs.existsSync(path.join(other.home,'.mission-control',path.basename(sub),'workspaces.json')));
});

test('등록 ID를 먼저 읽고 기한과 확인 표시를 포함한 모든 브라우저 저장 키를 분리한다', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
  const setup = html.slice(html.indexOf('const workspaceId='), html.indexOf('if(managed) {'));
  const make = Function('document', 'localStorage', 'const managed=null,window={fetch(){}};'+setup+'return browserStore');
  const saved = new Map();
  const store = id => make({querySelector: () => id ? {content:id} : null}, {
    getItem: key => saved.get(key), setItem: (key,value) => saved.set(key,value)
  });
  for (const key of ['aiteam.todoShowDays','mc-collection:company','aiteam.graphFolded']) {
    store(null).setItem(key,'personal');
    store('C').setItem(key,'C');
    assert.equal(saved.get(key),'personal');
    assert.equal(store('C').getItem(key),'C');
    assert.equal(store('D').getItem(key),undefined);
  }
  assert.doesNotMatch(html.replace(setup,''), /\blocalStorage\s*(?:\.|\[)/);
});
