'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const projectOps = require('../project-ops');
// AP-81: Windows는 개발자 모드나 관리자 권한이 없으면 심볼릭 링크를 만들지 못한다. 그런 PC에서는 링크를 쓰는 시험을 건너뛴다.
const canLink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-'));
  try { fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b')); return true; } catch { return false; }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
const noLink = '이 PC에서는 심볼릭 링크를 만들 수 없습니다.';
const now = Date.parse('2026-12-15T00:00:00Z');
const status = {observedAt:'2026-12-15T08:30:00+09:00',health:'정상',reason:'응답 확인',
  kpis:[{label:'오늘 주문(건)',value:0},{label:'실패',value:null,tone:'good'}]};
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ops-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write = (file,value) => {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof value === 'string' ? value : JSON.stringify(value));
  };
  const config = path.join(root,'settings/project-ops.json');
  const file = path.join(root,'workspaces/shop/STATUS.json');
  write(path.join(root,"ledger/shop.md"),"- 대상 폴더: "+path.dirname(file));
  write(path.join(root,'projects.md'),'| shop | ledger/shop.md | demo | | 종료 | 없음 |\n| beta | ledger/beta.md | demo | | 종료 | 없음 |\n');
  return {root,file,config,write,read:()=>projectOps(root,now)};
}

test('운영 순서, 꺼짐, 미확인, 명시적 0과 누락을 구별한다',t=>{
  const {read,write,file,config}=fixture(t);
  assert.deepEqual(read(),{rows:[]});
  write(config,'{');
  assert.equal(read().error,true);
  write(config,{projects:{beta:{enabled:'false'},shop:{phase:'운영 중',enabled:false}}});
  write(file,status);
  const [a,b]=read().rows;
  assert.equal(a.name,'shop');
  assert.equal(a.enabled,false);
  assert.equal(a.health,'정상');
  assert.deepEqual(a.kpis.map(k=>[k.value,k.tone]),[[0,'neutral'],[null,'neutral']]);
  assert.deepEqual([b.phase,b.enabled,b.health],['미지정',null,'확인 불가']);
  write(file,{...status,health:'주의',kpis:[{label:'a',value:3,tone:'warning'},{label:'b',value:'0'},{label:'c',value:2,tone:'bad'}]});
  assert.deepEqual(read().rows[0].kpis.map(k=>k.value),[3,null,null]);
});

test('만료·미래·잘못된 결과와 위험한 링크를 내보내지 않는다',t=>{
  const {read,write,file,config}=fixture(t);
  const urls=['https://example.org/admin','http://localhost:3000','http://127.0.0.1:8000/ops',
    'http://localhost.example.org','http://127.1','http://2130706433','https://user@example.org',
    'https://example.org/?q=x','https://example.org/#x','https://example.org/token/demo','https://example.org/%61',
    'https://localhost.example.org','javascript:void(0)','https://example.org/../admin','https://xn--demo.org','https://token.example.org'];
  write(config,{projects:{shop:{links:urls.slice(0,8).map(url=>({url,label:'보기'}))},
    beta:{links:urls.slice(8).map(url=>({url,label:'보기'}))}}});
  for (const observedAt of ['2026-12-14T00:00:00Z','2026-12-16T00:00:00Z','2026-02-30T00:00:00Z',null]) {
    write(file,{...status,observedAt});
    const [a,b]=read().rows;
    assert.equal(a.health,observedAt?.startsWith('2026-12-14')?'갱신 지연':'확인 불가');
    assert.equal(a.kpis,undefined);
    assert.deepEqual([...a.links,...b.links].filter(Boolean).map(x=>x.href),urls.slice(0,3).map(x=>new URL(x).href));
  }
  for(const value of ['{',' '.repeat(65537),{...status,reason:'<img>'},{...status,reason:'Bearer example'},{...status,health:'ok'}]) {
    write(file,value);
    assert.equal(read().rows[0].health,'확인 불가');
  }
});

test('미등록 프로젝트와 경로 이탈 및 심볼릭 링크를 거부한다',t=>{
  if (!canLink) return t.skip(noLink);
  const {root,read,write,file,config}=fixture(t);
  write(config,{projects:{'../other':{},unknown:{},shop:{}}});
  const outside=path.join(root,'other/STATUS.json');
  write(outside,status);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.symlinkSync(outside,file);
  assert.equal(read().error,true);
  assert.deepEqual(read().rows.map(x=>x.health),['확인 불가']);
  fs.unlinkSync(file);
  fs.rmdirSync(path.dirname(file));
  fs.symlinkSync(path.dirname(outside),path.dirname(file),'dir');
  assert.equal(read().rows[0].health,'확인 불가');
  fs.renameSync(config,config+'.other');
  fs.symlinkSync(config+'.other',config);
  assert.deepEqual(read(),{error:true,rows:[]});
});

function renderOps(row) {
  const html = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  const source = ['el','opsCard'].map(name =>
    html.match(new RegExp('function '+name+'\\([^]*?\\n}'))[0]).join('\n');
  const document = {createElement(tag) {
    return {tag, children:[], setAttribute(key,value){this[key]=value;},
      append(...kids){this.children.push(...kids);}, replaceChildren(...kids){this.children=kids;}};
  }};
  const card = require('node:vm').runInNewContext(source+'\nopsCard(row)',{
    row, document, Date:class extends Date { static now(){return now;} },
    opsTimers:[], setTimeout:()=>0
  });
  const hrefs = [];
  function visit(node) {
    if (node.tag === 'a') hrefs.push(node.href);
    return node.children ? node.children.map(visit).join('') : String(node);
  }
  return {text:visit(card),hrefs};
}

test('인증 정보가 있는 링크와 상태를 응답과 화면에서 제외한다',t=>{
  const {read,write,file,config}=fixture(t);
  const token='glpat-'+'a1'.repeat(10);
  const basic='Basic '+Buffer.from('demo:abc1').toString('base64');
  const url='https://example.org/admin';
  const links=[{label:'관리',url},{label:token,url},{label:'호스트',url:'https://'+token+'.example.org/admin'},
    {label:basic,url}, ...['https://example.org/billing','http://localhost.example.org','https://u:p@example.org']
      .map(url=>({label:'거부',url}))];
  write(config,{projects:{shop:{links}}});
  for (const reason of [basic,token,status.reason]) {
    write(file,{...status,reason,kpis:[token,basic,'주문'].map(label=>({label,value:7,tone:'good'}))});
    const data=read(), row=data.rows[0], view=renderOps(row);
    assert.equal(view.hrefs.length,1);
    assert.deepEqual(view.hrefs,[url]);
    assert.equal(row.links.filter(Boolean).length,1);
    assert.equal(row.links.length,4); // Three unrelated invalid addresses retain placeholders.
    for (const value of [JSON.stringify(data),view.text,...view.hrefs])
      for (const secret of [token,basic]) assert.ok(!value.includes(secret));
    if (reason===status.reason) {
      assert.deepEqual(row.kpis.map(k=>k.value),[null,null,7]);
      assert.ok(view.text.includes('주문 7'));
    } else assert.equal(row.health,'확인 불가');
  }
  write(file,status);
  for (const href of [url,'http://localhost:8080/admin','http://127.0.0.1/status']) {
    write(config,{projects:{shop:{links:[{label:'관리',url:href}]}}});
    assert.deepEqual(renderOps(read().rows[0]).hrefs,[href]);
  }
});

function setupOps(t) {
  const f=fixture(t);
  const ledger=path.join(f.root,'ledger/shop.md');
  const dir=path.dirname(f.file);
  f.write(ledger,'- 대상 폴더: '+dir+'\n');
  f.write(f.file,{updated_at:status.observedAt,health:'ok',best_score:0,reason:'private'});
  const view=()=>projectOps.view(f.root,now);
  const save=(changes={})=>projectOps.save(f.root,{name:'shop',revision:view().revision,
    phase:'운영 중',links:[{label:'보기',url:'http://127.0.0.1:8000'}],...changes});
  return {...f,view,save,ledger,dir};
}

test('등록과 수정은 다른 설정을 보존하고 오래된 요청을 거절한다',t=>{
  const {view,save,config,write}=setupOps(t);
  const revision=view().revision;
  assert.equal(save(),200);
  // AP-81: Windows의 파일 시스템은 POSIX 권한 비트를 저장하지 않는다.
  if (process.platform !== 'win32') assert.equal(fs.statSync(config).mode & 0o777,0o600);
  const saved=JSON.parse(fs.readFileSync(config));
  saved.other={count:0};
  saved.projects.beta={phase:'종료'};
  saved.projects.shop.enabled=false;
  write(config,saved);
  assert.equal(save({phase:'일시정지',links:[]}),200);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)),{other:saved.other,projects:{
    beta:saved.projects.beta,shop:{phase:'일시정지',enabled:false,links:[]}}});
  const before=fs.readFileSync(config);
  assert.equal(save({revision}),409);
  for(const bad of [{enabled:true},{name:'../shop'},{name:'missing'},{phase:'bad'},{root:'/'},
    {links:[{label:'보기',url:'http://localhost.example.org'}]},{links:[{label:'token',url:'http://localhost'}]}])
    assert.notEqual(save(bad),200);
  assert.deepEqual(fs.readFileSync(config),before);
  write(config,'{');
  assert.notEqual(save({revision}),200);
  assert.equal(fs.readFileSync(config,'utf8'),'{');
});

test('공개 점수와 시각만 표시하고 대상 폴더 이탈을 거절한다',t=>{
  if (!canLink) return t.skip(noLink);
  const {save,view,write,ledger,file,dir,root}=setupOps(t);
  assert.equal(save(),200);
  for(const [health,label] of [['ok','정상'],['warning','주의'],['error','오류']]){
    write(file,{updated_at:status.observedAt,health,best_score:0,reason:'private'});
    const row=view().rows[0];
    assert.equal(row.health,label);
    assert.equal(row.kpis[0].value,0);
    assert.ok(!JSON.stringify(row).includes('private'));
  }
  write(file,{updated_at:'2026-12-14T00:00:00Z',health:'ok',best_score:100});
  assert.equal(view().rows[0].health,'갱신 지연');
  assert.equal(view().rows[0].kpis,undefined);
  write(file,status);
  for(const target of [root,dir+'/../shop',dir+'\n- 대상 폴더: '+dir,'/tmp/shop']){
    write(ledger,'- 대상 폴더: '+target);
    assert.equal(view().rows[0].health,'확인 불가');
    assert.notEqual(save(),200);
  }
  fs.renameSync(ledger,ledger+'.orig');
  fs.symlinkSync(ledger+'.orig',ledger);
  assert.equal(view().rows[0].health,'확인 불가');
});

test('쓰기 충돌과 링크된 파일, 모호한 JSON을 원본 변경 없이 거부한다',t=>{
  if (!canLink) return t.skip(noLink);
  const {save,view,config,write,file,root}=setupOps(t);
  assert.equal(save(),200);
  const before=fs.readFileSync(config);
  write(config+'.tmp','busy');
  assert.equal(save(),409);
  assert.equal(fs.readFileSync(config+'.tmp','utf8'),'busy');
  fs.unlinkSync(config+'.tmp');
  assert.deepEqual(fs.readFileSync(config),before);
  fs.renameSync(config,config+'.old');
  fs.symlinkSync(config+'.old',config);
  assert.equal(view().error,true);
  assert.notEqual(save({revision:'x'}),200);
  assert.deepEqual(fs.readFileSync(config+'.old'),before);
  fs.unlinkSync(config);
  for(const raw of ['{"projects":{},"projects":{}}','{"projects":{},"n":9007199254740993}']){
    write(config,raw);
    assert.equal(save(),409);
    assert.equal(fs.readFileSync(config,'utf8'),raw);
  }
  write(config,before.toString());
  fs.linkSync(file,path.join(root,'copy'));
  assert.equal(view().rows[0].health,'확인 불가');
});

test('형식이 틀린 시각과 상태, 점수 누락을 구별한다',t=>{
  const {save,view,write,file}=setupOps(t);
  assert.equal(save(),200);
  for(const data of [{health:'ok',best_score:0,...status},{updated_at:status.observedAt,health:'other'},
    {updated_at:'2026-12-16T00:00:00Z',health:'ok'}]){
    write(file,data);
    assert.equal(view().rows[0].health,'확인 불가');
  }
  for(const best_score of [null,undefined,'0',2.9798]){
    write(file,{updated_at:status.observedAt,health:'ok',best_score});
    assert.equal(view().rows[0].kpis[0].value,typeof best_score==='number'?best_score:null);
  }
});
