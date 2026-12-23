'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { isolatedEnv } = require('./helpers/isolated-env');

// 격리 서버에서 전환 저장 직전과 직후에 프로세스를 종료해 다음 기동의 복구를 검사한다.
const boot = `
const fs = require('fs'), dir = process.env.AI_TEAM_ROOT;
const point = process.argv[1];
const now = Date.parse(process.env.TEST_INSTANT);
global.Date = class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } };
const append = fs.appendFileSync, rename = fs.renameSync;
fs.appendFileSync = (f,...args) => {
  if (point === 'before' && f.endsWith('.jsonl')) process.exit(88);
  append(f,...args);
  if (point === 'after' && f.endsWith('.jsonl')) process.exit(88);
};
fs.renameSync = (a,b) => {
  rename(a,b);
  if (point === 'snapshot' && b.endsWith('.snapshot.json')) process.exit(88);
};
require(process.argv[2]);
`;
async function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mc-history-'));
  const write = (name,text) => {
    const f = path.join(dir,name);
    fs.mkdirSync(path.dirname(f), { recursive:true });
    fs.writeFileSync(f,text);
  };
  const probe = net.createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  probe.close();
  let child;
  async function stop() {
    if (child && child.exitCode == null && !child.signalCode) { const closed = once(child,'exit'); child.kill(); await closed; }
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive:true }); });
  async function start(point = 'normal', instant = '2025-12-31T14:59:20Z', zone = 'UTC') {
    await stop();
    // Windows의 os.homedir()는 HOME이 아니라 USERPROFILE을 읽는다. 빼면 /api/metrics가 실제 홈의 사용량 기록을 훑는다.
    const env = isolatedEnv(dir, { PATH:dir, PORT:String(port), AI_TEAM_ROOT:dir, NOTIFY:'off', SWEEP_MS:'0', TZ:zone, TEST_INSTANT:instant, ORCA_EXE:path.join(dir,'disabled'), SESSIONS_DIR:dir+'/empty', ALL_SESSIONS_DIR:dir+'/empty' });
    child = spawn(process.execPath,['-e',boot,point,require.resolve('../server')], { env,cwd:dir });
    let error = '';
    child.stderr.on('data', d => { error += d; });
    if (point !== 'normal') {
      const timer = setTimeout(() => child.kill(),4000);
      const [code] = await once(child,'exit');
      clearTimeout(timer);
      assert.equal(code,88,error);
      return;
    }
    await new Promise((resolve,reject) => {
      child.stdout.once('data',resolve);
      child.once('exit',() => reject(Error(error)));
    });
    await get('report');
    assert.equal(error,'');
  }
  async function get(url, expected = 200) {
    const response = await fetch('http://127.0.0.1:'+port+'/api/'+url,{ headers:{ Connection:'close' },signal:AbortSignal.timeout(5000) });
    const result = await response.json();
    assert.equal(response.status,expected,result.error);
    return result;
  }
  return { dir, write, start, get };
}
const block = st => '## X-1 시험\n- 상태: '+st+'\n';
for (const point of ['before','after','snapshot']) test('격리 서버 재기동과 같은 분 재완료 · '+point, async t => {
  const { write,start,get,dir } = await isolated(t);
  write('ledger/x.md',block('진행 중'));
  await start();
  write('ledger/x.md',block('끝남'));
  await start();
  write('ledger/x.md',block('진행 중'));
  await start();
  assert.equal((await get('report')).rows[0].reopened,true);
  write('ledger/x.md',block('끝남'));
  await start(point);
  await start();
  await start();
  const report = await get('report');
  assert.equal(report.date,'2025-12-31');
  assert.equal(report.completed,1);
  assert.equal(report.rows.length,1);
  assert.deepEqual(report.rows[0].changes,['23:59 진행 중 → 끝남','23:59 끝남 → 진행 중','23:59 진행 중 → 끝남']);
  assert.equal(report.rows[0].status,'끝남');
  assert.equal((await get('stars')).stars.length,1);
  assert.equal((await get('state')).projects[0].tasks[0].doneDay,report.date);
  assert.equal(fs.readFileSync(path.join(dir,'reports',report.date+'.jsonl'),'utf8').trim().split('\n').length,3);
  write('ledger/archive/x-2025-12.md',block('끝남'));
  write('ledger/x.md','');
  await start();
  assert.equal((await get('state')).projects[0].doneArchived.length,1);
  write('ledger/x.md',block('끝남'));
  await start();
  assert.equal((await get('report')).rows[0].changes.length,3);
  assert.equal((await get('state')).projects[0].doneArchived.length,0);
});
test('같은 번호의 별개 작업, 이관, 보관 결정, 날짜 미확인, 부분 연결 실패', async t => {
  const { write,start,get } = await isolated(t);
  write('ledger/x.md',block('끝남 (2025-12-31)')+'## X-2 시험\n- 상태: 끝남\n- 다음 행동: 2024-03-01 회의\n');
  write('ledger/y.md',block('끝남 (2025-12-31)'));
  write('ledger/z.md',block('끝남')+'- 다음 행동: ledger/y.md로 이관\n');
  write('ledger/w.md',block('결정 대기')+'- 워커: ctx_1234\n');
  write('ledger/archive/x-2025-11.md',block('끝남 (2025-11-01)'));
  write('decisions/D005.md','---\nproject: w\ntask: X-1\nstatus: answered\n---\n');
  write('decisions/archive/D005.md','---\nproject: w\ntask: X-1\nstatus: open\n---\n');
  await start();
  const state = await get('state');
  const w = state.projects.find(p => p.name==='w').tasks[0];
  assert.equal(w.pendingCount,1);
  assert.deepEqual(w.owners,['D005 팀 처리 대기','연결 불명 · 새로고침 후 다시 확인']);
  assert.equal(state.projects.find(p => p.name==='z').tasks.length,0);
  const r = await get('report');
  assert.equal(r.completed,2);
  assert.deepEqual(r.rows.map(x=>x.project),['x','y']);
  assert.equal(r.excluded.length,1);
  assert.equal((await get('stars')).stars.length,2);
  assert.equal((await get('metrics?date=2025-12-31')).tasks['끝남'],3);
});
test('날짜 미확인 건은 0건인 날에도 사유를 보여 주고 전환일만 있는 건은 기록에서 찾는다', async t => {
  const { write,start,get } = await isolated(t);
  write('ledger/x.md',block('끝남')+'## X-2 시험\n- 상태: 끝남 (2025-12-29)\n## X-3 시험\n- 상태: 끝남\n');
  write('reports/2025-12-30.jsonl',['X-2','X-3'].map(id=>JSON.stringify({kind:'task',project:'x',id,from:'진행 중',to:'끝남',t:'23:59'})).join('\n')+'\n');
  await start();
  const r = await get('report');
  assert.equal(r.completed,0);
  assert.deepEqual(r.excluded.map(e=>e.id),['X-1','X-2']);
  assert.equal((await get('state')).completed,3);
  assert.deepEqual((await get('stars?date=2025-12-30')).stars.map(x=>x.id),['X-3']);
  assert.equal((await get('report?date=2025-12-29')).completed,0);
});

const jan = n => '2026-01-0' + n;
const instant = n => jan(n) + 'T01:00:00Z';
async function dailyCounts(get, n, count) {
  assert.equal((await get('report?date=' + jan(n))).completed, count);
  assert.equal((await get('stars?date=' + jan(n))).stars.length, count);
}
test('재개일 기록을 읽지 못해도 재완료와 직전 번호를 보존하고 다음 날 복구한다', async t => {
  const { dir, write, start, get } = await isolated(t);
  for (const [n, status] of [[1,'진행 중'],[1,'끝남'],[2,'진행 중']]) {
    write('ledger/x.md',block(status));
    await start('normal',instant(n));
  }
  const file = path.join(dir,'reports',jan(2)+'.jsonl');
  const saved = fs.readFileSync(file,'utf8');
  fs.renameSync(file,file+'.hold');
  fs.mkdirSync(file);
  write('ledger/x.md',block('끝남'));
  await start('normal',instant(3));
  await dailyCounts(get,1,1);
  await dailyCounts(get,3,0);
  assert.equal((await get('state')).projects[0].tasks[0].doneDay,null);
  fs.rmdirSync(file);
  fs.renameSync(file+'.hold',file);
  for (let i=0;i<2;i++) {
    await start('normal',instant(4));
    await dailyCounts(get,1,1);
    await dailyCounts(get,3,1);
    await dailyCounts(get,4,0);
    assert.equal((await get('state')).projects[0].tasks[0].doneDay,jan(3));
  }
  const latest = fs.readFileSync(path.join(dir,'reports',jan(3)+'.jsonl'),'utf8');
  assert.equal(JSON.parse(latest).previousEventId,JSON.parse(saved).eventId);
  const h = require('../task-state').history(path.join(dir,'reports'),jan(4));
  assert.deepEqual(h.changes.map(e=>e.to),['끝남','진행 중','끝남']);
});

for (const status of ['진행 중','끝남']) test('이관 전에 완료한 날짜 보존 · 받는 쪽 '+status, async t => {
  const { write, start, get } = await isolated(t);
  write('ledger/x.md',block('진행 중'));
  await start('normal',instant(1));
  write('ledger/x.md',block('끝남'));
  await start('normal',instant(1));
  const moved = block('끝남')+'- 다음 행동: ledger/y.md로 이관\n';
  write('ledger/y.md',block(status));
  for (const archived of [false,true,false]) {
    write('ledger/x.md',archived?'':moved);
    if (archived) write('ledger/archive/x-2026-01.md',moved);
    await start('normal',instant(2));
    await dailyCounts(get,1,1);
    await dailyCounts(get,2,0);
    const cards = (await get('state')).projects.flatMap(p=>p.tasks);
    assert.equal(cards.length,1);
    if (status==='끝남') assert.equal(cards[0].doneDay,jan(1));
  }
  write('ledger/y.md',block('진행 중'));
  await start('normal',instant(3));
  write('ledger/y.md',block('끝남'));
  await start('normal',instant(3));
  await dailyCounts(get,1,1);
  await dailyCounts(get,2,0);
  await dailyCounts(get,3,1);
});

for (const zone of ['UTC','Asia/Seoul']) test('한국 자정 전후 기본 지표와 선택 날짜, 미래 날짜 거부 · '+zone,async t=>{
  const { write, start, get } = await isolated(t);
  for (const [n, time] of [[1,'14:59'],[2,'15:01']]) {
    const stamp = jan(1)+'T'+time+':00Z';
    write('ledger/x.md',block('진행 중'));
    await start('normal',stamp,zone);
    write('ledger/x.md',block('끝남'));
    await start('normal',stamp,zone);
    for (const url of ['metrics','metrics?date='+jan(n)]) {
      const m = await get(url);
      assert.deepEqual([m.date,m.today,m.day.completed],[jan(n),jan(n),1]);
    }
    await get('metrics?date='+jan(n+1),400);
    await dailyCounts(get,n,1);
  }
});

for (const mode of ['신규','구버전','스냅샷만','이관 사본','역순','독립']) test('서버 기동 전 이관한 완료와 재개 후 실적 · '+mode, async t => {
  const { write, start, get } = await isolated(t);
  const date = '끝남 ('+jan(1)+')', source = mode==='역순'?'z':'x';
  const moved = block(date)+(mode==='독립'?'':'- 다음 행동: ledger/y.md로 이관\n');
  write('ledger/y.md',block(date));
  if (mode==='구버전' || mode==='스냅샷만') {
    write('reports/.snapshot.json',JSON.stringify({ tasks:{ 'X-1':{ project:'y', status:date } }, decisions:{} }));
  }
  if (mode==='이관 사본') {
    write('reports/'+jan(1)+'.jsonl',JSON.stringify({t:'10:00',kind:'task',project:'y',id:'X-1',from:null,to:date})+'\n');
  }
  if (mode==='구버전') {
    write('reports/'+jan(1)+'.jsonl',JSON.stringify({t:'10:00',kind:'task',project:source,id:'X-1',from:'진행 중',to:date})+'\n');
  }
  const original = mode==='독립'?[source,'y']:[source];
  async function verify(n, credited) {
    await start('normal',instant(n));
    await dailyCounts(get,1,original.length);
    assert.deepEqual((await get('stars?date='+jan(1))).stars.map(e=>e.project).sort(),original);
    await dailyCounts(get,2,0);
    if (n===3) {
      await dailyCounts(get,3,credited);
      if (credited) assert.equal((await get('stars')).stars[0].project,'y');
    }
  }
  for (const archive of [false,true,false]) {
    write('ledger/'+source+'.md',archive?'':moved);
    if (archive) write('ledger/archive/'+source+'-2026-01.md',moved);
    await verify(2);
    const s = await get('state');
    assert.equal(s.completed,original.length);
    assert.equal(s.projects.find(p=>p.name==='y').tasks[0].doneDay,jan(1));
  }
  write('ledger/y.md',block('진행 중'));
  await verify(3,0);
  write('ledger/y.md',block('끝남'));
  await verify(3,1);
  await verify(3,1);
});

for (const order of [[0,2],[2,0]]) test('일부만 받은 같은 분 전환을 복원하고 중복을 막는다 · '+order,async t=>{
  const { dir, write, start, get } = await isolated(t);
  const { jsonlMissing } = require('../sync-merge');
  const rows = ['끝남','진행 중','끝남'].map((to,i)=>JSON.stringify({
    t:'16:47',kind:'task',project:'x',id:'X-1',from:i===1?'끝남':'진행 중',to,
    eventId:'id'+i,previousEventId:i?'id'+(i-1):null
  }));
  const rel = 'reports/'+jan(1)+'.jsonl', all = rows.join('\n')+'\n';
  const file = path.join(dir,rel);
  const missing = () => jsonlMissing(fs.readFileSync(file,'utf8'),all);
  write('ledger/x.md',block('끝남'));
  write(rel,order.map(i=>rows[i]).join('\n')+'\n');
  await start('normal',instant(1));
  await dailyCounts(get,1,1);
  assert.equal((await get('report')).rows[0].changes.length,1);
  const task = (await get('state')).projects[0].tasks[0];
  assert.equal(task.doneDay,null);
  assert.equal(task.dateIssue,'이력 확인 필요');
  const output = require('node:child_process').execFileSync(process.execPath,
    [require.resolve('../tidy'),'ledger','--as-of','2026-01-10','--apply'],{ env:{AI_TEAM_ROOT:dir},encoding:'utf8' });
  assert.match(output,/이력 확인 필요/);
  assert.equal(fs.existsSync(path.join(dir,'ledger/archive')),false);
  assert.deepEqual(missing(),[rows[1]]);
  fs.appendFileSync(file,missing().join('\n')+'\n');
  await start('normal',instant(1));
  assert.deepEqual(missing(),[]);
  await dailyCounts(get,1,1);
  assert.deepEqual((await get('report')).rows[0].changes,['16:47 진행 중 → 끝남','16:47 끝남 → 진행 중','16:47 진행 중 → 끝남']);
  assert.equal((await get('state')).projects[0].tasks[0].doneDay,jan(1));
});

test('하루 리포트는 같은 프로젝트·작업의 결과 점검만 별도로 담는다',async t=>{
  const { write,start,get } = await isolated(t);
  const done = block('끝남 ('+jan(1)+')');
  write('ledger/x.md',done+'- 점검: 계획 디자인 통과, 결과 디자인 통과, 결과 개발 대기\n');
  write('ledger/y.md',done);
  await start('normal',instant(1));
  const rows = (await get('report')).rows;
  assert.deepEqual(rows.find(r=>r.project==='x').checks,[
    { kind:'결과',role:'디자인',state:'통과' },{ kind:'결과',role:'개발',state:'대기' }
  ]);
  assert.deepEqual(rows.find(r=>r.project==='y').checks,[]);
  await dailyCounts(get,1,2);
});

test('현재 상태는 프로젝트별 한 번, 보관 포함 완료와 날짜별 완료는 별도 집계',async t=>{
  const { write,start,get } = await isolated(t);
  await start();
  const done = block('끝남 (2025-12-31)');
  write('ledger/x.md',done+done);
  write('ledger/y.md',block('진행 중'));
  write('ledger/archive/y-2025-11.md',done);
  write('ledger/archive/z-2025-11.md',block('끝남 (2025-11-10)'));
  const s = await get('state');
  assert.equal(s.completed,2);
  assert.equal(s.projects.find(p=>p.name==='x').tasks.length,1);
  assert.equal((await get('report')).completed,1);
  assert.equal((await get('metrics')).tasks['끝남'],2);
  write('ledger/x.md',done+block('진행 중'));
  const conflict = await get('state');
  assert.deepEqual([conflict.completed,conflict.unknownStates],[1,1]);
  assert.equal((await get('report')).completed,0);
  write('ledger/x.md',done+block('끝남 (2025-12-30)'));
  assert.equal((await get('state')).completed,2);
  assert.equal((await get('report')).excluded.length,1);
  assert.equal((await get('stars')).stars.length,0);
});

test('하루 리포트는 자정과 겹친 명시적 대기만 합치고 배정·공백은 제외한다', async t=>{
  const {write,start,get} = await isolated(t);
  await start();
  const event = (project,t,from,to) => JSON.stringify({kind:'task',project,id:'X-1',t,from,to})+'\n';
  write('reports/2025-12-30.jsonl',event('x','23:59','진행 중','결정 대기'));
  write('reports/2025-12-31.jsonl',event('x','00:02','결정 대기','진행 중')+
    event('y','00:01','진행 중','외부 대기')+event('y','00:03','외부 대기','진행 중')+
    event('x','04:00','진행 중','결정 대기')+event('x','06:00','외부 대기','끝남'));
  assert.deepEqual((await get('report')).time,{collection:'off',activityMs:null,waitMs:180000});
  assert.equal((await get('report?date=2025-12-30')).time.waitMs,60000);
  assert.equal((await get('report?date=2025-12-29')).time.waitMs,null);
});
test('관측 시간은 미확인·수집 중지·실측 0을 구분한다',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  const label=Function(html.slice(html.indexOf('function reportTimeLabel('),html.indexOf('async function loadReport('))+';return reportTimeLabel')();
  assert.equal(label({collection:'off',waitMs:null}),'관측 활동 수집 안 함 · 확인된 대기 미확인');
  assert.equal(label({activityMs:0,waitMs:1000}),'관측 활동 0초 · 확인된 대기 1초');
  assert.equal(label({activityMs:61000,waitMs:0}),'관측 활동 1분 1초 · 확인된 대기 0초');
});
