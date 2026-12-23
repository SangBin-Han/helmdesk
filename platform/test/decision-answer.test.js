'use strict';
// AP-68: 결정 답 경로 하나로 맞추기. 임시 폴더의 결정 파일로만 확인한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const A = require('../decision-answer');

const CLI = path.join(__dirname, '..', 'answer-decision.js');
const decision = (id, status, extra = '') => `---\nid: ${id}\nproject: sample\ntask: XX-01\nkind: plan\nstatus: ${status}\nasked_by: pm\nasked_at: 2026-12-17 10:00\nanswered_by: \nanswered_at: \n---\n\n## 질문\n승인할까요?\n\n## 선택지\n1. 한다\n2. 하지 않는다\n\n## 추천\n1번.\n\n## 대화\n${extra}\n## 답\n`;

function root(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap68-'));
  fs.mkdirSync(path.join(dir, 'decisions'));
  for (const [id, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'decisions', `${id}.md`), text);
  return dir;
}
const read = (dir, id) => fs.readFileSync(path.join(dir, 'decisions', `${id}.md`), 'utf8');
const cli = (dir, args) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, AI_TEAM_ROOT: dir }, encoding: 'utf8' });
const heads = text => (text.match(/^## 답\s*$/gm) || []).length;

test('채팅 답은 `## 답` 하나에 표시 줄과 함께 기록된다', () => {
  const dir = root({ D900: decision('D900', 'open') });
  const r = cli(dir, ['D900', '--choice', '1', '--quote', 'D900 추천대로 해', '--by', 'orchestrator']);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, 'D900');
  const d = A.parseDecision(text);
  assert.equal(heads(text), 1);
  assert.equal(d.status, 'answered');
  assert.equal(d.answered_by, 'human');
  assert.equal(d.answered_via, 'chat');
  assert.match(d.answered_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(text, /answered_at: .+\nanswered_via: chat\n---/);
  assert.match(d.sections['답'], /^선택지 1\. 한다\n\n\(채팅 답\. 오케스트레이터가 \d{4}-\d{2}-\d{2} \d{2}:\d{2}에 옮겨 적음\. 사용자 원문: "D900 추천대로 해"\)$/);
  assert.equal(d.sections['질문'], '승인할까요?');
});

test('PM이 기록하면 표시 줄이 PM을 적고, 원문은 절을 만들지 못한다', () => {
  const dir = root({ D901: decision('D901', 'open', '- 사용자 (2026-12-17 10:05): 왜요?\n') });
  const r = cli(dir, ['D901', '--choice', '2', '--memo', '## 대화\n메모', '--quote', '그만\n## 답\n---', '--by', 'pm']);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, 'D901');
  assert.equal(heads(text), 1);
  assert.equal((text.match(/^---$/gm) || []).length, 2);
  const d = A.parseDecision(text);
  assert.match(d.sections['답'], /PM이 .*에 옮겨 적음\. 사용자 원문: "그만 답"\)$/);
  assert.match(d.sections['대화'], /왜요\?/);
});

test('채팅 답 뒤 페이지 답을 거부하고 먼저 기록된 답을 보여 준다', () => {
  const dir = root({ D902: decision('D902', 'open') });
  assert.equal(cli(dir, ['D902', '--choice', '1', '--quote', '1번', '--by', 'orchestrator']).status, 0);
  const before = read(dir, 'D902');
  const at = A.parseDecision(before).answered_at;
  const r = A.write(path.join(dir, 'decisions', 'D902.md'), { choice: 2, via: 'page' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 409);
  assert.match(r.error, /채팅에서 답했습니다/);
  assert.ok(r.error.includes(at), r.error);
  assert.match(r.error, /선택지 1/);
  assert.equal(read(dir, 'D902'), before);
  // 서버의 첫 상태 검사(409)도 같은 문구를 쓴다.
  assert.equal(A.refusal(A.parseDecision(before)), r.error);
});

test('페이지 답 뒤 채팅 답을 거부하고 파일을 바꾸지 않는다', () => {
  const dir = root({ D903: decision('D903', 'open') });
  const w = A.write(path.join(dir, 'decisions', 'D903.md'), { choice: 1, via: 'page', now: '2026-12-17 16:15' });
  assert.equal(w.ok, true);
  const before = read(dir, 'D903');
  assert.equal(A.parseDecision(before).answered_via, 'page');
  assert.equal(A.parseDecision(before).sections['답'], '선택지 1. 한다');
  const r = cli(dir, ['D903', '--choice', '2', '--quote', '2번', '--by', 'orchestrator']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /페이지에서 답했습니다\(2026-12-17 16:15, 선택지 1\)/);
  assert.match(r.stderr, /via page/);
  assert.equal(read(dir, 'D903'), before);
});

test('answered_via가 없는 예전 답은 경로 없이 거부한다(AP-70)', () => {
  const d = A.parseDecision(decision('D904', 'applied').replace('answered_at: ', 'answered_at: 2026-12-01 09:00') + '선택지 2. 하지 않는다\n');
  assert.equal(A.refusal(d), '이미 답했습니다(2026-12-01 09:00, 선택지 2). 바꾸려면 PM에게 말해 주세요.');
  assert.equal(A.recorded(d).via, null);
  // 명령 출력도 경로를 지어내지 않는다.
  const dir = root({ D904: decision('D904', 'applied').replace('answered_at: ', 'answered_at: 2026-12-01 09:00') + '선택지 2. 하지 않는다\n' });
  const r = cli(dir, ['D904', '--choice', '1', '--quote', '1번', '--by', 'orchestrator']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /이미 답했습니다\(2026-12-01 09:00, 선택지 2\)/);
  assert.match(r.stderr, /Recorded answer: via -, at 2026-12-01 09:00/);
});

test('열린 결정의 앞 `## 답`에 남은 글은 기록된 답으로 읽지 않는다(AP-70)', () => {
  const text = decision('D920', 'open').replace('## 대화\n', '## 답\n지난번에 잘못 남긴 글\n\n## 대화\n');
  const dir = root({ D920: text });
  const file = path.join(dir, 'decisions', 'D920.md');
  assert.equal(A.write(file, { choice: 2, via: 'page', now: '2026-12-17 18:00' }).ok, true);
  const r = A.write(file, { choice: 1, via: 'page' });
  assert.equal(r.code, 409);
  assert.equal(r.error, '이미 페이지에서 답했습니다(2026-12-17 18:00, 선택지 2). 바꾸려면 PM에게 말해 주세요.');
  assert.equal(r.recorded.first, '선택지 2. 하지 않는다');
});

test('question 상태에서는 채팅 답도 거부하고 파일을 바꾸지 않는다(AP-69 잠금)', () => {
  const dir = root({ D906: decision('D906', 'question', '- 사용자 (2026-12-17 10:05): 왜요?\n') });
  const before = read(dir, 'D906');
  const r = cli(dir, ['D906', '--choice', '1', '--quote', '1번', '--by', 'orchestrator']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PM이 질문에 답하는 중이라 답을 잠갔습니다\. PM 답이 오면 다시 보내 주세요\./);
  assert.doesNotMatch(r.stderr, /Recorded answer/);
  assert.equal(read(dir, 'D906'), before);
  const w = A.write(path.join(dir, 'decisions', 'D906.md'), { choice: 1, via: 'page' });
  assert.equal(w.ok, false);
  assert.equal(w.code, 409);
  assert.equal(w.recorded, undefined);
  // 서버 answer()의 question 잠금(409)도 같은 문구를 쓴다.
  assert.equal(A.refusal(A.parseDecision(before)), w.error);
  assert.equal(read(dir, 'D906'), before);
});

test('draft 결정에는 쓰지 않는다', () => {
  const dir = root({ D905: decision('D905', 'draft') });
  const before = read(dir, 'D905');
  const r = cli(dir, ['D905', '--choice', '1', '--quote', '1번', '--by', 'pm']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /draft/);
  assert.equal(read(dir, 'D905'), before);
});

test('명령 사용법 오류는 종료 코드 2로 끝나고 파일을 바꾸지 않는다', () => {
  const dir = root({ D906: decision('D906', 'open') });
  const before = read(dir, 'D906');
  for (const args of [
    ['D906', '--choice', '1', '--by', 'orchestrator'],
    ['D906', '--choice', '1', '--quote', 'x', '--by', 'human'],
    ['D906', '--quote', 'x', '--by', 'pm'],
    ['--choice', '1', '--quote', 'x', '--by', 'pm'],
  ]) assert.equal(cli(dir, args).status, 2, args.join(' '));
  assert.equal(cli(dir, ['D906', '--choice', '9', '--quote', 'x', '--by', 'pm']).status, 1);
  assert.equal(cli(dir, ['D999', '--choice', '1', '--quote', 'x', '--by', 'pm']).status, 1);
  assert.equal(read(dir, 'D906'), before);
});

test('`## 답`이 두 개인 파일(D261 형식)에서 답을 읽는다', () => {
  // 오케스트레이터가 `## 대화` 앞에 `## 답`을 새로 넣어 템플릿의 빈 `## 답`이 뒤에 남은 형식이다.
  const text = '---\nid: D261\nstatus: applied\nanswered_by: human\nanswered_at: 2026-12-17 15:00\n---\n\n## 질문\n할까요?\n\n## 답\n선택지 1. 한다. (사용자 오케스트레이터 채팅)\n\n## 대화\n\n## 답\n';
  assert.equal(A.parseDecision(text).sections['답'], '선택지 1. 한다. (사용자 오케스트레이터 채팅)');
  const crlf = A.parseDecision(text.replace(/\n/g, '\r\n'));
  assert.equal(crlf.sections['답'], '선택지 1. 한다. (사용자 오케스트레이터 채팅)');
});

test('답은 마지막 `## 답` 절에만 쓰고 CRLF와 뒤따르는 절을 지킨다', () => {
  const text = decision('D907', 'open').replace(/\n/g, '\r\n') + '\r\n## 메모\r\n남긴다\r\n';
  const dir = root({ D907: text });
  const r = A.write(path.join(dir, 'decisions', 'D907.md'), { memo: '이렇게 해 주세요', via: 'page', now: '2026-12-17 16:30' });
  assert.equal(r.ok, true);
  assert.equal(r.choice, null);
  const out = read(dir, 'D907');
  assert.ok(!/[^\r]\n/.test(out), 'every line ends with CRLF');
  assert.equal(heads(out), 1);
  const d = A.parseDecision(out);
  assert.equal(d.sections['답'], '이렇게 해 주세요');
  assert.equal(d.sections['메모'], '남긴다');
  assert.equal(d.answered_via, 'page');
});

test('쓰기 직전에 다른 경로가 답을 쓰면 덮어쓰지 않는다', () => {
  const dir = root({ D908: decision('D908', 'open') });
  const file = path.join(dir, 'decisions', 'D908.md');
  const other = decision('D908', 'answered').replace('answered_at: ', 'answered_at: 2026-12-17 16:40\nanswered_via: chat') + '선택지 2. 하지 않는다\n';
  const real = fs.readFileSync;
  let calls = 0;
  fs.readFileSync = function (p, ...rest) {
    if (p === file && ++calls === 2) fs.writeFileSync(file, other);
    return real.call(fs, p, ...rest);
  };
  try {
    const r = A.write(file, { choice: 1, via: 'page' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 409);
    assert.match(r.error, /채팅에서 답했습니다\(2026-12-17 16:40, 선택지 2\)/);
  } finally { fs.readFileSync = real; }
  assert.equal(read(dir, 'D908'), other);
});

test('오케스트레이터 알림에는 결정 번호와 선택지 번호만 있다', () => {
  const text = A.pageNotice([{ id: 'D233', choice: 1, memo: '비밀 메모' }, { id: 'D234', choice: null, memo: '다른 메모' }]);
  assert.equal(text, 'Decisions answered on the page: D233 (choice 1), D234 (memo). Say it in chat in one line; do not relay or act.');
  assert.ok(!text.includes('메모'));
});

test('60초 안의 페이지 답 3건은 알림 1건이 된다', async () => {
  const sent = [], timers = [];
  const b = A.createBatcher({
    send: t => sent.push(t),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
  });
  b.add({ id: 'D233', choice: 1 });
  b.add({ id: 'D234', choice: 2 });
  b.add({ id: 'D235', choice: 1 });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 60000);
  assert.equal(sent.length, 0);
  timers[0].fn();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(sent, ['Decisions answered on the page: D233 (choice 1), D234 (choice 2), D235 (choice 1). Say it in chat in one line; do not relay or act.']);
  // 다음 답은 새 묶음이다.
  b.add({ id: 'D236', choice: 3 });
  assert.equal(timers.length, 2);
  assert.deepEqual(b.pending(), [{ id: 'D236', choice: 3 }]);
});

test('보내지 못한 페이지 답 알림은 결정 번호와 이유를 남긴다(AP-70)', async () => {
  const drops = [], timers = [];
  const opts = { setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {}, onDrop: (reason, entries) => drops.push([reason, entries.map(e => e.id)]) };
  const off = A.createBatcher({ ...opts, send: () => ({ sent: false, reason: 'CoS 상태 dead' }) });
  off.add({ id: 'D240', choice: 1, memo: '비밀 메모' });
  off.add({ id: 'D241', choice: null });
  timers[0]();
  const thrown = A.createBatcher({ ...opts, send: async () => { throw new Error('orca 없음'); } });
  thrown.add({ id: 'D242', choice: 2 });
  timers[1]();
  const ok = A.createBatcher({ ...opts, send: () => ({ sent: true }) });
  ok.add({ id: 'D243', choice: 1 });
  timers[2]();
  const quiet = A.createBatcher({ ...opts, send: () => undefined }); // 알림을 끈 서버(NOTIFY=off)
  quiet.add({ id: 'D244', choice: 1 });
  timers[3]();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(drops, [['CoS 상태 dead', ['D240', 'D241']], ['orca 없음', ['D242']]]);
  assert.ok(!JSON.stringify(drops).includes('메모'));
});

const qfile = (dir, id) => path.join(dir, 'decisions', `${id}.md`);

test('질문은 `## 대화` 끝에 한 줄로 더하고 frontmatter의 status만 바꾼다', () => {
  const dir = root({ D930: decision('D930', 'open', '- PM (2026-12-17 10:01): 먼저 쓴 줄\n').replace(/\n/g, '\r\n') });
  const r = A.writeQuestion(qfile(dir, 'D930'), { memo: '## 왜\n2번은요?', now: '2026-12-17 18:10' });
  assert.deepEqual(r, { ok: true, project: 'sample' });
  const out = read(dir, 'D930');
  assert.ok(!/[^\r]\n/.test(out), 'every line ends with CRLF');
  const d = A.parseDecision(out);
  assert.equal(d.status, 'question');
  assert.equal(d.sections['대화'], '- PM (2026-12-17 10:01): 먼저 쓴 줄\r\n- 사용자 (2026-12-17 18:10): 왜 2번은요?'.replace(/\r/g, ''));
  assert.equal(heads(out), 1);
  assert.equal(d.sections['답'], '');
  // 두 번째 질문도 받는다.
  assert.equal(A.writeQuestion(qfile(dir, 'D930'), { memo: '하나 더', now: '2026-12-17 18:11' }).ok, true);
  assert.match(A.parseDecision(read(dir, 'D930')).sections['대화'], /왜 2번은요\?\n- 사용자 \(2026-12-17 18:11\): 하나 더$/);
});

test('`## 대화`가 `## 답` 뒤에 있으면 그 절에 더하고 새 `## 대화`를 만들지 않는다(AP-70)', () => {
  const text = decision('D931', 'open').replace('## 대화\n\n', '') + '\n## 대화\n- PM (2026-12-17 10:01): 앞 줄\n';
  const dir = root({ D931: text });
  assert.equal(A.writeQuestion(qfile(dir, 'D931'), { memo: '질문', now: '2026-12-17 18:12' }).ok, true);
  const out = read(dir, 'D931');
  assert.equal((out.match(/^## 대화$/gm) || []).length, 1);
  assert.match(out, /## 답\n\n## 대화\n- PM \(2026-12-17 10:01\): 앞 줄\n- 사용자 \(2026-12-17 18:12\): 질문\n$/);
});

test('`## 대화`가 없으면 `## 답` 앞에 만든다', () => {
  const dir = root({ D932: decision('D932', 'open').replace('## 대화\n\n', '') });
  assert.equal(A.writeQuestion(qfile(dir, 'D932'), { memo: '질문', now: '2026-12-17 18:13' }).ok, true);
  assert.match(read(dir, 'D932'), /## 대화\n- 사용자 \(2026-12-17 18:13\): 질문\n\n## 답\n$/);
});

test('질문 쓰기 직전에 PM이 파일을 고치면 덮어쓰지 않는다(AP-70)', () => {
  const dir = root({ D933: decision('D933', 'question', '- 사용자 (2026-12-17 10:05): 왜요?\n') });
  const file = qfile(dir, 'D933');
  const pmEdit = decision('D933', 'open', '- 사용자 (2026-12-17 10:05): 왜요?\n- PM (2026-12-17 10:06): 이래서요.\n');
  const real = fs.readFileSync;
  let calls = 0;
  fs.readFileSync = function (p, ...rest) {
    if (p === file && ++calls === 2) fs.writeFileSync(file, pmEdit);
    return real.call(fs, p, ...rest);
  };
  try {
    const r = A.writeQuestion(file, { memo: '또 질문', now: '2026-12-17 10:07' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 409);
    assert.match(r.error, /방금 바뀌었습니다/);
  } finally { fs.readFileSync = real; }
  assert.equal(read(dir, 'D933'), pmEdit);
});

test('질문 쓰기는 답한 결정, 빈 질문, `## 답`이 없는 파일을 거부한다', () => {
  const answered = decision('D934', 'answered').replace('answered_at: ', 'answered_at: 2026-12-17 09:00\nanswered_via: page') + '선택지 1. 한다\n';
  const dir = root({ D934: answered, D935: decision('D935', 'open'), D936: decision('D936', 'open').replace('## 답\n', '') });
  assert.equal(A.writeQuestion(qfile(dir, 'D934'), { memo: '질문' }).code, 409);
  assert.equal(read(dir, 'D934'), answered);
  assert.equal(A.writeQuestion(qfile(dir, 'D935'), { memo: ' ## \n' }).code, 400);
  assert.equal(A.writeQuestion(qfile(dir, 'D936'), { memo: '질문' }).code, 422);
});

test('question이 마지막 사용자 질문 뒤 30분을 넘으면 stale question이다(AP-70)', () => {
  const at = t => new Date(t.replace(' ', 'T')).getTime();
  const q = A.parseDecision(decision('D937', 'question', '- 사용자 (2026-12-17 10:00): 첫 질문\n- PM (2026-12-17 10:05): 답\n- 사용자 (2026-12-17 11:00): 다음 질문\n'));
  assert.equal(A.STALE_QUESTION_MS, 30 * 60000);
  assert.equal(A.staleQuestion(q, at('2026-12-17 11:30')), false);
  assert.equal(A.staleQuestion(q, at('2026-12-17 11:31')), true);
  const open = A.parseDecision(decision('D938', 'open', '- 사용자 (2026-12-17 10:00): 질문\n'));
  assert.equal(A.staleQuestion(open, at('2026-12-18 10:00')), false);
  const noLine = A.parseDecision(decision('D939', 'question'));
  assert.equal(A.staleQuestion(noLine, at('2026-12-18 10:00')), false);
});
