const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const src = fs.readFileSync(require.resolve('../server'), 'utf8');
const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
const section = (a,b) => src.slice(src.indexOf(a), src.indexOf(b,src.indexOf(a)));
const queue = Function('orcaWorkerCache', section('function workerCtxs(', 'const WORKER_DONE') +
  section('function liveCtxs(', 'function pmBusy(') + section('const WORKER_LIMIT', 'function movedAway(') +
  'return queueView') ;
const projects = [{name:'mission-control',tasks:[{worker:'ctx_a 시작, ctx_a 시작, ctx_b 시작, ctx_c 끝남'}]},
  {name:'other',tasks:[{worker:'ctx_d'}]}];
test('워커 중복, 완료, 다른 프로젝트, 미확인', () => {
  const data = new Map(['a','b','c'].map(id=>['ctx_'+id,{done:id==='b'}]));
  const rows = cache => Object.values(queue(cache)(projects,()=>{})).map(q=>[q.live,q.max]);
  assert.deepEqual(rows({data}), [[1,5],[0,3]]);
  data.set('ctx_d',{done:false});
  assert.deepEqual(rows({data}), [[1,5],[1,3]]);
  assert.deepEqual(rows({data:new Map()}), [[0,5],[0,3]]);
  for (const cache of [{data:null},{data,complete:false},{data,at:1}])
    assert.deepEqual(rows(cache), [[null,5],[null,3]]);
  const lookup = {page:()=>new Map([['other',2]])};
  assert.deepEqual(rows({data,complete:true,readId:1,occupancy:{id:1,lookup}}), [[null,5],[2,3]]);
});
test('토큰 단위와 원래 값', () => {
  const cell = Function('el',html.slice(html.indexOf('function exactTokens('),html.indexOf('function serviceTable('))+
    'return tokenCell')((tag,props,text)=>({text}));
  for (const [n,t] of [[2446433946,'2.45B'],[103698698,'103.7M'],[12300,'12.3K'],[1000.5,'1K'],[0,'0'],[null,'—']]) {
    const c = cell(n);
    assert.equal(c.text,t);
    assert.equal(c.title,n===null?undefined:n.toLocaleString('ko-KR'));
  }
});

test('일반 워커 조회부터 점유 표시까지 완전한 빈 목록과 부분 목록을 구분한다', async () => {
  const reader = Function('orca', src.match(/^const WORKER_DONE = .*$/m)[0] +
    section('async function readOrcaWorkers(', 'const AGENT_EXES') + 'return readOrcaWorkers');
  async function display(active) {
    const data = await reader(async args => {
      const result = {scope:{source:'all'},page:{limit:100,total:0,hasMore:false},workers:[],partial:false};
      if (args[args.indexOf('--terminal-state') + 1] === 'active') Object.assign(result,active);
      return {ok:true,out:JSON.stringify({ok:true,result})};
    })();
    const {live,max} = queue({data})(projects,()=>{}).other;
    return [live,max];
  }
  assert.deepEqual(await display({partial:false}), [0,3]);
  assert.deepEqual(await display({partial:true}), [null,3]);
  const page = {limit:100,total:1,hasMore:false};
  const workers = [{dispatchId:'ctx_d',state:'running'}];
  assert.deepEqual(await display({workers,page}), [1,3]);
  assert.deepEqual(await display({workers,page,partial:true}), [null,3]);
  assert.deepEqual(await display({page:{...page,hasMore:true}}), [null,3]);
  assert.deepEqual(await display({scope:{source:'local'}}), [null,3]);
});
