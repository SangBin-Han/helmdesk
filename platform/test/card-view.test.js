'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const code = name => fs.readFileSync(path.join(__dirname,'..',name),'utf8');
const html = code('index.html'), server = code('server.js');
const seen = new Map();
const projectCards = Function('browserStore',html.slice(html.indexOf('const cardKey ='),html.indexOf('function cardActions('))+'; return cardViewsFor')({getItem:k=>seen.get(k)});
const result = Function('taskState',server.slice(server.indexOf('function cardResult('),server.indexOf('function cardFacts('))+';return cardResult')(require('../task-state'));
const key = {project:'alpha',task:'X-1'};
const REASONS=['비밀값으로 보이는 값이 있어 숨겼습니다.','개인정보로 보이는 값이 있어 숨겼습니다.','내부 기록으로 보이는 값이 있어 숨겼습니다.','값이 너무 길어 숨겼습니다.'];
function sample(ms=0) {
  const at=new Date(ms).toISOString();
  return {generatedAt:at,projects:[{name:'alpha',tasks:[{id:'X-1',title:'카드',status:'할 수 있음'}]}],
    cardFacts:[{...key,elapsed:0}],queue:{alpha:{live:1,max:2}},lifecycle:{pms:{alpha:'live'}},
    dependencies:{at,failures:[],nodes:[{...key,phase:'waiting',dispatchState:'first_wait',errors:[],blockers:[],cycles:[],conditions:[],reviews:[],waits:[]}]},
    reviewDetails:{version:1,tasks:[{...key,status:'unknown'}]}};
}
const view=(s,old=new Map())=>projectCards(s,old).get('alpha/X-1');

test('공개 문구와 실제 사용 시각만 표시한다',()=>{
  const r=result('## 사용자에게 전달할 결과\n요약: 고쳤습니다.\n사용법: 열어 보세요.\n한계: 세션 메시지\n사용 가능 시각: 2025-02-29 11:11');
  // AP-62: '세션 메시지' 같은 업무 단어는 더 이상 막지 않는다.
  assert.deepEqual(r,{summary:'고쳤습니다.',usage:'열어 보세요.',limits:'세션 메시지',available:null});
  assert.equal(result('ctx_abcdef').summary,null);
  assert.equal(result('## 사용자에게 전달할 결과\n사용 가능 시각: 2025-02-28 11:11').available,'2025-02-28 11:11');
});
test('확인은 프로젝트와 작업, 결과 판본에만 적용한다',()=>{
  const s=sample();
  s.projects[0].tasks[0].status='끝남';
  Object.assign(s.cardFacts[0],{version:'a'.repeat(64),result:{summary:'변경 내용'}});
  const first=view(s);
  seen.set(first.marker,'1');
  assert.equal(view(s).unread,false);
  assert.match(view(s).lines.join(' '),/변경 내용/);
  assert.doesNotMatch(view(s).lines.join(' '),/사용법|한계|사용 가능/);
  s.cardFacts[0].version='b'.repeat(64);
  assert.equal(view(s).unread,true);
  s.cardFacts[0].project='beta';
  assert.equal(view(s),undefined);
});
test('10분 연속 관측과 중단, 정원 부족, 배정, 관측 누락',()=>{
  let old=new Map();
  for(let i=0;i<=585000;i+=15000) old=projectCards(sample(i),old);
  assert.equal(view(sample(599999),old).overdue,false);
  assert.equal(view(sample(600000),old).overdue,true);
  assert.equal(view(sample(630000),old).overdue,false);
  for(const block of [s=>s.queue.alpha.live=2,s=>s.queue.alpha.live=null,s=>s.dependencies.nodes[0].blockers.push('permission'),s=>s.dependencies.nodes[0].dispatchState='active']) {
    const s=sample(600000); block(s);
    assert.equal(view(s,old).since,undefined);
    assert.equal(view(sample(615000),projectCards(s,old)).overdue,false);
  }
});
test('후속 통과만으로 지적을 닫지 않고 충돌 뒤에는 이전 상세를 비운다',()=>{
  const s=sample(), n=s.dependencies.nodes[0], r=s.reviewDetails.tasks[0];
  const finding={summary:['검토 사유','영향','수정 방법'],resolution:null};
  r.status='ok';
  r.rows=[{kind:'result',role:'design',round:1,verdict:'revise',findings:[finding]},
    {kind:'result',role:'design',round:2,verdict:'pass',findings:[]}];
  n.reviews=r.rows.map(({findings,...x})=>({...x,start:x.round,issueCount:findings.length}));
  n.waits=[{round:1,reason:'review',start:0,end:0,ms:0}]; n.waitMs=0;
  assert.match(view(s).lines.join(' '),/검토 2회 · 경과 0분 · 대기 0분.*해결 여부 미확인/);
  finding.resolution=2;
  assert.match(view(s).lines.join(' '),/2차에서 해결 확인/);
  const before=projectCards(s,new Map());
  r.status='conflict'; n.waits=[];
  assert.doesNotMatch(view(s,before).lines.join(' '),/수정 방법|검토 2회|대기 0분/);
  s.dependencies.failures.push({denied:true});
  assert.equal(view(s,before),undefined);
});
test('날짜형 공개 작업은 집계에 포함하되 보고서 경로로 사용하지 않는다',()=>{
  const facts=Function('allTasks','taskState','TASK_RE','require','guides','ROOT',
    server.slice(server.indexOf('function cardFacts('),server.indexOf('function today()'))+';return cardFacts');
  const project='alpha',task='R20261213-010101-abc';
  let reads=0;
  const collect=facts(p=>p.tasks,require('../task-state'),/^[A-Z]{1,6}-\d{1,4}$/,require,{snapshot(){reads++;}},'/');
  const rows=collect({projects:[{name:project,tasks:[{id:task,status:'끝남'}],conflicts:new Set()}],dependencies:{failures:[]}},
    {failures:[],changes:[]},new Map([[project,1]]));
  assert.equal(reads,0);
  assert.equal(rows[0].task,task);
  assert.match(rows[0].version,/^[a-f0-9]{64}$/);
});

const heading='## 사용자에게 전달할 결과\n';
test('혼합 문구와 명시 항목을 우선하고 없는 항목만 보완한다',()=>{
  const line='MC-36: API/UI 결과를 cardResult / task_id에서 확인합니다.';
  assert.equal(result(heading+'- 요약: '+line).summary,line);
  assert.equal(result('입력/출력 UI 개선').summary,'입력/출력 UI 개선');
  assert.equal(result('## 결과\n'+line+'\n## 한계\nOnly local tests passed.').limits,'Only local tests passed.');
  assert.equal(result('# 보고서\n'+line+'\n## 내부\n비공개').summary,line);
  assert.deepEqual(result('첫 결과입니다.\n## 한계\n로컬 확인만 했습니다.\n'+heading+'사용법: UI 열기\n## 내부\n요약: 무시합니다.'),
    {summary:'첫 결과입니다.',usage:'UI 열기',limits:'로컬 확인만 했습니다.',available:null});
  assert.equal(result('첫 결과입니다.\n'+heading+'요약: Tests passed.').summary,'Tests passed.');
});
test('내부 기록과 비공개 값은 명시 항목과 대체 문구 모두에서 제외한다',()=>{
  for(const x of ['<img onerror=alert(1)>','ctx_abcdef','토큰: 예시','test@example.invalid','010-1234-5678','홍길동','홍길동 님','/Users/demo/private','Bearer abc','API_KEY: abc','password: abc','task_abc','ghp_fake','DEBUG: started','127.0.0.1','sk-test-abc']) {
    const r=result('정상 문구입니다.\n'+heading+'요약: '+x+'\n한계: '+x+'\n사용법: '+x);
    assert.deepEqual({...r,hidden:undefined},{summary:null,usage:null,limits:null,available:null,hidden:undefined},x);
    assert.deepEqual(Object.keys(r.hidden).sort(),['limits','summary','usage'],x);
    const f=result(x+'\n## 한계\n'+x);
    // 문장이 아닌 대체 문구는 분석 단계에서 빠지므로 이유가 없을 수 있다.
    assert.equal(f.summary,null,x); assert.equal(f.limits,null,x);
    for(const reason of Object.values(f.hidden||{})) assert.ok(REASONS.includes(reason),x);
    assert.ok(!JSON.stringify([r,f]).includes(x),x);
  }
  for(const t of ['홍길동','John Smith','---\n## 결과\nSensitive details.\n---','<pre>\n'+heading+'요약: 숨김\n</pre>','','## 내부\nInternal notes.','---\nInternal notes.\n---','~~~\n'+heading+'요약: 숨김\n~~~','    '+heading+'    요약: 숨김','<!--\n'+heading+'요약: 숨김\n-->'])
    assert.equal(result(t).summary,null);
});
test('빈 상세만 생략하고 0과 false는 남긴다',()=>{
  const s=sample();
  s.projects[0].tasks[0].status='끝남';
  Object.assign(s.cardFacts[0],{version:'a'.repeat(64),result:{usage:0,limits:false}});
  const lines=view(s).lines.join(' ');
  assert.match(lines,/공개 요약 없음.*사용법 · 0.*한계 · false.*완료일 · 미확인.*검토 미확인 · 경과 0분/);
  assert.doesNotMatch(lines,/사용 가능|대기|검토 사유/);
});

test('합성 보고서만 읽고 카드에 공개 결과와 실제 대기 시간만 전달한다',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mc36-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'runs','X-1');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'verify.md'),'Internal notes.');
  const collect=Function('allTasks','taskState','TASK_RE','require','guides','ROOT','fs','path',
    server.slice(server.indexOf('function cardResult('),server.indexOf('function today()'))+';return cardFacts')(
      p=>p.tasks,require('../task-state'),/^[A-Z]{1,6}-\d{1,4}$/,require,require('../guides'),root,fs,path);
  const s=sample();
  s.projects[0].conflicts=new Set();
  s.projects[0].tasks[0].status='끝남';
  for(const [text,expected] of [['API/UI: MC-36 완료\n## 한계\nLocal only.','API/UI: MC-36 완료'],
    [heading+'요약: Mixed UI 확인\n한계: <script>','Mixed UI 확인'],['password: abc','공개 요약이 없습니다.'],[heading+'요약: password: abc','숨김 · 비밀값으로 보이는 값이 있어 숨겼습니다.'],['','공개 요약이 없습니다.']]){
    fs.writeFileSync(path.join(dir,'report.md'),text);
    s.cardFacts=collect(s,{changes:[],failures:[]},new Map([['alpha',1]]));
    assert.equal(view(s).summary,expected);
    assert.doesNotMatch(JSON.stringify(s.cardFacts),/Internal|script|password/);
  }
});

function checkCard(text, expected={}, forbidden=[]) {
  const collect=Function('allTasks','taskState','TASK_RE','require','guides','ROOT','fs','path',
    server.slice(server.indexOf('function cardResult('),server.indexOf('function today()'))+';return cardFacts')(
      p=>p.tasks,require('../task-state'),/^X-1$/,require,{snapshot:()=>({text})},'/',{existsSync:file=>file===path.join('/','runs','X-1','report.md')},path);
  const s=sample();
  s.projects[0].conflicts=new Set();
  s.projects[0].tasks[0].status='끝남';
  s.cardFacts=collect(s,{changes:[],failures:[]},new Map([['alpha',1]]));
  const facts=JSON.stringify(s.cardFacts), lines=view(s).lines.join('\n');
  for(const marker of forbidden) {
    assert.ok(!facts.includes(marker),'unexpected marker in facts');
    assert.ok(!lines.includes(marker),'unexpected marker in lines');
  }
  const {hidden,...shown}=s.cardFacts[0].result;
  assert.deepEqual(shown,{summary:null,usage:null,limits:null,available:null,...expected});
  for(const [k,reason] of Object.entries(hidden||{})) {
    assert.ok(REASONS.includes(reason),'unknown reason');
    assert.equal(shown[k],null);
    assert.ok(lines.includes('숨김 · '+reason));
  }
  for(const value of Object.values(expected)) assert.ok(lines.includes(value));
}
function routes(x) {
  return [heading+'요약: '+x+'\n사용법: '+x+'\n한계: '+x,
    x+'\n## 한계\n'+x,'요약: '+x+'\n## 한계\n한계: '+x];
}
for(const [label,marker] of [['Basic ',Buffer.from('demo:test').toString('base64')],
  ['DB_PASS: ','sample'],['고객: ','가나다'],['계정: ','sample'],['로그: ','Build dump.'],
  ['mobile: ','sample'],['Error: ','Build dump.']]) {
  test('공개 항목과 본문에서 차단 '+label,()=>{
    for(const text of routes(label+marker)) checkCard(text,{},[marker]);
  });
}
const intro='Intro marker.', limit='Limit marker.', fallback=intro+'\n## 한계\n'+limit+'\n'+heading;
for(const [before,after] of [['',' <!-- note -->'],['<!-- note -->\n',''],['<!--\nnote\n-->\n','']]) {
  test('주석이 있어도 차단된 항목을 보완하지 않는다 '+(after?'inline':before.startsWith('<!-- note')?'single':'multi'),()=>{
    checkCard(fallback+before+'- 요약: password: sample'+after+'\n- 한계: password: sample'+after,
      {},[intro,limit,'sample']);
  });
}
test('실제로 없는 항목만 보완한다',()=>{
  checkCard(fallback+'<!-- note -->\n사용법: UI 열기',{summary:intro,limits:limit,usage:'UI 열기'});
});
for(const opener of ['- ','  1. - ','    + ']) {
  test('목록 내부 코드의 제목은 무시한다 '+opener,()=>{
    checkCard('## 내부\n'+opener+'```md\n  ## 결과\n  Build dump.\n  ## 한계\n  Limit dump.\n  ```',{},['dump']);
  });
}
for(const x of ['Mobile UI 개선','Error handling 개선','로그인/로그아웃 개선']) {
  test('정상적인 혼합 문구 '+x,()=>{
    routes(x).forEach((text,i)=>checkCard(text,{summary:x,limits:x,...(i?{}:{usage:x})}));
  });
}
test('주석 안의 제목과 항목은 무시하고 실제 절 경계는 유지한다',()=>{
  checkCard(fallback+'<!--\n## 내부\n요약: Hidden marker.\n-->\n요약: password: sample\n## 내부 <!-- note -->\n사용법: Hidden marker.',
    {limits:limit},[intro,'Hidden','sample']);
});

for(const label of ['DB_USER: Demo DB_PASS2:', '고객번호:', '계정명:', 'account_id:', 'customer_id:',
  'BUILD_LOG:', 'BillingOwner7 :', 'PROFILE-CODE_9:', '운영담당번호:', 'DB_PASS3 -', 'clientAccount42 ',
  'DBPASS2 -','customerid ', 'BUILDLOG7 ', 'BUILD_LOG4 ', 'db.user7 ', '고객번호2 -', 'API/UI: DB_PASS2:', 'MC-36: BuildLog3:', 'service_key2=', '운영코드：']) {
  for(const [i,text] of routes(label+' Canary value.').entries()) {
    test('복합 항목 차단 '+label+' 경로 '+i,()=>checkCard(text,{},['Canary']));
  }
}
for(const [opening,closing] of [['- ~~~','~~~'],['  1. - ````md','````']]) {
  const prefix=fallback+'<!-- note -->\n'+opening+'\n  ## 한계\n  Hidden sentence.\n  <!--\n  '+closing+'\n';
  test('코드 뒤 거부된 항목 우선 '+opening,()=>{
    checkCard(prefix+'- 요약: password: Canary\n- 한계: password: Canary',{},[intro,limit,'Hidden','Canary']);
    checkCard(prefix+'<!-- note -->\n요약: DB_PASS2: Canary <!-- note -->\n한계: BUILD_LOG: Canary',{},[intro,limit,'Hidden','Canary']);
  });
  test('코드 뒤 실제 누락 항목만 보완 '+opening,()=>{
    checkCard(prefix+'사용법: UI 열기',{summary:intro,limits:limit,usage:'UI 열기'},['Hidden']);
    checkCard(prefix+'요약: Mobile UI 개선',{summary:'Mobile UI 개선',limits:limit},['Hidden',intro]);
  });
}
for(const x of ['Dialog UI 개선','Catalog 검색 개선','API v2.0 개선','API/UI MC-36 개선','MC-36: API/UI 결과를 cardResult / task_id에서 확인합니다.','API/UI: MC-36 완료','UI 개선 - 로컬 확인']) {
  test('정상 구두점과 식별자 '+x,()=>{
    routes(x).forEach((text,i)=>checkCard(text,{summary:x,limits:x,...(i?{}:{usage:x})}));
  });
}

test('주석과 목록 코드 뒤 명시 항목을 거부하면 도입부와 한계도 숨긴다',()=>{
  checkCard(fallback+'<!-- note -->\n- ~~~\n  ## 한계\n  Hidden sentence.\n  ~~~\n요약: password: Canary\n한계: password: Canary',
    {},[intro,limit,'Hidden','Canary']);
});

// AP-62: 거르는 규칙이 정상 문장을 막지 않는지 보는 보고서 다섯 건의 공개 절. 모두 지어낸 예시다.
const REPORTS = {
  'EX-04':['책 목록 내보내기 PR 2개(API #12, 웹 #34)를 병합하고 시험 서버에 올렸다. 시험 DB에 마이그레이션 `AddBookExportHistory1700000000000`이 적용됐다. 올리기 전 사본은 test01에 있다.',
    'https://alpha-dev.example.test/admin/books/export-log 에서 사서 계정으로 로그인하고 책 관리 > 내보내기 기록을 연다.',
    '로그인한 화면과 큰 파일은 확인하지 못했다(시험 관리자 계정 없음, 큰 파일 금지). 운영 배포 전에 책 표지 그림을 직접 골라야 한다.'],
  'EX-02':['beta에 사진 앨범 정렬을 추가했다. 이름·날짜·크기·색상별로 순서와 빠진 사진을 보이고, 관리자 화면에 "앨범 현황"과 "사진 목록"을 만들었다(alpha와 같은 화면). 문자·메일 공유는 그대로다. PR: beta-api #56, beta #78.',
    '병합·배포 뒤 관리자 > 앨범 관리 > 사진 정렬에서 본다.',
    '앨범 표를 만드는 마이그레이션은 아직 적용 전이다. 좁은 화면과 인쇄 모양은 시험 기기가 없어 확인하지 못했다.'],
  'EX-51':['요리법 안내 글의 질문 1~5번에 답을 달았다. 손님이 로그인 없이 별점을 볼 수 있는지(중요)도 적었다. 질문 밖에서 `/_docs/print` 권한 안내의 오타도 찾았다.',
    '`D:\\workspace\\ai-team\\runs\\EX-51\\draft.md`를 읽은 뒤 Notion "메모"란에 붙인다.',
    '글만 읽고 답했으며 AWS 요금은 계산하지 않았다. 시험 부엌에서 만들어 보지는 않았다. `recipe_note` 컬럼 길이는 확인하지 못했다.'],
  'EX-06':['봄 소풍 사진을 날짜별로 모으고 파일마다 크기(바이트)와 SHA-256을 적는 도구를 만들었다. 연습 폴더에서 자정 전후 사진·2026-02/03 추가분이 맞게 들어갔다.',
    '`runs/EX-06/usage.md`를 읽고 3월 9일 00:00이 지나면 사진 PC에서 켠다. 처음에는 `--dry-run`을 붙여 사진 수만 센다.',
    '사진 PC에서는 아직 켜지 않았다. 뺄 사진은 3월 2일 DB에서 골랐고, 사진원본_240101의 하위 폴더 이름은 확인하지 못했다.'],
  'EX-54':['날씨·메일 미리 보기 API 두 개에 하루 사용 횟수 표시를 추가했습니다. 계정이 없으면 401, 다른 계정이면 403으로 응답합니다.',
    'PR #90(https://github.com/example-org/beta-api/pull/90)을 검토하고 병합하세요.',
    '병합과 배포 전입니다. 이름을 바꿀 관리자 API 3개(날씨 표 엑셀 다운로드, 도시 목록·상세)는 남아 있습니다.']
};
const shownAs = x => x.replace(/`/g,'');
for (const [id,[summary,usage,limits]] of Object.entries(REPORTS)) {
  test('정상 보고서의 공개 절을 카드에 보인다 '+id,()=>{
    checkCard('# '+id+' 보고서\n\n'+heading+'\n- 요약: '+summary+'\n- 사용법: '+usage+'\n- 한계: '+limits+'\n\n## 확인한 것\n내부 메모.',
      {summary:shownAs(summary),usage:shownAs(usage),limits:shownAs(limits)},['내부 메모','`']);
  });
}

// 실제 값이 아닌 모양만 흉내 낸 가짜 값이다.
const fakeKey = ['x7Kp9QwE2mZr','4TfB8nYcL1vD'].join('');
const BLOCKED = [
  ['secret','ghp_'+'abcdefghij0123456789'], ['secret','github_pat_'+'11ABCDEFG0123'], ['secret','AKIA'+'ABCDEFGHIJKLMNOP'],
  ['secret','sk-'+'proj-abc123'], ['secret','xoxb-'+'123-456-abc'], ['secret','eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl'],
  ['secret','-----BEGIN PRIVATE KEY-----'], ['secret','Authorization: Bearer abc.def'], ['secret','키는 '+fakeKey+'입니다.'],
  ['secret','0123456789abcdef0123456789abcdef'], ['secret','https://demo:pw@example.test/a'], ['secret','https://example.test/cb?code=abc'],
  ['secret','https://hooks.slack.com/services/T0/B0/XXXX'], ['secret','비밀번호는 Abc12345! 입니다.'], ['secret','password=hunter22'],
  ['secret','DB_PASS: sample'], ['secret','토큰: 예시'],
  ['personal','담당 메일 test.user@example.invalid 로 보냈다.'], ['personal','연락은 010-1234-5678 로 한다.'], ['personal','+82 10 1234 5678'],
  ['personal','02-123-4567 로 전화한다.'], ['personal','900101-1234567'], ['personal','카드 1234-5678-9012-3456'], ['personal','계좌 123-456789-01-234'],
  ['personal','서버 10.0.12.7 에서 확인했다.'], ['personal','fe80:0:0:0:200:f8ff:fe21:67cf 확인'], ['personal','C:\\Users\\someone\\Desktop\\a.txt 를 열었다.'],
  ['personal','/home/someone/a.txt 를 열었다.'], ['personal','홍길동 님이 확인했다.'], ['personal','이름: 홍길동'], ['personal','고객: 가나다'],
  ['secret','결과 ｐａｓｓｗｏｒｄ： ｈｕｎｔｅｒ２２'], ['secret','값 ｇｈｐ＿ａｂｃｄｅｆｇｈｉｊ０１２３４５ 입니다.'],
  ['secret','값 '+['Qm7vT2xLp9','Rk4wZ8nB3cY','Hd6sJ1fG5tN','Wq0eV'].join('/')+' 입니다.'],
  ['internal','<script>alert(1)</script>'], ['internal','ctx_0a1b2c3d 작업'], ['internal','DEBUG: started'], ['internal','12:03:44 빌드 시작'], ['internal','2026-12-17 09:30 ERROR 실패'], ['internal','BUILD_LOG4 Canary value.'],
  // AP-62 보안 검토 1차(lead-security.md): 백틱·겹친 공백으로 끊은 값, 짧은 이름 뒤 비밀번호, 띄어 쓴 전화번호, 인코딩한 메일 주소.
  ['personal','연락처는 user`@`example.com 으로 보내면 됩니다.'], ['personal','문의는 010`-1234-`5678 로 합니다.'],
  ['personal','서버는 192.168`.0.1 에서 실행합니다.'], ['personal','문의는 010  1234  5678 로 합니다.'],
  ['secret','gh`p_`ABCDEFGHIJ0123456789 값'],
  ['secret','pw: Hunter2!x 로 접속합니다.'], ['secret','접속 정보: admin / P@ssw0rd 를 씁니다.'],
  ['personal','문의는 010 - 1234 - 5678 로 합니다.'], ['personal','메일 user%40example.com 로 보냅니다.'],
  ['personal','https://example.com/u/user%40mail.com'],
  // 같은 검토의 작업 제안 중 기준 판본에서도 보이던 값.
  ['secret','DB 접속은 root / Qwer1234! 로 합니다.'], ['secret','비밀번호는 correcthorse 입니다.'], ['personal','서버 192。168。0。1 확인'],
  // AP-64(AP-62 보안 재점검의 작업 제안): '@' 앞뒤 공백, 점 앞 공백, 두 번 이상 인코딩한 값, 정수·16진수로 쓴 IP.
  ['personal','연락처는 name @ example.com 으로 보냅니다.'], ['personal','메일 name\t@\texample.com 로 보냅니다.'],
  ['personal','메일은 name@ example . com 입니다.'],
  ['personal','서버는 10 .0 .0 .1 에서 실행합니다.'], ['personal','서버 192 .168 .0 .1 확인'],
  ['personal','메일 user%2540example.com 로 보냅니다.'], ['personal','https://example.com/u/user%252540mail.com'],
  ['secret','값 gh'+'p%255Fabcdefghij0123456789 입니다.'],
  ['personal','서버는 167772161 에서 실행합니다.'], ['personal','서버는 3232235521 에서 실행합니다.'],
  ['personal','서버는 0x0A000001 에서 실행합니다.'], ['personal','서버 0xc0a80001 확인'],
  ['personal','http://167772161/ 로 접속한다.'], ['personal','서버 IP는 16777217 입니다.'], ['personal','서버 주소는 3232235521.'],
  ['personal','서버는 ３２３２２３５５２１ 에서 실행합니다.'], ['personal','서버는 192 . 168 . 0 . 1 입니다.'],
  ['personal','메일 user%25252540example.com 로 보냅니다.'], ['personal','서버 3232235521 분석 결과']
];
for (const [kind,x] of BLOCKED) {
  test('비밀값·개인정보 모양은 막고 이유만 보인다 '+x.slice(0,24),()=>{
    const reason={secret:REASONS[0],personal:REASONS[1],internal:REASONS[2]}[kind];
    const r=result('정상 문구입니다.\n'+heading+'요약: '+x+'\n사용법: '+x+'\n한계: '+x);
    assert.deepEqual([r.summary,r.usage,r.limits],[null,null,null],x);
    assert.deepEqual(r.hidden,{summary:reason,usage:reason,limits:reason},x);
    assert.ok(!JSON.stringify(r).includes(x),x);
  });
}

for (const x of ['세션 메시지를 정리했다.','경로, 주소, 인증, 메시지, 로그, 이메일 문구를 고쳤다.','C:\\tmp\\file 을 지웠다.','../private 폴더는 그대로 둔다.',
  'logs/file.txt 에 남겼다.','https://example.invalid 에서 본다.','PR #12의 `run()` 함수와 "따옴표", ~ 물결을 고쳤다.','비밀번호 재설정 화면을 고쳤다.',
  '토큰은 1시간 뒤 만료된다.','2026-12-17 09:30에 배포했다.','Error handling 개선','user guide를 고쳤다.','https://github.com/o/r/blob/main/x.js#L10 을 본다.',
  '비밀번호는 bcrypt 로 저장한다.','로그인 화면은 src/login.js 에 있다.','API / UI 문구를 고쳤다.','URL의 %20 공백을 고쳤다.','버전 1.2.3 을 배포했다.',
  // AP-64: 새 규칙이 평범한 숫자, 버전, 날짜, '@' 문구를 막지 않는지 본다.
  'react @ 18.2.0 으로 올렸다.','@types/node 를 추가했다.','알림은 @here 로 보낸다.','20261217 배포본을 올렸다.','테스트 123456789건을 처리했다.',
  '로그를 1234567890 바이트 줄였다.','12345678 개 행을 옮겼다.','순서는 1. 2. 3. 4 로 정했다.','진행률 100% 달성','2026. 12. 17. 배포','PR #213을 열었다.',
  '테스트 181개가 모두 통과했다.','0xFF 값을 고쳤다.','응답 시간 1500ms 로 줄였다.','조회수 1,234,567,890회']) {
  test('평범한 문장과 업무 단어는 통과한다 '+x.slice(0,20),()=>{
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,shownAs(x)); assert.equal(r.hidden,undefined);
  });
}

test('긴 값은 버리지 않고 220자로 자른다',()=>{
  const long='가나다라마바사 '.repeat(40);
  const r=result(heading+'요약: '+long);
  assert.equal([...r.summary].length,220); assert.ok(r.summary.endsWith('…')); assert.ok(long.startsWith(r.summary.slice(0,-1)));
  assert.equal(result(heading+'요약: '+'z'.repeat(300)).summary.length,220);
});
test('자르는 위치에 걸친 비밀값도 막는다',()=>{
  const r=result(heading+'요약: '+'가'.repeat(210)+' '+fakeKey+' 끝.');
  assert.equal(r.summary,null); assert.equal(r.hidden.summary,REASONS[0]);
  assert.ok(!JSON.stringify(r).includes(fakeKey.slice(0,8)));
});
test('카드는 숨긴 항목의 이유만 보이고 값은 보이지 않는다',()=>{
  checkCard(heading+'요약: 배포했다.\n사용법: password=hunter22\n한계: 연락은 010-1234-5678 로 한다.',
    {summary:'배포했다.'},['hunter22','1234-5678']);
});
// AP-85: 긴 한 줄이 상태 계산을 멈추지 않게 한다. 기준 판본에서 50,000자 'a.' 한 줄은 36초, '1.' 한 줄은 41초 걸렸다.
const LONG=REASONS[3];
const timed=fn=>{ const t=process.hrtime.bigint(); const r=fn(); return [r,Number(process.hrtime.bigint()-t)/1e6]; };
test('2,000자를 넘는 값은 검사 전에 고정 문구로 숨기고 1초 안에 끝난다',()=>{
  for (const unit of ['a.','1.','%25','a: ','가.','a@','a-b.','x_y.']) {
    const x=unit.repeat(Math.ceil(50000/unit.length));
    const [r,ms]=timed(()=>result(heading+'요약: '+x+'\n사용법: '+x+'\n한계: '+x));
    assert.ok(ms<500,unit+' '+ms+'ms');
    assert.deepEqual([r.summary,r.usage,r.limits],[null,null,null],unit);
    assert.deepEqual(r.hidden,{summary:LONG,usage:LONG,limits:LONG},unit);
  }
  // 대체 문구(공개 절이 없는 보고서)도 같은 상한을 거친다.
  const [r,ms]=timed(()=>result('## 결과\n'+'a.'.repeat(25000)));
  assert.ok(ms<500,ms+'ms'); assert.equal(r.summary,null); assert.equal(r.hidden.summary,LONG);
});
test('상한 바로 아래의 긴 줄도 빨리 끝난다',()=>{
  for (const unit of ['a.','1.','a.b-','가a.','㏂','⒈','⑴']) {
    const x=unit.repeat(Math.floor(2000/unit.length));
    const [,ms]=timed(()=>result(heading+'요약: '+x+'\n사용법: '+x+'\n한계: '+x));
    assert.ok(ms<300,unit+' '+ms+'ms');
  }
});
test('긴 값 안의 비밀값과 개인정보는 어디에 있어도 보이지 않는다',()=>{
  const pad='평범한 문장입니다. '.repeat(200);
  for (const hide of [fakeKey,'user@example.com','010-1234-5678','password=hunter22','ghp_ABCDEFGHIJ0123456789']) {
    for (const x of [hide+' '+pad, pad+' '+hide, pad.slice(0,1000)+hide+pad.slice(0,1000)]) {
      const r=result(heading+'요약: '+x);
      assert.equal(r.summary,null); assert.equal(r.hidden.summary,LONG);
      assert.ok(!JSON.stringify(r).includes(hide),hide);
      assert.ok(!JSON.stringify(r).includes('평범한'),hide);
    }
  }
});
test('NFKC로 늘어나 상한을 넘는 값도 길이 이유로 숨긴다',()=>{
  for (const unit of ['㏂','⒈','⑴']) {
    const x=unit.repeat(1999)+' user@example.com';
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,null,unit); assert.equal(r.hidden.summary,LONG,unit);
    assert.ok(!JSON.stringify(r).includes('example'),unit);
  }
  // 늘어나도 상한 안이면 평소처럼 검사한다.
  assert.equal(result(heading+'요약: '+'㏂'.repeat(400)+' user@example.com').hidden.summary,REASONS[1]);
});
test('상한 경계: 2,000자는 검사하고 2,001자는 숨긴다',()=>{
  const at=(n,tail='')=>'가'.repeat(n-tail.length)+tail;
  assert.equal([...result(heading+'요약: '+at(2000)).summary].length,220);
  assert.equal(result(heading+'요약: '+at(2001)).hidden.summary,LONG);
  // 2,000자 안의 메일은 개인정보 이유로, 상한을 넘으면 길이 이유로 숨긴다. 어느 쪽도 값은 보이지 않는다.
  const mail=' user@example.com';
  assert.equal(result(heading+'요약: '+at(2000,mail)).hidden.summary,REASONS[1]);
  assert.equal(result(heading+'요약: '+at(2001,mail)).hidden.summary,LONG);
  // 앞뒤 공백과 제어 문자는 길이에 넣지 않는다.
  assert.equal([...result(heading+'요약: '+at(2000)+'   ').summary].length,220);
});
// 기준 판본의 두 정규식. 새 정규식은 묶음 중간에서 시작하지 않을 뿐 같은 결과를 내야 한다.
const OLD_MAIL=/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
const OLD_LABEL=/([가-힣A-Za-z0-9_.-]+) *(?:[:=：]|\s-(?:\s|$))/g;
// AP-64(#23)의 띄어 쓴 메일 정규식. AP-86 병합에서 앞에 lookbehind를 더했다. 판정은 같아야 한다.
const OLD_SPACED_MAIL=/[A-Za-z0-9._%+-]+ *@ *[A-Za-z0-9-]+(?: *\. *[A-Za-z0-9-]+)*? *\. *[A-Za-z]{2,}(?![A-Za-z0-9])/;
test('메일·항목 이름 정규식은 기준 판본과 같은 판정을 낸다',()=>{
  const src=server.slice(server.indexOf('function cardResult('),server.indexOf('function cardFacts('));
  const mail=new RegExp(/(\/\(\?<!\[A-Za-z0-9\._%\+-\]\)[^\n]*?\/)\.test\(value\)/.exec(src)[1].slice(1,-1));
  const label=new RegExp(/body\.matchAll\(\/(\(\?<![^\n]*?)\/g\)/.exec(src)[1],'g');
  // lookbehind로 시작하는 줄만 찾는다. lookbehind가 빠지면 exec가 null을 돌려 이 시험이 실패한다.
  const spaced=new RegExp(/if \(\/(\(\?<!\[A-Za-z0-9\._%\+-\]\)\[A-Za-z0-9\._%\+-\]\+ \*@[^\n]*?)\/\.test\(value\)\)/.exec(src)[1]);
  assert.notEqual(spaced.source,OLD_SPACED_MAIL.source);
  let seed=85; const rnd=n=>((seed=(Math.imul(seed,1103515245)+12345)>>>0)>>>8)%n;
  const chars='aZ09._%+-@ :=：-가\t';
  for (let i=0;i<20000;i++) {
    let x=''; for (let j=rnd(24);j>=0;j--) x+=chars[rnd(chars.length)];
    assert.equal(mail.test(x),OLD_MAIL.test(x),JSON.stringify(x));
    assert.equal(spaced.test(x),OLD_SPACED_MAIL.test(x),JSON.stringify(x));
    assert.deepEqual([...x.matchAll(label)].map(m=>m[1]),[...x.matchAll(OLD_LABEL)].map(m=>m[1]),JSON.stringify(x));
  }
  for (const x of ['가나foo.bar@ex.com','a b.c@d.com','..a@b.co','name%40x@ex.org']) assert.equal(mail.test(x),true,x);
  for (const x of ['name @ example.com','name@ example . com','가나foo @ ex . org']) assert.equal(spaced.test(x),true,x);
  assert.equal(spaced.test('react @ 18.2.0'),false);
});
// AP-85 수정 1회차: 숫자 사이에 긴 공백 묶음이 있는 줄. 기준 판본에서 '+82'+공백150+'01'+공백150+'123'+공백150+'x'는 16초 걸렸다.
test('숫자 사이 공백 묶음과 비밀값 이름 뒤 공백 묶음도 상한 안에서 빨리 끝난다',()=>{
  const sp=m=>' '.repeat(m);
  for (const [x,limit] of [['+1'+sp(990)+'1'+sp(990)+'x',50],['01'+sp(990)+'123'+sp(990)+'x',50],
    ['+1'+sp(600)+'1'+sp(600)+'123'+sp(600)+'x',50],['+82'+sp(600)+'01'+sp(600)+'123'+sp(600)+'x',50],
    ['pw'+sp(1995)+'a',50],['token'+sp(1990)+'ab',50]]) {
    result(heading+'요약: 준비'); // 첫 호출의 준비 시간을 빼고 잰다.
    const [,ms]=timed(()=>result(heading+'요약: '+x+'\n사용법: '+x+'\n한계: '+x));
    assert.ok(ms<limit,JSON.stringify(x.replace(/ +/g,n=>'<'+n.length+'>'))+' '+ms+'ms');
  }
});
const cardSrc=server.slice(server.indexOf('function cardResult('),server.indexOf('function cardFacts('));
// 기준 판본의 전화번호와 비밀값 이름 정규식.
const OLD_PHONE=/(?<![\d.])(?:\+?82 *[.-]? *)?0\d{1,2} *[.)-]? *\d{3,4} *[.-]? *\d{4}(?![\d])|\+\d{1,3} *[.-]? *\d{1,4} *[.-]? *\d{3,4} *[.-]? *\d{4}(?!\d)/;
const OLD_PW=/(?:비밀번호|비번|암호|패스워드|토큰|password|passwd|passcode|passphrase|(?<![A-Za-z])pw|token|secret|api ?key)\s*(?:는|은|이|가|:|=|is|was)?\s*["'`]?([A-Za-z0-9!@#$%^&*_+=\/.~-]{6,})/gi;
test('전화번호 정규식은 기준 판본과 같은 판정을 낸다',()=>{
  const phone=new RegExp(/if \(\/(\(\?<!\[\\d\.\]\)\(\?:\\\+\?82[^\n]*?)\/\.test\(value\)\)/.exec(cardSrc)[1]);
  assert.notEqual(phone.source,OLD_PHONE.source);
  let seed=850; const rnd=n=>((seed=(Math.imul(seed,1103515245)+12345)>>>0)>>>8)%n;
  const pieces=['+','82','0','1','12','123','1234','5678','9','x','.',' ','  ',' . ',' - ','-',')',' ) ','010','+1','+82 '];
  const seen={true:0,false:0};
  for (let i=0;i<200000;i++) {
    let x=''; for (let j=3+rnd(10);j>0;j--) x+=pieces[rnd(pieces.length)];
    const old=OLD_PHONE.test(x);
    assert.equal(phone.test(x),old,JSON.stringify(x)); seen[old]++;
  }
  // 생성한 문자열이 양쪽 판정을 모두 충분히 거쳤는지 확인한다.
  assert.ok(seen.true>10000 && seen.false>10000,JSON.stringify(seen));
  for (const x of ['010-1234-5678','010 1234 5678','010.1234.5678','01012345678','+82 10-1234-5678','+82-10-1234-5678','+8210 1234 5678',
    '(02)123-4567','02) 123 - 4567','+1 415 555 1234','010 - 1234 - 5678']) assert.equal(phone.test(x),true,x);
  for (const x of ['1010-1234-5678','010-1234-56789','.010-1234-5678','010-12-5678']) assert.equal(phone.test(x),false,x);
});
test('비밀값 이름 정규식은 기준 판본과 같은 위치와 값을 찾는다',()=>{
  const pw=new RegExp(/value\.matchAll\(\/(\(\?:비밀번호[^\n]*?)\/gi\)/.exec(cardSrc)[1],'gi');
  assert.notEqual(pw.source,OLD_PW.source);
  let seed=851; const rnd=n=>((seed=(Math.imul(seed,1103515245)+12345)>>>0)>>>8)%n;
  const pieces=['pw','apw','token','비번','password','api key','secret',' ','  ','\t','는','은',':','=','is','was','"','`','abc','12','!@','x','.','가'];
  let found=0;
  for (let i=0;i<100000;i++) {
    let x=''; for (let j=2+rnd(8);j>0;j--) x+=pieces[rnd(pieces.length)];
    const run=re=>[...x.matchAll(re)].map(m=>[m.index,m[0],m[1]]);
    const old=run(OLD_PW);
    assert.deepEqual(run(pw),old,JSON.stringify(x)); found+=old.length;
  }
  assert.ok(found>10000,String(found));
});
for (const x of ['연락처는 010 1234 5678 입니다.','국제 전화 +82 10-1234-5678 로 연락한다.','대표 번호 02) 123 - 4567 확인']) {
  test('전화번호 정규식을 바꾼 뒤에도 막는다 '+x.slice(0,20),()=>{
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,null,x); assert.equal(r.hidden.summary,REASONS[1],x);
  });
}
for (const x of ['비밀번호는 Abc12345! 입니다.','token = ab12cd34ef','pw   is   Qwer1234']) {
  test('비밀값 이름 정규식을 바꾼 뒤에도 막는다 '+x.slice(0,20),()=>{
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,null,x); assert.equal(r.hidden.summary,REASONS[0],x);
  });
}
for (const [kind,x] of [['personal','연락은 가나foo.bar@example.com 으로 합니다.'],['personal','담당 a.b-c_d@mail.example.org 확인'],
  ['secret','DB_PASS: 값을 바꿨다.'],['personal','계정: 새로 만들었다.'],['internal','설정.debug = 켜짐']]) {
  test('정규식을 바꾼 뒤에도 막는다 '+x.slice(0,20),()=>{
    const reason={secret:REASONS[0],personal:REASONS[1],internal:REASONS[2]}[kind];
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,null,x); assert.equal(r.hidden.summary,reason,x);
  });
}
for (const x of ['react 18.2.0 버전으로 올렸다.','버전 1.2.3 을 배포했다.','a.b.c 모듈과 x-y_z.js 파일을 고쳤다.','순서는 1. 2. 3. 4 입니다.']) {
  test('정규식을 바꾼 뒤에도 평범한 문장은 통과한다 '+x.slice(0,20),()=>{
    const r=result(heading+'요약: '+x);
    assert.equal(r.summary,x); assert.equal(r.hidden,undefined);
  });
}
