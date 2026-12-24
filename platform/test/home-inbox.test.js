'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const html=require('node:fs').readFileSync(require.resolve('../index.html'),'utf8');
function part(a,b) {
  const start=html.indexOf(a),end=html.indexOf(b,start);
  assert.ok(start>=0 && end>start);
  return html.slice(start,end);
}
const home=Function('tabOn',part('const decWriting =','function splitQuestion')+
  part('const prNeedsUser =','const prN =')+part('const cardKey =','let cardViews')+
  part('// ---- 기한에 맞춰 할 일 보이기 (AP-71)','// 내 할 일 탭의 보기 (AP-71).')+
  part('function homeItems','const homeBox')+'return homeItems')((_,s)=>!s.hidden);
const v=id=>({id,project:'p',marker:'result/'+id,identity:id,unread:true});
const at=new Date().toISOString();
const state=()=>({generatedAt:at,cardFacts:[],dependencies:{at,failures:[]},completed:0,projects:[],decisions:[]});

test('결정 우선순위와 할 일, PR 중복 및 보류, 결과 집계 실패',()=>{
  const s=state();
  s.decisions=['일반','작성 중','긴급'].map(id=>({id,status:id==='작성 중'?'draft':'open',priority:id,sections:{질문:id}}));
  const pr={url:'mock',state:'OPEN',review:'APPROVED'};
  s.projects=[{name:'p',tasks:[{id:'T',status:'외부 대기',prStates:[pr,pr],todos:[
    {text:'a'},{text:'a'},{text:'b',done:true},{text:'c',held:true}
  ]},{id:'U',status:'끝남',todos:[{text:'d'}]}]}];
  const views=new Map([['p/r',v('r')]]);
  const list=()=>home(s,views);
  assert.deepEqual([...list().rows.keys()],['decision/긴급','decision/일반','todo/p/T|a','pr/mock','result/r']);
  assert.equal(list().complete,false);
  s.completed=1;
  assert.equal(list().complete,true);
  s.historyFailures=['x'];
  assert.equal(list().complete,false);
  s.hidden=true;
  assert.equal(list().rows.size,4);
  s.hidden=false;
  s.projects[0].tasks[0].review={mergeOpen:true};
  assert.equal(list().rows.size,4);
  assert.equal(home(state(),new Map()).complete,true);
  assert.equal(home({...state(),cardFacts:undefined},new Map()).complete,false);
});

test('모두 확인은 클릭 당시 결과만 기록하고 실패·교체·새 결과는 보존한다',()=>{
  const views=new Map(),writes=[];
  const batch=Function('cardViews','browserStore',part('const cardKey =','let cardViews')+
    part('function acknowledgeResult','function confirmTarget')+part('function acknowledgeBatch','ackAll.onclick')+
    'return acknowledgeBatch')(views,{setItem(k,val){
      if (k==='result/b') throw Error();
      views.set('p/d',v('d'));
      writes.push([k,val]);
    }});
  const snapshot=['a','b','c'].map(v);
  for(const x of snapshot) views.set('p/'+x.id,x);
  views.set('p/c',{...v('c'),identity:'new'});
  assert.equal(batch(snapshot),1);
  assert.deepEqual(writes,[['result/a','1']]);
  assert.deepEqual([...views.values()].map(x=>x.unread),[false,true,true,true]);
});

function element(tag,props,...kids) {
  return {tag,value:'',textContent:'',...props,kids,append(...nodes){kids.push(...nodes)},querySelectorAll(){return []},remove(){},focus(){},setAttribute(){},
    addEventListener(name,fn){this['on'+name]=fn},getBoundingClientRect(){return {}}};
}
test('추가 요청은 대상이 바뀌면 거부하고 명시적 전송에만 작업을 붙인다',async()=>{
  const result={...v('T'),title:'작업'},views=new Map([['p/T',result]]),calls=[];
  const compose=Function('cardViews','fetch','el',part('const cardKey =','let cardViews')+
    part('const attempts=new WeakMap','const composer=')+
    'const composers=new Map(),currentTab="mine",homeFeedback=()=>{},load=()=>{};'+
    part('function followUp','function homeResult')+'return followUp')(views,async(url,opts)=>{
      calls.push([url,opts.headers['X-Decision-Page'],JSON.parse(opts.body)]);
      return {ok:true,json:async()=>({notify:{sent:true}})};
    },element);
  const [,input,,send]=compose(result).kids;
  input.value='후속';input.oninput();
  views.clear();await send.onclick();
  assert.deepEqual(calls,[]);
  views.set('p/T',result);
  await Promise.all([send.onclick(),send.onclick()]);
  const requestId=calls[0][2].requestId;
  assert.match(requestId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(calls,[['/api/request','1',{requestId,text:'[p / T] 추가 요청 — 후속'}]]);
});
test('할 일 완료 알림은 중복 클릭과 보류 항목을 거부한다',async()=>{
  const calls=[],x={text:'검토',held:true},t={id:'T',todos:[x]},p={name:'p',tasks:[t]};
  const d={memo:'확인'},go=element('button');
  const bind=Function('fetch','lastState','todoDrafts',
    'const load=()=>{},homeFeedback=()=>{},burst=()=>{},say=()=>{};'+
    part('function bindCompletion','function drawTodos')+'return bindCompletion')(
    async(url,opts)=>{calls.push([url,JSON.parse(opts.body)]);return {ok:true,json:async()=>({notify:{sent:true}})}},
    {projects:[p]},{key:d});
  bind(go,{},{p,t,x,key:'key'},d,true);
  await go.onclick();
  assert.equal(calls.length,0);
  x.held=false;
  await Promise.all([go.onclick(),go.onclick()]);
  assert.deepEqual(calls,[['/api/todo/done',{project:'p',task:'T',text:'검토',memo:'확인'}]]);
});
// AP-69: 결정 카드는 답 칸과 질문 칸이 따로 있다. 반환값은 [답 메모, 답 보내기, 질문 메모, 질문하기, 잠금 안내, 선택지 버튼들].
// 카드를 그리는 함수. drafts를 공유하므로 같은 함수로 다시 그리면 화면을 새로 그린 것과 같다.
// 선택지는 d.sections.선택지(실제 options 함수) 또는 opts로 준다.
// AP-75: 작업 번호 링크를 누르면 jumps에 [탭, 작업 키]가 쌓인다.
function decRenderer(calls,state,opts,jumps=[]) {
  return Function('el','fetch','lastState','jumps',
    'const drafts={},notices={},flashDec=null,opened=new Set(),mdInline=x=>x,md=x=>({tag:"div",kids:[],classList:{add(){}}}),splitQuestion=q=>[q,[]],say=()=>{},homeFeedback=()=>{},load=()=>{};let homeKey;'+
    'const doneOpen=new Set(),taskKey=(p,t)=>p.name+"/"+t.id,jumpTo=(tab,key)=>jumps.push([tab,key]),openDoneLog=id=>jumps.push(["log",id]);'+
    part('function alertTask','const alertTasks')+
    (opts?'const options=()=>OPTS;'.replace('OPTS',JSON.stringify(opts)):part('function options','const opened'))+
    part('const decWriting =','function splitQuestion')+
    part('function decisionCard','const notices =')+'return decisionCard')(element,async(url,o)=>{
      calls.push([url,JSON.parse(o.body)]);return {ok:true,json:async()=>({notify:{sent:true}})};
    },state,jumps);
}
// 태그 줄의 글자. 질문 대기 표시(waitpm)는 뺀다.
const text=n=>n==null||n.class==='waitpm'?'':typeof n==='string'?n:(n.kids||[]).map(text).join('');
function decCard(d,calls,opts=[]) {
  return cardParts(decRenderer(calls,{decisions:[d]},opts)(d,'작업',true),d.id);
}
function cardParts(card,id) {
  // AP-75: 태그 줄은 접기 버튼 밖에 있다. task가 없으면 결정 번호 뒤에 프로젝트만 온다.
  const [tag,head,body]=card.kids;
  // AP-61: 홈 카드도 채팅에서 부르는 결정 번호(예: D1)를 보인다.
  assert.equal(text(tag),`결정 ${id} · p · 작업`);
  head.onclick();
  const all=[],walk=n=>{ if(n&&typeof n==='object'){ all.push(n); (n.kids||[]).forEach(walk); } };
  walk(body);
  const find=f=>all.find(f);
  return {
    memo:find(n=>n.tag==='textarea'&&/답 메모/.test(n['aria-label'])),
    go:find(n=>n.tag==='button'&&n.class==='go'),
    ask:find(n=>n.tag==='textarea'&&/질문$/.test(n['aria-label'])),
    askGo:find(n=>n.tag==='button'&&n.class==='ask'),
    lock:find(n=>n.class==='lock'),
    opts:all.filter(n=>n.tag==='button'&&n.class==='opt'),
  };
}
test('결정은 펼치거나 입력해도 보내지 않고 답 보내기만 한 번 처리한다',async()=>{
  const calls=[],d={id:'D1',project:'p',status:'open',sections:{질문:'확인할까요?'}};
  const c=decCard(d,calls);
  c.memo.value='보류';c.memo.oninput();
  assert.deepEqual(calls,[]);
  assert.equal(c.askGo.disabled,true);
  await Promise.all([c.go.onclick(),c.go.onclick()]);
  assert.deepEqual(calls,[['/api/decisions/D1/answer',{choice:null,memo:'보류'}]]);
});
test('질문은 질문 칸으로만 보내고 답 칸의 글과 선택을 쓰지 않는다',async()=>{
  const calls=[],d={id:'D2',project:'p',status:'open',sections:{질문:'확인할까요?'}};
  const c=decCard(d,calls,[{n:1,text:'한다'}]);
  c.memo.value='답 메모';c.memo.oninput();
  assert.equal(c.askGo.disabled,true);
  c.ask.value='왜 1번인가요?';c.ask.oninput();
  assert.equal(c.lock,undefined);
  await c.askGo.onclick();
  assert.deepEqual(calls,[['/api/decisions/D2/answer',{kind:'question',memo:'왜 1번인가요?'}]]);
});
test('question 상태의 결정은 답 칸을 잠그고 질문 칸은 연다',async()=>{
  const calls=[],d={id:'D3',project:'p',status:'question',sections:{질문:'확인할까요?',대화:'- 사용자: 왜?'}};
  const c=decCard(d,calls,[{n:1,text:'한다'}]);
  assert.ok(c.lock);
  assert.equal(c.memo.disabled,true);
  assert.equal(c.go.disabled,true);
  assert.ok(c.opts.length===1 && c.opts.every(b=>b.disabled===true));
  await c.go.onclick();
  assert.deepEqual(calls,[]);
  c.ask.value='하나 더';c.ask.oninput();
  assert.equal(c.askGo.disabled,false);
  await c.askGo.onclick();
  assert.deepEqual(calls,[['/api/decisions/D3/answer',{kind:'question',memo:'하나 더'}]]);
});
test('질문 뒤 PM이 선택지를 고치면 남겨 둔 선택은 버리고 메모만 남는다',async()=>{
  const calls=[],state={decisions:[]};
  const draw=decRenderer(calls,state);
  const d1={id:'D4',project:'p',status:'open',sections:{질문:'확인할까요?',선택지:'1. 한다\n2. 안 한다'}};
  state.decisions=[d1];
  let c=cardParts(draw(d1,'작업',true),'D4');
  c.opts[1].onclick();
  c.ask.value='2번은 무슨 뜻인가요?';c.ask.oninput();
  await c.askGo.onclick();
  assert.deepEqual(calls,[['/api/decisions/D4/answer',{kind:'question',memo:'2번은 무슨 뜻인가요?'}]]);
  // 선택지가 그대로면 잠금이 풀린 뒤에도 선택이 남는다.
  const same={...d1,sections:{...d1.sections,대화:'- 사용자: 2번은?\n- PM: 하지 않는다는 뜻입니다.'}};
  state.decisions=[same];
  c=cardParts(draw(same,'작업',true),'D4');
  assert.equal(c.opts[1]['aria-pressed'],'true');
  assert.equal(c.go.disabled,false);
  // PM이 2번을 고쳐 다시 open으로 두면 선택은 사라지고 답 보내기는 꺼진다.
  const changed={...same,sections:{...same.sections,선택지:'1. 한다\n2. 다음 달에 한다'}};
  state.decisions=[changed];
  c=cardParts(draw(changed,'작업',true),'D4');
  assert.ok(c.opts.every(b=>b['aria-pressed']==='false'));
  assert.equal(c.memo.value,'');
  assert.equal(c.go.disabled,true);
});
test('결정 번호 옆에 작업 번호를 두고 누르면 그 작업 카드로 간다 (AP-75)',()=>{
  const jumps=[],state={decisions:[],projects:[{name:'q',tasks:[{id:'T',title:'다른 작업',status:'진행 중'}]},{name:'p',tasks:[{id:'T',title:'작업',status:'진행 중'}]}]};
  const draw=decRenderer([],state,[],jumps);
  const d={id:'D5',project:'p',task:'T',status:'open',sections:{질문:'확인할까요?'}};
  for (const [home,want] of [[true,'결정 D5 · T · p · 작업'],[false,'D5 · T · p · 작업']]) {
    const tag=draw(d,'작업',home).kids[0];
    assert.equal(text(tag),want);
    const link=tag.kids[2];
    assert.equal(link.tag,'a');
    assert.equal(link.class,'linkbtn tasklink');
    link.onclick({preventDefault(){}});
  }
  // 같은 작업 번호가 다른 프로젝트에 있어도 결정의 프로젝트(p)로 간다.
  assert.deepEqual(jumps,[['decisions','p/T'],['decisions','p/T']]);
  // 장부에 없는 작업 번호는 글자로만 둔다.
  const none=draw({...d,id:'D6',task:'X'},'',true).kids[0];
  assert.equal(text(none),'결정 D6 · X · p');
  assert.equal(none.kids[2].tag,'span');
});

// 홈 헤더의 밝기 버튼과 운영·설정은 같은 저장값을 사용한다.
const vm = require('node:vm');
const script = part('const root = document.documentElement;\n  const toggle', '\n}\n\nconst drafts =');
const key = 'helmdesk.theme';
const mode = 'helmdesk.brightness';

function loadAppearance(store) {
  const root = { dataset: {} };
  const button = dataset => ({
    dataset,
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener(name, fn) { this[name] = fn; }
  });
  const buttons = attr => [...html.matchAll(new RegExp('data-' + attr + '="(.*?)"', 'g'))]
    .map(m => button({ [attr]: m[1] }));
  const themes = buttons('choice'), modes = buttons('mode');
  const system = button({}), toggle = button({}), note = {};
  vm.runInNewContext(script, {
    document: {
      documentElement: root,
      getElementById: id => id === 'theme-note' ? note : toggle,
      querySelectorAll: selector => selector.includes('choice') ? themes : modes
    },
    matchMedia: () => system,
    window: button({}),
    browserStore: {
      getItem: k => store[k],
      setItem: (k, v) => { store[k] = v; }
    }
  });
  return { themes, modes, system, toggle, note, state: root.dataset };
}

test('이전 테마와 잘못된 값은 읽을 때 변환하고 원래 저장값을 보존한다', () => {
  for (const [value, expected] of [[undefined,'minimal'],['default','minimal'],['mono','minimal'],
    ['charcoal','studio'],['capsule','studio'],['clean','air'],['unknown','minimal'],['constructor','minimal']]) {
    const store = { [key]: value, [mode]: 'unknown' };
    const { state, themes, modes } = loadAppearance(store);
    assert.equal(state.theme, expected);
    assert.deepEqual(themes.filter(b => b['aria-pressed'] === 'true').map(b => b.dataset.choice), [expected]);
    assert.equal(modes.find(b => b['aria-pressed'] === 'true').dataset.mode, 'system');
    assert.equal(store[key], value);
  }
});

test('테마와 밝기는 따로 저장하고 다시 열어도 유지한다', () => {
  const store = {};
  const { themes, modes, system, state, toggle } = loadAppearance(store);
  assert.deepEqual(themes.map(b => b.dataset.choice), ['minimal','studio','air']);
  system.matches = true;
  system.change();
  assert.equal(state.brightness, 'dark');
  toggle.click();
  system.change();
  assert.equal(state.brightness, 'light');
  for (const theme of themes) for (const brightness of modes) {
    theme.click();
    brightness.click();
    const next = loadAppearance(store);
    assert.equal(next.state.theme, theme.dataset.choice);
    assert.equal(next.state.brightness, brightness.dataset.mode === 'dark' ? 'dark' : 'light');
    assert.equal(store[mode], brightness.dataset.mode);
    assert.equal(store[key], theme.dataset.choice);
  }
});

test('저장소가 차단돼도 현재 탭에서 바꾸고 실패를 알린다', () => {
  const { themes, state, note } = loadAppearance(null);
  themes[2].click();
  assert.equal(state.theme, 'air');
  assert.match(note.textContent, /현재 탭/);
});
