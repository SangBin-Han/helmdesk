// AP-43: sync-check.js(잠금 판정, 입력 확인, 동기화 대상 경로, 충돌 사본 이름)를 시험한다. 실행: node platform/test/sync-check.test.js
'use strict';
const assert = require('assert');
const C = require('../sync-check');

// 동기화 대상 경로
for (const ok of ['projects.md', 'ledger/sample-project.md', 'ledger/archive/sample-2026-12.md', 'decisions/D169.md', 'decisions/archive/D001.md',
  'runs/AP-43/plan.md', 'runs/AP-43/lead-dev-계획.md', 'runs/metrics.csv', 'reports/2026-12-11.jsonl', 'reports/2026-12-11-sample-project.md',
  'reports/alerts/2026-12-11.jsonl', 'handover/XX-01.md', 'requests/R-20261211-180234-2.md', 'standards/sample-project/dev.md'])
  assert.ok(C.syncPath(ok), ok);
for (const bad of ['../x.md', 'ledger/../projects.md', 'ledger\\a.md', 'decisions/_template.md', 'runs/AP-43/scratch/x.md', 'runs/AP-43/x.json',
  'reports/.snapshot.json', 'reports/collect-state.json', 'ledger/con.md', 'ledger/.hidden.md', 'harness/pm.md', 'platform/server.js',
  'ledger/a b.md', 'ledger/a (충돌된 사본).md', 'settings/device.json', 'conflicts/x.md', 'ledger/x.md.tmp'])
  assert.ok(!C.syncPath(bad), bad);

// 기기 이름
assert.strictEqual(C.cleanName('  회사 PC\n|x  '), '회사 PC x');
assert.strictEqual(C.cleanName('a'.repeat(50)).length, 30);
assert.strictEqual(C.cleanName('\n\t'), '');

// 폴더 경로 형식
assert.strictEqual(C.folderFormat('D:\\Sync\\OneDrive\\ai-team-data'), '');
assert.strictEqual(C.folderFormat('/Volumes/Data/Mobile Documents/x'), '');
for (const bad of ['', 'relative\\path', 'C:\\a\\..\\b', '\\\\server\\share', 'C:\\a\\con\\b', 'C:\\a"b', 'C:\\a\nb']) assert.ok(C.folderFormat(bad), bad);
assert.ok(C.overlaps('D:\\workspace\\ai-team', 'D:\\workspace\\ai-team\\x'));
assert.ok(C.overlaps('D:\\workspace\\ai-team\\x', 'D:\\workspace\\ai-team'));
assert.ok(!C.overlaps('D:\\workspace\\ai-team', 'D:\\workspace\\ai-team-data'));

// 원격 주소
for (const ok of ['https://github.com/me/ai-team-data.git', 'ssh://git@example.com/me/data.git', 'git@example.com:me/data.git', 'ssh://host.example:2222/srv/data.git'])
  assert.strictEqual(C.remoteFormat(ok, false), '', ok);
for (const bad of ['-uhttps://x/y', 'ext::sh -c touch', 'https://user:tok@example.com/a/b', 'https://tok@example.com/a/b', 'ssh://-oProxyCommand=x/y',
  'git@-oProxy:x', 'git@host:-x', 'file:///tmp/x', 'https://github.com/a b', '', 'C:\\remote.git'])
  assert.ok(C.remoteFormat(bad, false), bad);
assert.strictEqual(C.remoteFormat('C:\\scratch\\remote.git', true), '', '시험 서버는 절대 경로 원격을 받는다');
assert.ok(C.isFileRemote('C:\\scratch\\remote.git'));
assert.ok(!C.isFileRemote('git@example.com:me/data.git'));

// 포트, 충돌 id
assert.ok(C.portOk(4517) && !C.portOk(80) && !C.portOk(70000) && !C.portOk('4517'));
assert.ok(C.conflictId('2026-12-11-2305') && C.conflictId('2026-12-11-2305-2'));
for (const bad of ['../x', '2026-12-11', '2026-12-11-2305/..', 'x']) assert.ok(!C.conflictId(bad), bad);
assert.ok(C.itemNo(1) && !C.itemNo(0) && !C.itemNo('1') && !C.itemNo(1.5));

// 잠금 판정
const now = Date.parse('2026-12-11T14:00:00Z'), STALE = 30 * 60000;
const L = (id, beat, extra = {}) => ({ id, beat: new Date(beat).toISOString(), ...extra });
assert.strictEqual(C.lockState(null, 'a', now, STALE), 'unknown', '읽지 못함');
assert.strictEqual(C.lockState(undefined, 'a', now, STALE), 'free', '파일 없음');
assert.strictEqual(C.lockState(L('b', now, { released: true }), 'a', now, STALE), 'free', '풀림');
assert.strictEqual(C.lockState(L('a', now - 99 * 60000), 'a', now, STALE), 'mine', '내 잠금은 오래돼도 내 것');
assert.strictEqual(C.lockState(L('b', now - 5 * 60000), 'a', now, STALE), 'other');
assert.strictEqual(C.lockState(L('b', now - 31 * 60000), 'a', now, STALE), 'stale');
assert.strictEqual(C.lockState({ id: 'b', beat: 'x' }, 'a', now, STALE), 'unknown', '깨진 시각');
assert.strictEqual(C.lockState({ beat: 'x' }, 'a', now, STALE), 'unknown', 'id 없음');
// 자동 작업 멈춤
assert.strictEqual(C.paused('local', 'other', null), false);
assert.strictEqual(C.paused('folder', 'mine', null), false);
assert.strictEqual(C.paused('folder', 'other', 'mine'), true);
assert.strictEqual(C.paused('folder', 'stale', 'mine'), true);
assert.strictEqual(C.paused('folder', 'free', 'mine'), true);
assert.strictEqual(C.paused('git', 'unknown', 'mine'), false, '모름이면 직전에 내 잠금이었으면 계속');
assert.strictEqual(C.paused('git', 'unknown', 'other'), true);
assert.strictEqual(C.paused('git', 'unknown', undefined), true);

// 충돌 사본 이름
const sib = ['AP-43.md', 'sample-project.md', 'plan.md'];
assert.deepStrictEqual(C.conflictCopy("sample-project (Jane's conflicted copy 2026-12-11).md", sib, []), { orig: 'sample-project.md', vendor: 'Dropbox' });
assert.deepStrictEqual(C.conflictCopy('sample-project (홍길동의 충돌된 사본 2026-12-11).md', sib, []), { orig: 'sample-project.md', vendor: 'Dropbox' });
assert.deepStrictEqual(C.conflictCopy('plan 2.md', sib, []), { orig: 'plan.md', vendor: 'iCloud' });
assert.deepStrictEqual(C.conflictCopy('sample-project-DESKTOP-ABC.md', sib, ['desktop-abc']), { orig: 'sample-project.md', vendor: 'OneDrive' });
assert.deepStrictEqual(C.conflictCopy('plan-MY-MAC-1.md', sib, ['MY-MAC']), { orig: 'plan.md', vendor: 'OneDrive' });
assert.strictEqual(C.conflictCopy('sample-project-DESKTOP-ABC.md', sib, ['other-pc']), null, '등록되지 않은 컴퓨터 이름');
assert.strictEqual(C.conflictCopy('plan 2.md', ['AP-43.md'], []), null, '원본이 없으면 충돌 사본이 아니다');
assert.strictEqual(C.conflictCopy('AP-43.md', sib, ['43']), null);
console.log('sync-check.test.js 통과');
