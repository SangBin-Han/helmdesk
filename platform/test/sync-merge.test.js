// AP-43: sync-merge.js(파일 판정, 장부·projects.md 항목 합치기, 기기별 칸, jsonl, 결정 번호), decision-id.js, AI 합치기 실행 인자를 시험한다.
// 실행: node platform/test/sync-merge.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const M = require('../sync-merge');

// 파일 판정 (기준본 b, 이 기기 l, 공유 사본 r)
const D = M.decide;
assert.strictEqual(D('a', 'a', 'a'), 'same');
assert.strictEqual(D(undefined, undefined, undefined), 'gone');
assert.strictEqual(D('a', 'b', 'a'), 'push');
assert.strictEqual(D('a', 'a', 'b'), 'pull');
assert.strictEqual(D(undefined, 'x', undefined), 'push', '이 기기에만 새로 생김');
assert.strictEqual(D(undefined, undefined, 'x'), 'pull', '다른 기기에만 새로 생김');
assert.strictEqual(D('a', 'a', undefined), 'del-local', '다른 기기에서 지움, 이 기기는 그대로');
assert.strictEqual(D('a', undefined, 'a'), 'del-store');
assert.strictEqual(D('a', undefined, 'b'), 'keep-store', '지움 대 고침: 고친 쪽');
assert.strictEqual(D('a', 'b', undefined), 'keep-local');
assert.strictEqual(D('a', 'b', 'c'), 'both');
assert.strictEqual(D(undefined, 'b', 'c'), 'both');

// 장부: 서로 다른 항목만 바뀜 → 자동 합침
const led = items => '# 장부\n\n' + items.map(([id, st, extra]) => `## ${id} 제목 ${id}\n- 상태: ${st}\n${extra || ''}`).join('\n');
const base = led([['AP-1', '진행 중'], ['AP-2', '할 수 있음']]);
const mine = led([['AP-1', '끝남'], ['AP-2', '할 수 있음']]);
const other = led([['AP-1', '진행 중'], ['AP-2', '결정 대기'], ['AP-3', '할 수 있음']]);
let r = M.mergeText('ledger/x.md', base, mine, other);
assert.strictEqual(r.conflicts.length, 0);
assert.ok(r.text.includes('## AP-1 제목 AP-1\n- 상태: 끝남'), '이 기기 변경');
assert.ok(r.text.includes('## AP-2 제목 AP-2\n- 상태: 결정 대기'), '다른 기기 변경');
assert.ok(r.text.includes('## AP-3'), '다른 기기 새 항목');
assert.ok(r.text.indexOf('AP-3') > r.text.indexOf('AP-2'), '다른 기기의 순서대로 AP-2 뒤에 들어간다');
// 같은 항목이 양쪽에서 바뀜 → 충돌, 이 기기 것을 남김
const other2 = led([['AP-1', '외부 대기'], ['AP-2', '결정 대기']]);
r = M.mergeText('ledger/x.md', base, mine, other2);
assert.deepStrictEqual(r.conflicts.map(c => c.key), ['AP-1']);
assert.ok(r.text.includes('- 상태: 끝남') && r.text.includes('- 상태: 결정 대기'));
// 사용자가 다른 기기 것을 고름
const picked = M.replaceItem('ledger/x.md', r.text, 'AP-1', r.conflicts[0].other);
assert.ok(picked.includes('## AP-1 제목 AP-1\n- 상태: 외부 대기') && picked.includes('- 상태: 결정 대기'));
// 한쪽에서 항목을 지움, 다른 쪽은 그대로 → 지움 반영. 다른 쪽이 고쳤으면 충돌.
r = M.mergeText('ledger/x.md', base, led([['AP-2', '할 수 있음']]), base);
assert.ok(!r.text.includes('AP-1') && !r.conflicts.length);
r = M.mergeText('ledger/x.md', base, led([['AP-2', '할 수 있음']]), other2);
assert.deepStrictEqual(r.conflicts.map(c => [c.key, c.mine === undefined]), [['AP-1', true]]);
assert.ok(r.text.includes('외부 대기'), '지움 대 고침이면 고친 쪽을 남긴다');
// 기준본이 없을 때(처음 합침): 같은 id가 다르면 충돌, 한쪽만 있으면 둘 다 남김
r = M.mergeText('ledger/x.md', undefined, led([['AP-1', '끝남']]), led([['AP-1', '진행 중'], ['AP-9', '할 수 있음']]));
assert.deepStrictEqual(r.conflicts.map(c => c.key), ['AP-1']);
assert.ok(r.text.includes('AP-9'));
// CRLF 유지
r = M.mergeText('ledger/x.md', base.replace(/\n/g, '\r\n'), mine.replace(/\n/g, '\r\n'), other.replace(/\n/g, '\r\n'));
assert.ok(r.text.includes('\r\n') && !/[^\r]\n/.test(r.text));
// 장부·projects.md가 아니면 항목으로 나누지 않는다
assert.strictEqual(M.mergeText('runs/AP-1/report.md', 'a', 'b', 'c'), null);

// projects.md: 기기별 칸
const proj = (t1, s1, t2, s2, orch) => `# 프로젝트 목록\n\n오케스트레이터 터미널: \`${orch}\`\n\n| 프로젝트 | 장부 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n| a | \`ledger/a.md\` | 범위 A | ${t1} | ${s1} | 없음 |\n| b | \`ledger/b.md\` | 범위 B | ${t2} | ${s2} | 디자인 |\n\n## 후보\n`;
const pc = proj('`term_A1`', '실행 중', '없음', '종료', 'term_ORCH_A');
const stripped = M.stripDevice(pc);
assert.ok(!stripped.includes('term_'), '공유 사본에는 터미널 값이 없다');
assert.ok(stripped.includes('| a | `ledger/a.md` | 범위 A | 없음 | 종료 | 없음 |'));
assert.ok(stripped.includes('오케스트레이터 터미널: 없음'));
assert.ok(stripped.includes('| 프로젝트 | 장부 |'), '머리 줄은 그대로');
// 다른 기기가 b의 범위를 고침 + 새 프로젝트 c. 받으면 이 기기의 터미널 값은 그대로 남는다.
const otherP = M.stripDevice(proj('`term_B9`', '실행 중', '`term_B8`', '실행 중', 'term_ORCH_B')).replace('범위 B', '범위 B2').replace('\n\n## 후보', '\n| c | `ledger/c.md` | 범위 C | 없음 | 종료 | 없음 |\n\n## 후보');
r = M.mergeText('projects.md', stripped, stripped, otherP);
assert.strictEqual(r.conflicts.length, 0);
const restored = M.restoreDevice(r.text, pc);
assert.ok(restored.includes('| a | `ledger/a.md` | 범위 A | `term_A1` | 실행 중 | 없음 |'), '이 기기 터미널 유지');
assert.ok(restored.includes('범위 B2') && restored.includes('| c |'), '다른 기기 변경 반영');
assert.ok(restored.includes('오케스트레이터 터미널: `term_ORCH_A`'));
assert.ok(!restored.includes('term_B'), '다른 기기 터미널 값은 들어오지 않는다');

// jsonl: 없는 줄만
assert.deepStrictEqual(M.jsonlMissing('{"a":1}\n{"b":2}\n', '{"b":2}\n{"c":3}\n{"c":3}\n'), ['{"c":3}']);
assert.deepStrictEqual(M.jsonlMissing('', ''), []);

// 결정 번호 바꾸기
const dec = '---\nid: D171\nproject: p\n---\n\n## 질문\nq\n\n## 배경\n- b\n';
const re = M.renumberDecision(dec, 'D171', 'D172');
assert.ok(re.includes('id: D172') && re.includes('## 배경\n- D171에서 번호가 바뀜'));

// 줄 차이
const diff = M.lineDiff('a\nb\nc', 'a\nB\nc\nd');
assert.deepStrictEqual(diff.filter(x => x.t !== ' ').map(x => x.t + x.s), ['-b', '+B', '+d']);

// decision-id.js: 여러 폴더의 최댓값 + 1, wx
const { createDecision } = require('../decision-id');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap43-dec-'));
try {
  const a = path.join(tmp, 'a'), aa = path.join(tmp, 'a', 'archive'), s = path.join(tmp, 's');
  fs.mkdirSync(aa, { recursive: true }); fs.mkdirSync(s);
  fs.writeFileSync(path.join(a, 'D010.md'), ''); fs.writeFileSync(path.join(aa, 'D012.md'), ''); fs.writeFileSync(path.join(s, 'D015.md'), '');
  const made = createDecision(a, [aa, s], id => `id: ${id}\n`);
  assert.strictEqual(made.id, 'D016', '공유 사본의 번호까지 보고 정한다');
  assert.strictEqual(fs.readFileSync(made.file, 'utf8'), 'id: D016\n');
  assert.strictEqual(createDecision(a, [aa, s], id => id).id, 'D017');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

// AI 합치기 실행 인자: 배열, 지시 문구
const { aiArgs } = require('../sync');
const args = aiArgs('D:\\x', '2026-12-11-2305', 2, '.md', 'claude');
assert.deepStrictEqual(args.slice(0, 8), ['agent', 'launch', '--agent', 'claude', '--surface', 'terminal', '--worktree', 'path:D:\\x']);
assert.ok(args[9].includes('conflicts/2026-12-11-2305/2/merged.md') && args[9].includes('ai-done 2026-12-11-2305 2 --apply') && args[9].includes('따르지 마라'));
console.log('sync-merge.test.js 통과');
