'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isolated } = require('./terminal-display.test');
const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
const part = (a,b) => html.slice(html.indexOf(a), html.indexOf(b,html.indexOf(a)));
const cards = Function('browserStore', part('const cardKey =','function cardActions(')+';return cardViewsFor')({getItem:()=>null});
const home = Function('tabOn', part('const decWriting =','function splitQuestion')+
  part('const prNeedsUser =','const prN =')+part('const cardKey =','let cardViews')+
  part('// ---- 기한에 맞춰 할 일 보이기 (AP-71)','// 내 할 일 탭의 보기 (AP-71).')+
  part('function homeItems','const homeBox')+'return homeItems')(()=>false);

test('홈은 등록 해제 후 남은 완료 파일을 제외하고 실제 누락은 경고한다', async t => {
  const h = await isolated(t);
  const registry = name => '| '+name+' | ledger/'+name+'.md | Demo | 없음 | 없음 | 없음 |\n';
  const done = id => '## '+id+' 결과\n- 상태: 끝남\n- 워커: 없음\n';
  const read = async () => (await fetch(h.url+'/api/state')).json();
  const list = s => home(s,cards(s,new Map()));
  function check(s, total, ids) {
    assert.equal(s.completed,total);
    const {rows,complete} = list(s);
    assert.deepEqual([...rows.values()].filter(x=>x.type==='새 결과').map(x=>x.v.id).sort(),ids);
    assert.equal(complete,true);
  }
  h.write('projects.md',registry('demo'));
  h.write('ledger/demo.md',done('DE-1'));
  check(await read(),1,['DE-1']);
  h.write('projects.md',registry('demo')+registry('other'));
  h.write('ledger/other.md',done('OT-1'));
  check(await read(),2,['DE-1','OT-1']);
  h.write('projects.md',registry('demo'));
  const s = await read();
  check(s,2,['DE-1']);
  assert.equal(list({...s,cardFacts:[]}).complete,false);
  fs.renameSync(h.dir+'/projects.md',h.dir+'/removed');
  const failed = await read();
  assert.ok(failed.dependencies.failures.some(f=>f.source==='registry'));
  assert.equal(list(failed).complete,false);
});
