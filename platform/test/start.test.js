// AP-59: start.js 3단계 CoS 판단과 server.js의 외부 대기 날짜 판정을 시험한다. 실행: node platform/test/start.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const S = require('../start');

const DIR = 'D:\\workspace';
const OLD = 'term_aaaaaaaa-0000-4000-8000-000000000001';
const NEW = 'term_bbbbbbbb-0000-4000-8000-000000000002';
const t = (handle, o = {}) => ({ handle, connected: true, orphaned: false, worktreePath: DIR, title: '', agentIdentity: 'claude', ...o });
const id = n => `term_${String(n).repeat(8)}-0000-0000-0000-000000000000`;

// 적힌 번호가 살아 있으면 그대로 둔다.
assert.deepStrictEqual(S.decideCos([t(NEW, { title: 'CoS' })], NEW, DIR), { live: NEW });
// 옛 번호가 적혀 있고 Orca가 되살린 CoS 탭이 하나면 그 번호를 고른다. 서버가 붙인 "★ CoS"와 paneTitle도 맞는다.
assert.deepStrictEqual(S.decideCos([t(NEW, { title: 'CoS' })], OLD, DIR), { adopt: NEW });
assert.deepStrictEqual(S.decideCos([t(NEW, { title: '★ CoS' })], OLD, DIR), { adopt: NEW });
assert.deepStrictEqual(S.decideCos([t(NEW, { title: 'x', paneTitle: 'CoS' })], null, DIR), { adopt: NEW });
// 옛 번호가 목록에 있어도 연결이 끊겼으면 살아 있지 않다.
assert.deepStrictEqual(S.decideCos([t(OLD, { connected: false }), t(NEW, { title: 'CoS' })], OLD, DIR), { adopt: NEW });
// orphaned 값은 살아 있는 터미널에도 true로 나온다. 이 값으로 죽었다고 보지 않는다(새 CoS를 띄우지 않는다).
assert.deepStrictEqual(S.decideCos([t(NEW, { title: 'CoS', orphaned: true })], NEW, DIR), { live: NEW });
assert.deepStrictEqual(S.decideCos([t(NEW, { title: 'CoS', orphaned: true })], OLD, DIR), { adopt: NEW });
// CoS 탭이 둘이면 고르지 않는다.
assert.ok(S.decideCos([t(id(1), { title: 'CoS' }), t(id(2), { title: '★ CoS' })], OLD, DIR).ambiguous.length === 2);
// 셸 터미널, 제목에 CoS가 없는 claude 터미널, 다른 폴더의 CoS 탭, 연결이 끊긴 CoS 탭은 고르지 않는다.
const others = [
  t(id(1), { title: 'CoS', agentIdentity: undefined }),
  t(id(2), { title: 'my notes' }),
  t(id(3), { title: 'CoS', worktreePath: 'D:\\workspace\\ai-team\\workspaces\\x' }),
  t(id(4), { title: 'CoS', connected: false }),
  t(id(5), { title: 'fix CoS sweep' }), // 대화 주제로 붙은 제목은 CoS가 아니다(AP-59 리뷰).
];
const d = S.decideCos(others, OLD, DIR);
assert.strictEqual(d.launch, true);
assert.strictEqual(d.others.length, 2); // 제목이 CoS가 아닌 같은 폴더의 claude 터미널만 알린다.
assert.ok(d.others[0].startsWith(id(2)) && d.others[1].startsWith(id(5)));
assert.deepStrictEqual(S.decideCos([t(NEW, { title: '  ★CoS ' })], OLD, DIR), { adopt: NEW });

// launch 뒤: launch 전에 없던 터미널 하나를 고른다. 없거나 여럿이면 고르지 않는다.
const before = new Set([id(1)]);
assert.deepStrictEqual(S.pickLaunchedCos(before, [t(id(1)), t(id(2))], DIR), { handle: id(2) });
assert.deepStrictEqual(S.pickLaunchedCos(before, [t(id(1))], DIR), { none: true });
assert.strictEqual(S.pickLaunchedCos(before, [t(id(1)), t(id(2)), t(id(3))], DIR).ambiguous.length, 2);

// Orca 목록을 읽지 못하면 null(모름)이다. null이면 start.js는 launch하지 않고 projects.md도 쓰지 않는다.
assert.strictEqual(S.readTerminals(() => ({ ok: false, out: 'error' })), null);
assert.strictEqual(S.readTerminals(() => ({ ok: true, out: 'not json' })), null);
assert.strictEqual(S.readTerminals(() => ({ ok: true, out: '{"result":{}}' })), null);
assert.strictEqual(S.readTerminals(() => { throw new Error('timeout'); }), null);
assert.deepStrictEqual(S.readTerminals(() => ({ ok: true, out: JSON.stringify({ result: { terminals: [t(NEW)] } }) })), [t(NEW)]);

// projects.md: 번호 읽기와 쓰기. 줄바꿈(CRLF, LF)을 유지하고 임시 파일을 남기지 않는다.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap59-'));
for (const eol of ['\r\n', '\n']) {
  const file = path.join(tmp, 'projects.md');
  const body = ['# 프로젝트 목록', '', `오케스트레이터 터미널: \`${OLD}\``, '', '| 프로젝트 | 장부 |', ''].join(eol);
  fs.writeFileSync(file, body);
  assert.strictEqual(S.orchHandle(body), OLD);
  assert.strictEqual(S.writeOrch(file, NEW), true);
  const after = fs.readFileSync(file, 'utf8');
  assert.strictEqual(after, body.replace(OLD, NEW));
  assert.strictEqual(S.orchHandle(after), NEW);
  assert.ok(!fs.existsSync(`${file}.tmp`));
}
// 오케스트레이터 줄이 없으면 쓰지 않는다.
fs.writeFileSync(path.join(tmp, 'projects.md'), '# 목록\n');
assert.strictEqual(S.writeOrch(path.join(tmp, 'projects.md'), NEW), false);
assert.strictEqual(fs.readFileSync(path.join(tmp, 'projects.md'), 'utf8'), '# 목록\n');
fs.rmSync(tmp, { recursive: true, force: true });

// server.js waitDue: 날짜 뒤의 HH:MM을 지킨다.
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const grab = name => { const i = src.indexOf(`function ${name}(`); let n = 0; for (let k = src.indexOf('{', i); k < src.length; k++) { if (src[k] === '{') n++; else if (src[k] === '}' && --n === 0) return src.slice(i, k + 1); } };
const waitDue = (0, eval)(`(${grab('waitDue')})`);
const at = s => new Date(`${s}:00`); // 로컬 시각
assert.strictEqual(waitDue('2026-12-15 12:30 하루 정리 결과', at('2026-12-15T00:05')), false); // 고치기 전에는 0시부터 true였다.
assert.strictEqual(waitDue('2026-12-15 12:30 하루 정리 결과', at('2026-12-15T12:29')), false);
assert.strictEqual(waitDue('2026-12-15 12:30 하루 정리 결과', at('2026-12-15T12:30')), true);
assert.strictEqual(waitDue('2026-12-15 12:30', at('2026-12-16T00:00')), true);
assert.strictEqual(waitDue('2026-12-15 사용자 확인', at('2026-12-15T00:00')), true); // 시각이 없으면 그날 0시부터
assert.strictEqual(waitDue('2026-12-16 사용자 확인', at('2026-12-15T23:59')), false);
assert.strictEqual(waitDue('2026-12-20 12:00 또는 2026-12-15 09:00', at('2026-12-15T09:00')), true); // 날짜가 여럿이면 하나라도 지나면
assert.strictEqual(waitDue('사용자', at('2026-12-15T09:00')), false);
assert.strictEqual(waitDue(undefined, at('2026-12-15T09:00')), false);

// server.js 점검: 같은 외부 대기 줄은 한 번만 알리고, 줄이 바뀌면 다시 알린다(코드에 그 규칙이 있는지 본다).
assert.ok(/dueKeys\.some\(k => !dueSent\.has\(k\)\)/.test(src));
assert.ok(/if \(sent\.sent\) \{[^\n]*dueAsk\.forEach\(k => dueSent\.add\(k\)\)/.test(src));
assert.ok(/for \(const k of dueSent\) if \(!dueNow\.has\(k\)\) dueSent\.delete\(k\)/.test(src));
console.log('start.test.js: 통과');
