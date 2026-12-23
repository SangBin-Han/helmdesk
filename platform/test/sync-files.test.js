// AP-43: sync.js의 경로 확인(공유 사본에서 오는 파일로부터 작업 사본을 지키는 함수)을 시험한다. 실행: node platform/test/sync-files.test.js
// 임시 폴더에서만 쓴다. 링크 만들기가 막힌 환경(Windows 권한)에서는 링크 항목만 건너뛴다.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../sync');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-sync-test-'));
const base = path.join(tmp, 'base'), out = path.join(tmp, 'out');
fs.mkdirSync(base); fs.mkdirSync(out);
let linked = 0;
const link = (target, at, type) => { try { fs.symlinkSync(target, at, type); linked++; return true; } catch { return false; } };

try {
  // safeWrite: 정상 쓰기, tmp를 남기지 않음, 부모 폴더가 base 밖이면 거절
  S.safeWrite(base, 'ledger/a.md', 'x');
  assert.strictEqual(fs.readFileSync(path.join(base, 'ledger', 'a.md'), 'utf8'), 'x');
  assert.deepStrictEqual(fs.readdirSync(path.join(base, 'ledger')), ['a.md']);
  S.safeWrite(base, 'ledger/a.md', 'y'); // 덮어쓰기
  assert.strictEqual(fs.readFileSync(path.join(base, 'ledger', 'a.md'), 'utf8'), 'y');
  // 남은 tmp 파일이 있어도 쓴다(그 이름만 지우고 다시 만든다).
  fs.writeFileSync(path.join(base, 'ledger', `b.md.${process.pid}.tmp`), 'old');
  S.safeWrite(base, 'ledger/b.md', 'new');
  assert.strictEqual(fs.readFileSync(path.join(base, 'ledger', 'b.md'), 'utf8'), 'new');
  // 부모 폴더가 base 밖을 가리키는 링크(정션)면 거절
  if (link(out, path.join(base, 'decisions'), 'junction')) {
    assert.throws(() => S.safeWrite(base, 'decisions/D001.md', 'z'), /허용 폴더 밖/);
    assert.ok(!fs.existsSync(path.join(out, 'D001.md')));
    assert.throws(() => S.safeRemove(base, 'decisions/D001.md'), /허용 폴더 밖/);
  }
  // 대상 파일이 링크면 거절
  fs.writeFileSync(path.join(out, 'secret.txt'), 'keep');
  if (link(path.join(out, 'secret.txt'), path.join(base, 'ledger', 'c.md'), 'file')) {
    assert.throws(() => S.safeWrite(base, 'ledger/c.md', 'bad'), /링크 파일/);
    assert.strictEqual(fs.readFileSync(path.join(out, 'secret.txt'), 'utf8'), 'keep');
  }
  // safeRemove: 파일만 지운다. 없는 파일은 그냥 넘어간다. 폴더는 거절
  S.safeRemove(base, 'ledger/b.md');
  assert.ok(!fs.existsSync(path.join(base, 'ledger', 'b.md')));
  S.safeRemove(base, 'ledger/none.md');
  fs.mkdirSync(path.join(base, 'ledger', 'dir.md'));
  assert.throws(() => S.safeRemove(base, 'ledger/dir.md'), /파일이 아님/);

  // listFiles: 대상 이름만 files, 대상이 아닌 이름은 odd, 너무 큰 대상 파일은 big. 링크는 넣지 않는다.
  const store = path.join(tmp, 'store');
  fs.mkdirSync(path.join(store, 'ledger'), { recursive: true }); fs.mkdirSync(path.join(store, 'decisions')); fs.mkdirSync(path.join(store, 'runs', 'AP-01', 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(store, 'projects.md'), 'p');
  fs.writeFileSync(path.join(store, 'ledger', 'ok.md'), 'l');
  fs.writeFileSync(path.join(store, 'ledger', 'ok (kim\'s conflicted copy 2026-12-12).md'), 'c');
  fs.writeFileSync(path.join(store, 'decisions', 'D001.md'), 'd');
  fs.writeFileSync(path.join(store, 'decisions', 'evil.sh'), 'e');
  fs.writeFileSync(path.join(store, 'decisions', 'con.md'), 'e');
  fs.writeFileSync(path.join(store, 'runs', 'AP-01', 'report.md'), 'r');
  fs.writeFileSync(path.join(store, 'runs', 'AP-01', 'scratch', 'x.md'), 's');
  fs.writeFileSync(path.join(store, 'runs', 'metrics.csv'), Buffer.alloc(S.MAX_FILE + 1, 120));
  const storeLink = link(path.join(out, 'secret.txt'), path.join(store, 'ledger', 'link.md'), 'file');
  const L = S.listFiles(store);
  assert.deepStrictEqual([...L.files.keys()].sort(), ['decisions/D001.md', 'ledger/ok.md', 'projects.md', 'runs/AP-01/report.md']);
  assert.deepStrictEqual([...L.big], ['runs/metrics.csv']);
  assert.ok(L.odd.includes('decisions/evil.sh') && L.odd.includes("ledger/ok (kim's conflicted copy 2026-12-12).md"));
  assert.ok(!L.files.has('decisions/con.md'));
  if (storeLink) assert.ok(!L.files.has('ledger/link.md'));

  // conflictDir: id 형식과 conflicts/ 안인지 확인. detail/resolve가 틀린 id를 거절한다.
  const root = path.join(tmp, 'root');
  fs.mkdirSync(path.join(root, 'conflicts', '2026-12-12-0101'), { recursive: true });
  const sv = S.create(root);
  assert.ok(sv.conflictDir('2026-12-12-0101'));
  for (const bad of ['../x', '2026-12-12-0101/..', '2026-12-12', 'x', '', '2026-12-12-0101/../../settings']) assert.strictEqual(sv.conflictDir(bad), null, bad);
  assert.strictEqual(sv.detail('../x', 1)[0], 400);
  assert.strictEqual(sv.resolve('../x', 1, 'mine')[0], 400);
  if (link(out, path.join(root, 'conflicts', '2026-12-12-0102'), 'junction')) assert.strictEqual(sv.conflictDir('2026-12-12-0102'), null);

  // readLock: 없음 undefined, 깨짐·큼·틀린 id는 null(모름), 세션 항목은 객체만
  const ld = path.join(tmp, 'lockdir'); fs.mkdirSync(ld);
  const lf = path.join(ld, '.ai-team-lock.json');
  assert.strictEqual(sv.readLock(ld), undefined);
  assert.strictEqual(sv.readLock(path.join(tmp, 'nope')), null);
  fs.writeFileSync(lf, '{bad'); assert.strictEqual(sv.readLock(ld), null);
  fs.writeFileSync(lf, JSON.stringify({ id: 'x'.repeat(70000) })); assert.strictEqual(sv.readLock(ld), null);
  fs.writeFileSync(lf, JSON.stringify({ id: 'ZZZZ' })); assert.strictEqual(sv.readLock(ld), null);
  fs.writeFileSync(lf, JSON.stringify({ id: '0123456789abcdef', sessions: [null, 1, { project: 'p', kind: 'PM' }] }));
  assert.deepStrictEqual(sv.readLock(ld).sessions, [{ project: 'p', kind: 'PM' }]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`sync-files.test.js 통과${linked ? '' : ' (링크를 만들 수 없어 링크 항목은 건너뜀)'}`);
