const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const code = require('node:fs').readFileSync(path.join(__dirname,'../server.js'),'utf8');
function section(start,end,offset=0) {
  const i=code.indexOf(start,offset), j=code.indexOf(end,i);
  assert.ok(i>=0 && j>i);
  return code.slice(i,j);
}
// Exercise the actual parser and item builder without starting the server or Orca.
const run = vm.runInNewContext(`(() => {
${section('function parseLedger(', '\n}')}
}
return text => {
  const tasks=parseLedger(text);
  const s={projects:[{name:'demo',tasks}], decisions:[]};
  const items=[], terms={}, lifecycle={pms:{}}, ow=[], stdReqs=[];
  ${section('for (const p of s.projects) {','\n  // 멈춘 작업 감지',code.indexOf('async function sweep()'))}
  return JSON.stringify({items,tasks});
};
})()`, {
  taskState:{parse:status=>({status})}, parseChecks:()=>[], NAME_RE:/^demo$/,
  // Windows의 path.join은 역슬래시를 쓴다. 가짜 fs는 /로 바꿔 비교한다(AP-90).
  ROOT:'/mock',path,
  fs:{existsSync:f=>{const file=f.replace(/\\/g,'/');return file.endsWith('/summary.md') ? !file.includes('/OR-9/') : file==='/mock/runs/OR-8/retro.md'}},
  movedAway:(_,t)=>t.id==='OR-10',featureOn:()=>false,pmBusy:()=>false
});
const row=(id,value='')=>`## OR-${id} test\n- 상태: 끝남\n${value && '- 회고: '+value}\n`;
const due=id=>['start PM for demo',`retro due for OR-${id} (demo)`];
for (const value of ['대상 아님','대상 아님 — PR 없음','대상 아님 (PR 없음)','끝남','끝남 (변경 없음)','끝남 (abcdef1)']) {
  test(value,()=>{
    const text=row(6,value);
    const rounds=Array.from({length:3},()=>JSON.parse(run(text)));
    assert.deepEqual(rounds.map(r=>r.items),[[],[],[]]);
    for(const result of rounds) {
      assert.deepEqual(result.tasks,JSON.parse(run(row(6))).tasks);
      assert.deepEqual(JSON.parse(run(text+row(7)+row(8)+row(9)+row(10))).items,due(7));
    }
  });
}
for(const value of ['','대기','진행 중','끝남 예정','대상 아님아님','대기\n~~~\n- 회고: 끝남\n~~~','대기\n<!--\n- 회고: 끝남\n-->']) {
  test('retain '+value,()=>assert.deepEqual(JSON.parse(run(row(6,value))).items,due(6)));
}
