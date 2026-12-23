'use strict';
// AP-71: 내 할 일과 홈의 할 일 카드를 기한에 맞춰 나누는 todoClass, todoWaitsOn, homeItems 시험.
const test=require('node:test');
const assert=require('node:assert/strict');
const html=require('node:fs').readFileSync(require.resolve('../index.html'),'utf8');
function part(a,b) {
  const start=html.indexOf(a),end=html.indexOf(b,start);
  assert.ok(start>=0 && end>start);
  return html.slice(start,end);
}
const BLOCK=part('// ---- 기한에 맞춰 할 일 보이기 (AP-71)','// 내 할 일 탭의 보기 (AP-71).');
const load=(store)=>Function('browserStore',BLOCK+'return {todoClass,todoWaitsOn,todoShowDays}')(store);
const {todoClass,todoWaitsOn,todoShowDays}=load(undefined);
const at=s=>new Date(s).getTime();
const T={id:'EX-06',waiting:'사용자 (12/28 앨범 인쇄)'};
const album={text:'12/28 00:00 이후 사진 PC에서 make-album.sh를 실행한다.',due:'2026-12-28 12:00'};

test('기한 12-28 12:00은 2일 전인 12-26 0시부터 첫 화면에 보인다',()=>{
  assert.equal(todoClass(T,album,at('2026-12-17T10:00'),2),'later');
  assert.equal(todoClass(T,album,at('2026-12-25T23:59'),2),'later');
  assert.equal(todoClass(T,album,at('2026-12-26T00:00'),2),'today');
  assert.equal(todoClass(T,album,at('2026-12-28T13:00'),2),'today'); // 기한 지남
  assert.equal(todoClass(T,album,at('2026-12-25T09:00'),3),'today');
  assert.equal(todoClass(T,album,at('2026-12-27T09:00'),0),'later');
});

test('기한 없음·보류·완료',()=>{
  const now=at('2026-12-17T10:00');
  assert.equal(todoClass(T,{text:'a'},now,2),'today');
  assert.equal(todoClass(T,{text:'a',held:true,due:'2027-01-30 10:00'},now,2),'held');
  assert.equal(todoClass(T,{text:'a',done:true,due:'2027-01-30 10:00'},now,2),'today');
});

test('다른 작업을 기다리는지: 선행 작업과 "<번호> 병합 뒤"만 본다',()=>{
  assert.equal(todoWaitsOn({id:'AP-69',waiting:'선행 작업 AP-68 병합, 그 뒤 워커가 push·PR 생성'},{text:'PR을 연다'}),true);
  assert.equal(todoWaitsOn({id:'AP-69',waiting:''},{text:'AP-68 병합 뒤 main 대상 PR을 연다'}),true);
  assert.equal(todoWaitsOn({id:'AP-69',waiting:''},{text:'AP-68이 병합되면 PR을 연다'}),true);
  // 작업 번호를 참조만 하는 글, 자기 번호, 결정 번호는 기다림이 아니다.
  assert.equal(todoWaitsOn({id:'EX-02',waiting:'사용자 (앨범 화면 확인)'},{text:'로그인해 확인한다(EX-07: 색을 고르고 사진이 가려지지 않는지 본다)'}),false);
  assert.equal(todoWaitsOn({id:'AP-69',waiting:''},{text:'AP-69 병합 뒤 서버를 재시작한다'}),false);
  assert.equal(todoWaitsOn({id:'EX-35',waiting:'사용자 (D966: 고를 사진), 이전 경과 (D956 표지 작업을 멈추고)'},{text:'사진을 고른다'}),false);
  assert.equal(todoClass({id:'AP-69',waiting:'선행 작업 AP-68 병합'},{text:'x',due:'2026-12-17 10:00'},at('2026-12-17T09:00'),2),'waiting');
});

test('고른 날수는 허용 값만 쓰고, 저장소를 못 쓰면 기본 2일이다',()=>{
  assert.equal(todoShowDays(),2);
  assert.equal(load({getItem:()=>'5'}).todoShowDays(),5);
  assert.equal(load({getItem:()=>'4'}).todoShowDays(),2);
  assert.equal(load({getItem:()=>null}).todoShowDays(),2);
  assert.equal(load({getItem:()=>{ throw Error(); }}).todoShowDays(),2);
});

test('홈의 할 일 카드는 오늘 할 일만 두고 나머지는 건수로 센다',()=>{
  const home=Function('tabOn',part('const decWriting =','function splitQuestion')+
    part('const prNeedsUser =','const prN =')+part('const cardKey =','let cardViews')+BLOCK+
    part('function homeItems','const homeBox')+'return homeItems')(()=>false);
  const gen=new Date(2026,11,17,10,0).toISOString();
  const s={generatedAt:gen,cardFacts:[],dependencies:{at:gen,failures:[]},completed:0,decisions:[],projects:[{name:'p',tasks:[
    {id:'EX-06',status:'외부 대기',waiting:'',todos:[album,{text:'지금 할 일'}]},
    {id:'AP-69',status:'외부 대기',waiting:'선행 작업 AP-68 병합',todos:[{text:'PR을 연다'}]},
  ]}]};
  const out=home(s,new Map());
  assert.deepEqual([...out.rows.keys()],['todo/p/EX-06|지금 할 일']);
  assert.deepEqual(out.hiddenTodos,{later:1,waiting:1});
  s.generatedAt=new Date(2026,11,26,0,0).toISOString();
  assert.deepEqual([...home(s,new Map()).rows.keys()].length,2);
});

// ---- AP-76 (D269): 할 일 줄의 `(기다림: …)` 표시 ----
const server=require('node:fs').readFileSync(require.resolve('../server.js'),'utf8');
const sslice=(a,b)=>{ const i=server.indexOf(a),j=server.indexOf(b,i); assert.ok(i>=0 && j>i); return server.slice(i,j); };
const parseLedger=Function('taskState','ledgerFiles','fs','allTasks',sslice('const PR_RE =','// projects.md 표')+'return parseLedger')(
  {parse:s=>({status:s})},()=>[],{readFileSync:()=>''},()=>[]);
const todosOf=lines=>parseLedger(['## EX-32 사진 이름 일괄 변경 스크립트','- 상태: 외부 대기',...lines].join('\r\n'))[0].todos;

test('서버: 표시가 없는 장부 줄은 지금과 같이 읽고 wait는 빈 값이다',()=>{
  // 장부 줄 모양의 지어낸 예시다. 줄 끝·중간의 다른 괄호는 기다림이 아니다.
  const lines=[
    '- 사용자 할 일: 12/28 00:00 이후 사진 PC에서 고른 사진 목록을 다시 만들고 `make-album.sh`를 실행해 앨범과 목록을 가족 폴더에 올린다. 순서는 `runs/EX-06/user-todo.md`. (기한: 2026-12-28 12:00)',
    '- 사용자 할 일: 페이지 서버를 다시 시작하고 `projects.md`의 CoS 번호를 확인한다 (AP-62·63·67·68·69·71·73·74·77·80 반영, 절차 `runs/AP-67/user-todo.md`)',
    '- 사용자 할 일: 앨범 화면(앨범 현황, 사진 목록)을 로그인해 확인하거나(EX-07: 색을 고르고 사진이 가려지지 않는지 본다), 시험 계정을 새로 만든다. 방법은 `runs/EX-02/user-todo.md`',
    '- 사용자 할 일(보류): 화분 1·2·4에 물을 언제 줄지 정해서 PM에게 알려 준다.',
    '- 사용자 할 일: 15:30 독서 모임 전에 `runs/EX-01/report.md`의 줄거리를 읽는다 (기한: 2026-12-15)',
  ];
  assert.deepEqual(todosOf(lines),[
    {text:lines[0].slice(11,lines[0].indexOf(' (기한:')),due:'2026-12-28 12:00',held:false,wait:''},
    {text:lines[1].slice(11),due:'',held:false,wait:''},
    {text:lines[2].slice(11),due:'',held:false,wait:''},
    {text:'화분 1·2·4에 물을 언제 줄지 정해서 PM에게 알려 준다.',due:'',held:true,wait:''},
    {text:'15:30 독서 모임 전에 `runs/EX-01/report.md`의 줄거리를 읽는다',due:'2026-12-15 23:59',held:false,wait:''},
  ]);
});

test('서버: 기다림 표시는 기한 앞뒤 어디에 와도 읽고 글에서 뺀다',()=>{
  const text='뒤에 워커가 알리면 앨범 화면에서 사진 제목을 입력한다';
  const want=(due='')=>({text,due,held:false,wait:'EX-32 워커 알림'});
  assert.deepEqual(todosOf([`- 사용자 할 일: ${text} (기다림: EX-32 워커 알림)`]),[want()]);
  assert.deepEqual(todosOf([`- 사용자 할 일: ${text} (기다림: EX-32 워커 알림) (기한: 2026-12-20 18:00)`]),[want('2026-12-20 18:00')]);
  assert.deepEqual(todosOf([`- 사용자 할 일: ${text} (기한: 2026-12-20 18:00) (기다림: EX-32 워커 알림)`]),[want('2026-12-20 18:00')]);
  assert.deepEqual(todosOf([`- 사용자 할 일(보류): ${text} (기다림: EX-32 워커 알림)`]),[{...want(),held:true}]);
  // 표시를 지워도 글이 같아 완료·의견·처음 본 시각이 이어진다.
  assert.equal(todosOf([`- 사용자 할 일: ${text}`])[0].text,text);
  // 값이 비었거나 줄 중간에 있으면 표시가 아니다.
  assert.deepEqual(todosOf(['- 사용자 할 일: 확인한다 (기다림: )']),[{text:'확인한다 (기다림: )',due:'',held:false,wait:''}]);
  assert.equal(todosOf(['- 사용자 할 일: 확인한다 (기다림: AP-1 병합 뒤) 그리고 알린다'])[0].wait,'');
});

test('페이지: 기다림 표시가 있으면 글 모양과 관계없이 기다리는 중이다',()=>{
  const now=at('2026-12-17T10:00');
  const T32={id:'EX-32',waiting:'사용자 (표지 사진 고르기)'};
  const x={text:'뒤에 워커가 알리면 앨범 화면에서 사진 제목을 입력한다'};
  // AP-71은 같은 작업의 워커를 기다리는 이 줄을 오늘 할 일로 보였다.
  assert.equal(todoClass(T32,{...x,wait:''},now,2),'today');
  assert.equal(todoClass(T32,{...x,wait:'EX-32 워커 알림'},now,2),'waiting');
  assert.equal(todoClass(T32,{...x,wait:'EX-32 워커 알림',due:'2026-12-17 12:00'},now,2),'waiting');
  // 보류와 완료가 먼저다.
  assert.equal(todoClass(T32,{...x,wait:'w',held:true},now,2),'held');
  assert.equal(todoClass(T32,{...x,wait:'w',done:true},now,2),'today');
  // 표시가 없으면 AP-71의 추측을 그대로 쓴다.
  assert.equal(todoClass({id:'AP-69',waiting:''},{text:'AP-68 병합 뒤 PR을 연다'},now,2),'waiting');
});

test('현황: 내 확인 필요와 할 일 N건은 첫 화면에 보이는 할 일만 센다',()=>{
  const board=Function('browserStore',BLOCK+part('// 현황의 "내 확인 필요"','function boardTasks')+'return {openTodos,shownTodos,boardColumn}')(undefined);
  const now=at('2026-12-17T10:00');
  const t=(todos,status='외부 대기')=>({id:'EX-06',status,waiting:'사용자 (12/28 앨범 인쇄)',todos});
  // EX-06: 기한이 멀어 숨긴 할 일만 있으면 외부 대기 열에 있다.
  assert.equal(board.shownTodos(t([album]),now).length,0);
  assert.equal(board.shownTodos(t([album]),at('2026-12-26T09:00')).length,1);
  assert.equal(board.shownTodos(t([{text:'a',held:true},{text:'b',wait:'EX-32 병합 뒤'},{text:'c',done:true}]),now).length,0);
  assert.equal(board.shownTodos(t([{text:'a'},{text:'b',wait:'x'}]),now).length,1);
  assert.equal(board.boardColumn(t([{text:'b',wait:'x'}])),'외부 대기');
  assert.equal(board.boardColumn(t([{text:'a'}])),'내 확인');
  assert.equal(board.boardColumn(t([{text:'a'}],'끝남')),'완료');
});
