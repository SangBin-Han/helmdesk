'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const T = require('../task-state');
const { jsonlMissing } = require('../sync-merge');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc11-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}
const date = '2025-12-31', next = '2026-01-01';
const stamp = new Date('2025-12-31T14:59:59Z');
const task = (status, project = 'x') => ({ project, id: 'X-1', title: '시험', ...T.parse(status) });
const state = status => ({ projects: [{ name: 'x', tasks: [task(status)] }], decisions: [] });
const line = (from, to) => ({ kind: 'task', project: 'x', id: 'X-1', t: '16:47', from, to });
const done = line('진행 중', '끝남'), reopen = line('끝남', '진행 중');
const write = (file, rows) => fs.writeFileSync(file, rows.map(e => JSON.stringify(e)).join('\n') + '\n');

test('날짜가 붙은 완료 6건과 일반 완료 1건, 담당자와 결과를 구별한다', () => {
  const ids = ['BC-1','BT-1','CD-1','NM-1','NM-2','OR-1','SH-1'];
  assert.equal(ids.filter((_, i) => T.parse(i ? '끝남 (2026-12-12)' : '끝남').status === '끝남').length, 7);
  for (const invalid of ['끝남 (2026-02-29)', '끝남 예정', '아직 안 끝남']) assert.notEqual(T.parse(invalid).status, '끝남');
  const decisions = ['answered','open','question','applied','draft','dropped'].map((status, i) => ({ task:'X-1', project:'x', id:'D00' + i, status }));
  const waiting = task('결정 대기');
  assert.deepEqual(T.owners(waiting, 'x', decisions), { owners: ['D001 사용자 답변 대기','D000 팀 처리 대기','D002 PM 답변 대기'], pendingCount:3 });
  assert.deepEqual(T.owners(waiting, 'y', decisions).owners, ['담당자 미확인']);
  assert.match(T.owners(task('외부 대기'), 'x', []).owners[0], /외부 대기/);
});

test('동일 분 재완료와 양방향 동기화 8가지 초기 상태, 한국시간 연말 경계', t => {
  const dir = temporary(t);
  for (const st of ['진행 중','끝남','진행 중','끝남']) T.record(dir,state(st),false,stamp);
  const text = fs.readFileSync(path.join(dir, date + '.jsonl'), 'utf8');
  const rows = text.trim().split('\n').map(JSON.parse);
  assert.equal(new Set(rows.map(e => e.eventId)).size, 3);
  assert.ok(rows.every(e => e.t === '23:59'));
  for (let mask = 0; mask < 8; mask++) {
    const peer = temporary(t);
    const initial = rows.filter((_,i) => mask & (1 << i)).reverse().map(e => JSON.stringify(e));
    const merged = initial.concat(jsonlMissing(initial.join('\n'),text)).join('\n');
    assert.equal(jsonlMissing(merged,text).length,0);
    assert.equal(jsonlMissing(text,merged).length,0);
    fs.writeFileSync(path.join(peer, date + '.jsonl'),merged);
    const log = T.history(peer,next);
    assert.deepEqual(log.changes.map(x=>x.to), ['끝남','진행 중','끝남']);
    assert.equal(log.forDay(date).length,1);
    assert.equal(log.resolve('x',task('끝남')).doneDay,date);
  }
  const midnight = new Date(stamp.getTime() + 1000);
  T.record(dir,state('진행 중'),false,midnight);
  T.record(dir,state('끝남'),false,midnight);
  const log = T.history(dir,next);
  assert.deepEqual([log.forDay(date).length,log.forDay(next).length],[1,1]);
  assert.equal(log.changes.at(-1).t, '00:00');
  assert.equal(log.resolve('x',task('끝남')).doneDay,next);
});

test('과거 줄과 보관 복원은 구분하며 누락된 전환을 만들지 않는다', t => {
  const dir = temporary(t), file = path.join(dir,date + '.jsonl');
  write(file,[done,reopen,done]);
  write(path.join(dir,next + '.jsonl'),[line(null,'끝남'),{...done,project:'y'}]);
  let log = T.history(dir,next);
  assert.deepEqual(log.changes.map(e=>e.to),['끝남','진행 중','끝남','끝남']);
  assert.deepEqual(log.forDay(next).map(e=>e.project),['y']);
  write(file,[done,reopen]);
  log = T.history(dir,date);
  assert.equal(log.changes.length,2);
  assert.equal(log.resolve('x',task('끝남')).doneDay,null);
  write(file,[done]);
  log = T.history(dir,next);
  log.reconcile('x',task('끝남 (2025-12-30)'));
  assert.equal(log.excluded.length,1);
  assert.equal(log.forDay(date).length,0);
});

test('완료일 미확인과 읽기 실패 시 보관하지 않고 복구 후 최신 완료일만 쓴다', t => {
  const dir = temporary(t), ledger = path.join(dir,'ledger'), reports = path.join(dir,'reports');
  fs.mkdirSync(ledger); fs.mkdirSync(reports);
  const file = path.join(ledger,'x.md');
  const body = '## X-1 시험\n- 상태: 끝남\n- 다음 행동: 2025-11-01 회의\n## X-2 시험\n- 상태: 끝남\n';
  fs.writeFileSync(file,body);
  function tidy(apply) {
    return execFileSync(process.execPath,[require.resolve('../tidy'),'ledger','--as-of','2026-01-10',...(apply ? ['--apply'] : [])],
      { env: { AI_TEAM_ROOT:dir }, encoding:'utf8' });
  }
  function held() {
    for (const apply of [false,true]) {
      assert.match(tidy(apply), /완료일|이력 읽기 실패/);
      assert.equal(fs.readFileSync(file,'utf8'),body);
      assert.equal(fs.existsSync(path.join(ledger,'archive')),false);
    }
  }
  held();
  write(path.join(reports,date + '.jsonl'),[done,reopen]);
  const recent = path.join(reports,next + '.jsonl');
  fs.mkdirSync(recent);
  let log = T.history(reports,next);
  assert.match(log.resolve('x',task('끝남')).dateIssue,/읽기 실패/);
  assert.deepEqual([log.forDay(date).length,log.forDay(next).length],[1,0]);
  held();
  fs.rmdirSync(recent);
  write(recent,[done]);
  log = T.history(reports,next);
  assert.equal(log.forDay(next).length,1);
  assert.match(tidy(false),/x-2026-01.md/);
  assert.equal(fs.readFileSync(file,'utf8'),body);
  tidy(true);
  assert.match(fs.readFileSync(path.join(ledger,'archive','x-2026-01.md'),'utf8'),/X-1/);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/X-1/);
  assert.match(fs.readFileSync(file,'utf8'),/X-2/);
});

test('최초 기준 상태에만 적힌 날짜는 재개 후에도 보존하고 이전 스냅샷의 표기 변경은 무시한다', t => {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir,'.snapshot.json'),JSON.stringify({tasks:{'X-1':{project:'x',status:'끝남 (2025-12-30)'}},decisions:{}}));
  T.record(dir, state('끝남 (2025-12-30)'),false,stamp);
  assert.equal(fs.readdirSync(dir).length,1);
  T.record(dir, state('진행 중'),false,stamp);
  T.record(dir, state('끝남'),false,stamp);
  const log = T.history(dir,date);
  assert.deepEqual([log.forDay('2025-12-30').length,log.forDay(date).length],[1,1]);
  assert.equal(log.changes.length,2);
  const duplicate = state('진행 중');
  T.record(dir,duplicate,true,stamp);
  T.record(dir,duplicate,false,stamp);
  assert.equal(T.history(dir,date).changes.length,2);
});

test('재개한 작업의 보관본이 남아 있어도 실행 폴더를 압축 대상으로 고르지 않는다',t=>{
  const dir=temporary(t);
  for(const name of ['ledger/archive','runs/X-1/scratch']) fs.mkdirSync(path.join(dir,name),{recursive:true});
  fs.writeFileSync(path.join(dir,'ledger/archive/x-2025-11.md'),'## X-1 보관\n- 상태: 끝남\n');
  fs.writeFileSync(path.join(dir,'ledger/x.md'),'## X-1 재개\n- 상태: 진행 중\n');
  const output=execFileSync(process.execPath,[require.resolve('../tidy'),'runs'],{env:{AI_TEAM_ROOT:dir},encoding:'utf8'});
  assert.doesNotMatch(output,/scratch.zip/);
});

test('재개가 빠진 동기화 사본은 검증된 첫날만 집계하고 누락된 줄을 받으면 복구한다', t => {
  const dir = temporary(t);
  for (const st of ['진행 중','끝남']) T.record(dir,state(st),false,stamp);
  for (const st of ['진행 중','끝남']) T.record(dir,state(st),false,new Date(stamp.getTime()+60000));
  const file = path.join(dir,next+'.jsonl'), text=fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,text.trim().split('\n')[1]+'\n');
  const partial = T.history(dir,next);
  assert.deepEqual([partial.forDay(date).length,partial.forDay(next).length],[1,0]);
  assert.equal(partial.resolve('x',task('끝남')).doneDay,null);
  const sync = () => jsonlMissing(fs.readFileSync(file,'utf8'),text);
  fs.appendFileSync(file,sync().join('\n')+'\n');
  assert.equal(sync().length,0);
  const full = T.history(dir,next);
  assert.deepEqual([full.forDay(date).length,full.forDay(next).length],[1,1]);
  assert.equal(full.resolve('x',task('끝남')).doneDay,next);
});

test('다른 사본의 재개를 받아들인 뒤 재완료하면 새 전환이 원격 재개를 잇는다', t => {
  const dir = temporary(t);
  const peer = temporary(t);
  for (const st of ['진행 중','끝남']) T.record(dir,state(st),false,stamp);
  for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir,f),path.join(peer,f));
  const when = new Date(stamp.getTime()+60000);
  T.record(peer,state('진행 중'),false,when);
  const file = next+'.jsonl';
  fs.copyFileSync(path.join(peer,file),path.join(dir,file));
  T.record(dir,state('진행 중'),true,when);
  T.record(dir,state('끝남'),false,when);
  const log = T.history(dir,next);
  assert.deepEqual(log.changes.map(e=>e.to),['끝남','진행 중','끝남']);
  assert.equal(log.resolve('x',task('끝남')).doneDay,next);
});

test('전환 기록 없이 날짜를 적은 완료도 이관 뒤 보낸 프로젝트 실적으로 남는다', t => {
  const dir = temporary(t);
  const old = state('끝남 (2025-12-30)');
  T.record(dir,old,false,stamp);
  const source = old.projects[0].tasks[0];
  source.transfer='y';
  const destination = task('끝남','y');
  old.projects.push({name:'y',tasks:[destination]});
  T.record(dir,old,false,stamp);
  const log=T.history(dir,date);
  log.reconcile('x',source);
  log.reconcile('y',destination);
  assert.deepEqual(log.forDay('2025-12-30').map(e=>e.project),['x']);
  assert.equal(log.forDay(date).length,0);
  assert.equal(destination.doneDay,'2025-12-30');
});
