'use strict';
// Run from the isolated application root with Node 24. Never pass a live data path.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const {once} = require('node:events');
const assert = require('node:assert/strict');
const {isolatedEnv} = require('./test/helpers/isolated-env');
const hash = require('node:crypto').createHash('sha256');
for(const file of ['server.js','index.html','workspace-shell.html','verify-core.js']) hash.update(fs.readFileSync(path.join(__dirname,file)));
const candidate = hash.digest('hex').slice(0,16);
const mode = process.argv[2] || '--all';
assert(['--all','--ci','--broken','--ui','--flow'].includes(mode));
const out = fs.mkdtempSync(path.resolve('quality-'));
const outer = fs.mkdtempSync(path.join(out,'tmp-'));
const root = path.join(outer,'root');
fs.mkdirSync(root);
const home = path.join(outer,'home');
fs.mkdirSync(home,{mode:0o700});
const env = isolatedEnv(home,{TMPDIR:outer,TEMP:outer,TMP:outer,SystemRoot:process.env.SystemRoot,
  PATH:path.dirname(process.execPath),NOTIFY:'off',SWEEP_MS:'0',COLLECT_AT:'off',COMPACT_AT:'off'});
const results = [];
const skip = name => results.push({name,status:'SKIP'});
async function check(name, run) {
  try {
    const observation = await run();
    results.push({name,status:'PASS',observation});
  } catch(e) {
    results.push({name,status:'FAIL',error:e.message.slice(0,400)});
    process.exitCode = 1;
  }
  console.log(results.at(-1));
}
function node(name,args) {
  const p = cp.spawnSync(process.execPath,args,{cwd:__dirname,env,timeout:120000,encoding:'utf8'});
  const log = p.stdout + p.stderr;
  fs.writeFileSync(path.join(out,name+'.log'),log);
  assert.equal(p.status,0,p.error?.message || name+'.log');
  if (name==='smoke') assert.match(log,/PASS 5 GET checks/);
  else {
    const count = key => Number(log.match(new RegExp('# '+key+' ([0-9]+)'))?.[1]);
    for (const name of ['40초 동안','응답을 놓친 조회','git이 답하지 않아도','managed sessions','채팅 답 뒤 페이지 답']) {
      assert(log.split('\n').some(line=>/^ok [0-9]+ - /.test(line) && line.includes(name) && !line.includes('# SKIP')),name);
    }
    const skipped = count('skipped');
    assert(count('pass')>0 && count('fail')===0 && count('todo')===0 && count('cancelled')===0);
    assert.equal(skipped,process.platform==='win32'?0:1);
    if (skipped) {
      assert.match(log,/SKIP Windows 전용/);
      skip('Windows ACL (not applicable on this host)');
    }
    return {passed:count('pass'), skipped};
  }
}
function boot() {
  const cp = require('node:child_process');
  require('node:net').Socket.prototype.connect = ()=>{ throw Error('outbound disabled'); };
  cp.spawnSync = () => ({status:1,stdout:'',stderr:''});
  const proto = require('node:http').Server.prototype;
  const listen = proto.listen;
  proto.listen = function(port,host) {
    if(host!=='127.0.0.1' || port!==Number(process.env.PORT)) throw Error('unexpected listener');
    return listen.call(this,port,host,()=>process.send(port));
  };
  process.on('disconnect',()=>process.exit(1));
  require('./platform/server');
}
let child, origin;
async function stop() {
  if(child?.pid && child.exitCode===null && !child.signalCode) {
    const closed = once(child,'close');
    child.kill();
    await closed;
  }
}
async function start() {
  const probe = http.createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  child = cp.spawn(process.execPath,['--permission','--allow-fs-read='+outer,'--allow-fs-write='+outer,
    '-e','('+boot+')()'],{cwd:root,env:{...env,AI_TEAM_ROOT:root,PORT:String(port)},stdio:['ignore','ignore','inherit','ipc']});
  const signal = AbortSignal.timeout(10000);
  await Promise.race([once(child,'message',{signal}),once(child,'exit',{signal}).then(()=>{throw Error('startup failed')})]);
  origin = 'http://127.0.0.1:'+port;
}
function write(file,text) {
  const dest = path.join(root,file);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.writeFileSync(dest,text);
}
function fixture() {
  for (const dir of ['','integrations']) {
    for (const name of fs.readdirSync(path.join(__dirname,dir))) {
      if (!/\.(js|html)$/.test(name)) continue;
      const source = path.join(__dirname,dir,name);
      assert(fs.lstatSync(source).isFile());
      write(path.join('platform',dir,name),fs.readFileSync(source));
    }
  }
  write('settings/integrations.json',JSON.stringify({code:'none',mail:'none',chat:'none',docs:'none'}));
  write('platform/config.json',JSON.stringify({agents:{pm:'codex',worker:'codex',orchestrator:'codex'}}));
  write('projects.md','| 프로젝트 | 작업 목록 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n| demo | ledger/demo.md | demo | | | |\n');
}
const draft = '한글 작업\n/'+'긴경로/'.repeat(40);
const answer = '/api/decisions/D900/answer';
const request = '/api/request';
async function api(route,body,expected=200,source=origin) {
  const res = await fetch(origin+route,{signal:AbortSignal.timeout(5000),redirect:'error',
    ...(body && {method:'POST',headers:{'content-type':'application/json','x-decision-page':'1',origin:source},body:JSON.stringify(body)})});
  assert.equal(res.status,expected,route+' returned '+res.status);
  return res.json();
}
const state = ()=>api('/api/state');
async function flow() {
  fixture();
  await start();
  await api(request,{text:' '},400);
  await api(request,{text:draft},403,'https://invalid.example');
  assert.deepEqual((await state()).requestLog,[]);
  const {id,notify} = await api(request,{text:draft});
  assert.match(id,/^R-\d{8}-\d{6}/);
  assert.equal(notify.sent,false);
  const file = path.join(root,'requests',id+'.md');
  const record = fs.readFileSync(file,'utf8');
  assert(record.includes(draft));
  // Substitute only the coordinator's production of a ledger and a decision.
  write('ledger/demo.md','## MC-1 '+id+' 한글 작업\n- 상태: 진행 중\n');
  write('decisions/D900.md','---\nid: D900\nproject: demo\ntask: MC-1\nkind: plan\nstatus: open\nasked_by: pm\nasked_at: 2026-12-17 10:00\nanswered_by: \nanswered_at: \n---\n\n## 질문\n진행할까요?\n\n## 선택지\n1. 진행\n2. 보류\n\n## 추천\n1번\n\n## 대화\n\n## 답\n');
  async function verify(status) {
    const s = await state();
    assert.equal(s.requestLog.filter(r=>r.id===id).length,1);
    assert.equal(s.requestLog.find(r=>r.id===id).text,draft);
    const task = s.projects[0].tasks[0];
    assert.equal(task?.id,'MC-1','broken ledger lost MC-1');
    assert.equal(task.status,'진행 중');
    assert(task.title.includes(id));
    assert.equal(s.decisions.find(d=>d.id==='D900')?.status,status);
    assert.equal(s.verifiedSessions,false);
  }
  await verify('open');
  if(mode==='--broken') {
    write('ledger/demo.md','malformed\n');
    await verify('open');
    return;
  }
  if(['--ui','--all'].includes(mode)) {
    for (const width of [1280,680]) await check('Aside '+width,async()=>{
      await browser(width);
      const sent = (await state()).requestLog.filter(r=>r.text==='화면 등록 '+width);
      assert.equal(sent.length,1);
      return 'first click, draft, blocked switch, keyboard send, studio, dark';
    });
  } else skip('Aside');
  await api(answer,{choice:9},400);
  await verify('open');
  assert.equal((await api(answer,{choice:1})).ok,true);
  const decision = path.join(root,'decisions/D900.md');
  const saved = fs.readFileSync(decision,'utf8');
  assert(saved.includes('선택지 1. 진행'));
  await api(answer,{choice:2},409);
  await stop();
  await start();
  await verify('answered');
  assert.equal(fs.readFileSync(file,'utf8'),record);
  assert.equal(fs.readFileSync(decision,'utf8'),saved);
  if(mode==='--ui') skip('replay');
  else await check('lost response replay',async()=>{
    const body = JSON.stringify({text:'재시도',requestId:require('node:crypto').randomUUID()});
    const send = ()=>fetch(origin+request,{method:'POST',headers:{'content-type':'application/json','x-decision-page':'1',origin},body,signal:AbortSignal.timeout(5000)});
    const lost = await send();
    await lost.body.cancel();
    assert.equal(lost.status,200);
    const retry = await send();
    const copies = (await state()).requestLog.filter(r=>r.text==='재시도').length;
    assert(retry.status===409 && copies===1,'retry HTTP '+retry.status+', records '+copies+' (expected 409, 1)');
  });
  return '400/403, submitted, open, 400, answered, 409, restarted, unchanged';
}
async function main() {
  console.log(out);
  try {
    if(['--all','--ci'].includes(mode)) {
      await check('smoke',()=>node('smoke',['verify-app.js']));
      await check('regression',()=>node('regression',['--test','--test-reporter=tap','--test-concurrency=1',
        ...['decision-answer','page-connection','workspace-switch','server-nonblocking'].map(n=>'test/'+n+'.test.js')]));
    } else skip('smoke and regression');
    await check('workflow',flow);
    await stop();
    if(mode==='--all') {
      if(fs.existsSync(path.resolve(__dirname,'../quality-bench/bench.cjs'))) await check('External benchmark',benchmark);
      else { skip('External benchmark missing'); process.exitCode=1; }
    } else skip('External benchmark');
  } finally {
    await stop();
    fs.rmSync(outer,{recursive:true,force:true,maxRetries:3});
    const summary = {mode,candidate,status:process.exitCode?'FAIL':mode==='--all'?'PASS':'PARTIAL',node:process.version,os:process.platform,arch:process.arch,date:new Date(),results};
    fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(summary,null,2));
    console.log(JSON.stringify(summary));
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});

function browser(width) {
  const code = `{
    const tab = await openTab('${origin}/');
    try {
      await tab.setViewportSize({width:${width},height:850});
      const el = s=>tab.frameLocator('iframe').locator(s);
      const demand = (v,msg)=>{if(!v) throw Error(msg)};
      await el('#inbox .q').filter({hasText:'진행할까요?'}).first().waitFor({timeout:5000});
      await el('#compose-btn').click({timeout:3000});
      const box = el('#req-text');
      demand(await box.isVisible() && await el('#req-go').isDisabled(),'empty composer');
      await box.fill(${JSON.stringify(draft)});
      await box.press('Escape');
      await tab.keyboard.press('Alt+Shift+n');
      await box.waitFor({timeout:3000});
      demand(await box.inputValue()===${JSON.stringify(draft)},'draft lost');
      demand(await el('html').evaluate(e=>e.scrollWidth<=e.clientWidth),'overflow');
      display(await tab.screenshot());
      await box.press('Escape');
      await tab.locator('#badge').click({timeout:3000});
      await tab.getByRole('button',{name:'빈 화면으로 이동'}).click({timeout:3000});
      await tab.locator('#status').filter({hasText:'저장하거나 취소'}).waitFor({timeout:4000});
      await el('#compose-btn').click({timeout:3000});
      demand(await box.inputValue()===${JSON.stringify(draft)},'switch lost draft');
      await box.fill('화면 등록 ${width}');
      await box.press('Control+Enter');
      await el('#compose-status').filter({hasText:'지시를 기록했습니다'}).waitFor({timeout:5000});
      await box.press('Escape');
      await el('#primary a[href="#more"]').click({timeout:3000});
      await el('[data-choice="studio"]').click({timeout:3000});
      await el('[data-mode="light"]').click({timeout:3000});
      const attr = key=>el('html').getAttribute('data-'+key);
      demand(await attr('theme')==='studio' && await attr('brightness')==='light','theme');
      await el('#brightness-toggle').click({timeout:3000});
      demand(await attr('brightness')==='dark','brightness');
      display(await tab.screenshot());
      console.log('verified-${width}');
    } catch(e) {console.log('FAILED '+e.message)} finally {await closeTab(tab)}
  }`;
  return new Promise((resolve,reject)=>{
    const p = cp.execFile('aside',['repl','--json','--agent','chatgpt','--title','MC95','--file','-'],
      {timeout:45000,maxBuffer:12000000},(err,stdout)=>{
        try {
          const run = JSON.parse(stdout).run;
          const parts = run.content;
          const note = parts.filter(p=>p.type==='text').map(p=>p.text).join('');
          if(err || run.error || !note.includes('verified-'+width)) throw Error(String(run.error || note.split('FAILED ').at(-1).slice(0,350)));
          const images = parts.filter(p=>p.type==='image');
          assert.equal(images.length,2);
          images.forEach((p,i)=>fs.writeFileSync(path.join(out,width+'-'+i+'.jpg'),Buffer.from(p.data,'base64')));
          resolve('verified-'+width);
        } catch(e) { reject(e); }
      });
    p.stdin.on('error',reject);
    p.stdin.end(code);
  });
}

// External benchmark runs from its own isolated copy. Reject missing results and retain only synthetic measurements.
function benchmark() {
  const script = path.resolve(__dirname,'../quality-bench/bench.cjs');
  const p = cp.spawnSync(process.execPath,[script,path.resolve(__dirname,'..'),candidate,'full'],
    {encoding:'utf8',timeout:200000,maxBuffer:8000000});
  if(p.error) throw p.error;
  const data = JSON.parse(p.stdout);
  for(const row of data.runs) if(row.browser?.error) row.browser.error='browser probe failed';
  fs.writeFileSync(path.join(out,'benchmark.json'),JSON.stringify(data,null,2));
  assert.equal(p.status,0,'External benchmark exit '+p.status);
  assert.equal(data.schema,1);
  assert.equal(data.candidate,candidate);
  assert.equal(data.mode,'full');
  assert.deepEqual(data.runs.map(r=>r.n),[1,10]);
  for(const r of data.runs) {
    assert(r.cold.valid && r.warm.valid && r.expiry.valid && r.workspace.status===200);
    assert(r.errors===0 && r.samples.length>=100 && r.samples.every(x=>x.valid && x.status===200));
    const b = r.browser;
    const responses = Array.isArray(b.json) && b.json.filter(([key])=>key==='/api/workspaces/data');
    assert(responses.length && responses.every(([,bytes,route])=>
      Number.isSafeInteger(bytes) && bytes>0 && typeof route==='string' && route.trim().length>0
    ),'incomplete workspace data evidence');
    const total = responses.filter(([,,route])=>/^state([/-]|$)/.test(route))
      .reduce((sum,[,bytes])=>sum+bytes,0);
    assert(Number.isSafeInteger(total) && total>0 && total===r.initialBytes,'invalid initial byte total');
    assert.equal(r.verdicts.initial,total<=100000?'pass':'fail','invalid initial verdict');
    assert(b.ready>0 && b.change?.task>0 && b.change?.decision>0,'incomplete browser measurements');
    assert.equal(r.refusal,403);
    for (const key of ['integrity','api','initial','ready','interaction','task','decision','orca','idle','rss']) {
      assert(['pass','fail'].includes(r.verdicts[key]),'missing External benchmark verdict '+key);
    }
  }
  const verdicts = data.runs[0].verdicts;
  const failed = Object.keys(verdicts).filter(k=>verdicts[k]==='fail');
  assert(!failed.length,'standard targets: '+failed.join(', '));
  return verdicts;
}
