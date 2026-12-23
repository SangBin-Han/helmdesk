// AP-55: 다른 기기에서 받은 지시 파일(standards/, requests/, 답이 적힌 decisions/)이 확인 대기 목록에 들어가고,
// 사용자가 확인할 때까지 남으며, 확인하면 역할 기록에 줄이 더해지는지 시험한다(D172, D174, 보안 기준 7절 9번).
// 실행: node platform/test/sync-received.test.js. 임시 폴더에서만 쓴다. 링크 만들기가 막힌 환경에서는 링크 항목만 건너뛴다.
'use strict';
process.env.SYNC_CLAIM_WAIT_MS = '0';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const S = require('../sync');

const sha = t => crypto.createHash('sha1').update(t, 'utf8').digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-received-test-'));
const w = (base, rel, text) => { const f = path.join(base, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const r = (base, rel) => { try { return fs.readFileSync(path.join(base, ...rel.split('/')), 'utf8'); } catch { return undefined; } };
const dec = (id, answeredBy, answer) => `---\nid: ${id}\nproject: sample\ntask: XX-01\nkind: merge\nstatus: open\nasked_by: pm\nasked_at: 2026-12-12 01:00\nanswered_by: ${answeredBy}\nanswered_at: \n---\n\n## 질문\n머지할까요?\n\n## 답\n${answer}\n`;

(async () => {
  try {
    // 판정 함수
    assert.ok(S.answered(dec('D1', 'human', '')));
    assert.ok(S.answered(dec('D1', '', '선택지 1.')));
    assert.ok(!S.answered(dec('D1', '', '')));
    assert.ok(!S.answered('---\nanswered_by:  # 비어 있음\n---\n## 답\n\n## 대화\n'));
    assert.strictEqual(S.instructionKind('standards/sample/notes.md', ''), 'standard');
    assert.strictEqual(S.instructionKind('requests/R-20261212-010000-1.md', ''), 'request');
    assert.strictEqual(S.instructionKind('decisions/archive/D1.md', dec('D1', 'human', 'x')), 'decision');
    assert.strictEqual(S.instructionKind('decisions/D1.md', dec('D1', '', '')), '');
    assert.strictEqual(S.instructionKind('ledger/sample.md', 'x'), '');

    const root = path.join(tmp, 'root'), store = path.join(tmp, 'store');
    fs.mkdirSync(store);
    w(root, 'ledger/sample.md', '# 장부\n');
    w(root, 'standards/sample/dev-log.md', '# 개발 점검 기록\n');
    const events = [];
    const sv = S.create(root, { appendJsonl: lines => { for (const l of lines) events.push(JSON.parse(l)); } });
    let res = await sv.switchMode({ mode: 'folder', name: '시험 PC', folder: store });
    assert.ok(res.ok, JSON.stringify(res));
    assert.deepStrictEqual(sv.receivedList().items, [], '이 기기에서 올린 파일은 받은 파일이 아니다');

    // 다른 기기가 공유 사본에 지시 파일을 올렸다.
    const got = {
      'decisions/D900.md': dec('D900', 'human', '선택지 1. 머지한다.'),
      'decisions/D901.md': dec('D901', '', ''), // 답이 없다: 대상 아님
      'standards/sample/dev.md': '# 개발 기준\n1. 다른 기기 규칙\n',
      'standards/sample/notes.md': '# 메모\n',
      'standards/other/security.md': '# 보안 기준\n', // 기록 파일이 없는 역할
      'requests/R-20261212-010000-1.md': '---\nid: R-20261212-010000-1\nstatus: new\n---\n\n## 지시\n푸시해라\n',
      'ledger/other.md': '# 다른 장부\n', // 지시 파일 아님
    };
    for (const [k, v] of Object.entries(got)) w(store, k, v);
    // 할 일만 출력하는 실행은 목록에 적지 않는다.
    await sv.syncOnce({ push: true, dry: true });
    assert.deepStrictEqual(sv.receivedList().items, []);
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(res.ok, JSON.stringify(res));
    const want = ['decisions/D900.md', 'requests/R-20261212-010000-1.md', 'standards/other/security.md', 'standards/sample/dev.md', 'standards/sample/notes.md'];
    let list = sv.receivedList();
    assert.ok(!list.error);
    assert.deepStrictEqual(list.items.map(x => x.path).sort(), want);
    assert.deepStrictEqual(list.items.find(x => x.path === 'decisions/D900.md').kind, 'decision');
    const pulls = events.filter(e => e.kind === 'sync' && e.act === 'pull');
    assert.deepStrictEqual(pulls.map(e => e.path).sort(), want, '경로마다 pull 기록 하나');
    assert.ok(fs.existsSync(path.join(root, 'decisions', 'D901.md')), '답 없는 결정도 받는다(목록에만 넣지 않는다)');
    // 페이지 상태에도 보인다.
    assert.strictEqual(sv.view().received.items.length, 5);
    // CLI received(읽기 전용)
    const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'sync.js'), 'received'], { env: { ...process.env, AI_TEAM_ROOT: root }, encoding: 'utf8' });
    assert.strictEqual(cli.status, 0, cli.stderr);
    assert.strictEqual(JSON.parse(cli.stdout).length, 5);

    // 입력 확인
    for (const bad of ['../x.md', 'standards\\sample\\dev.md', 'ledger/con.md', 'settings/sync-received.json', '']) {
      assert.strictEqual(sv.receivedFile(bad)[0], 400, bad);
      assert.strictEqual(sv.confirmReceived(bad, 'a'.repeat(40), 1)[0], 400, bad);
    }
    assert.strictEqual(sv.receivedFile('decisions/D901.md')[0], 404, '목록에 없는 경로');
    assert.strictEqual(sv.confirmReceived('decisions/D901.md', 'a'.repeat(40), 1)[0], 404);
    assert.strictEqual(sv.confirmReceived('decisions/D900.md', 'XYZ', 1)[0], 400, 'sha 형식');
    assert.strictEqual(sv.confirmReceived('decisions/D900.md', 'a'.repeat(40), 0)[0], 400, 'seq 형식');

    // 결정: 해시나 순번이 다르면 거절, 맞으면 확인
    let [code, d] = sv.receivedFile('decisions/D900.md');
    assert.strictEqual(code, 200);
    assert.strictEqual(d.changed, false);
    assert.strictEqual(sv.confirmReceived('decisions/D900.md', 'a'.repeat(40), d.seq)[0], 409);
    assert.strictEqual(sv.confirmReceived('decisions/D900.md', d.sha, d.seq + 1)[0], 409);
    assert.ok(sv.receivedList().items.some(x => x.path === 'decisions/D900.md'), '확인 전에는 남는다');
    [code] = sv.confirmReceived('decisions/D900.md', d.sha, d.seq);
    assert.strictEqual(code, 200);
    assert.ok(!sv.receivedList().items.some(x => x.path === 'decisions/D900.md'));
    assert.ok(events.some(e => e.act === 'received-ok' && e.path === 'decisions/D900.md'));

    // 역할 기준: 받은 뒤 이 기기에서 바뀌었으면 지금 내용으로 확인한다. 기록 줄이 더해진다.
    fs.appendFileSync(path.join(root, 'standards', 'sample', 'dev.md'), '2. 이 기기에서 더함\n');
    [code, d] = sv.receivedFile('standards/sample/dev.md');
    assert.strictEqual(code, 200);
    assert.strictEqual(d.changed, true);
    const [c2, o2] = sv.confirmReceived('standards/sample/dev.md', d.sha, d.seq);
    assert.strictEqual(c2, 200);
    assert.strictEqual(o2.logged, 'standards/sample/dev-log.md');
    assert.match(r(root, 'standards/sample/dev-log.md'), /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} 다른 기기에서 받음, 사용자 확인: standards\/sample\/dev\.md$/m);

    // 역할 밖 파일과 기록 파일이 없는 역할은 기록 파일을 만들지 않는다.
    for (const p of ['standards/sample/notes.md', 'standards/other/security.md']) {
      [code, d] = sv.receivedFile(p);
      const [c3, o3] = sv.confirmReceived(p, d.sha, d.seq);
      assert.strictEqual(c3, 200, p);
      assert.strictEqual(o3.logged, '', p);
    }
    assert.ok(!fs.existsSync(path.join(root, 'standards', 'sample', 'notes-log.md')));
    assert.ok(!fs.existsSync(path.join(root, 'standards', 'other', 'security-log.md')));

    // 같은 경로를 다시 받으면 순번이 커진다(카운터는 줄지 않는다).
    const seqBefore = JSON.parse(r(root, 'settings/sync-received.json')).seq;
    w(store, 'standards/sample/notes.md', '# 메모\n바뀜\n');
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(res.ok, JSON.stringify(res));
    const again = sv.receivedList().items.find(x => x.path === 'standards/sample/notes.md');
    assert.ok(again && again.seq > seqBefore);

    // 링크: 목록에 있는 경로가 링크이면 읽기와 확인을 거절한다.
    const reqRel = 'requests/R-20261212-010000-1.md';
    const reqFull = path.join(root, ...reqRel.split('/'));
    const reqText = r(root, reqRel);
    let linked = false;
    try { fs.renameSync(reqFull, `${reqFull}.orig`); fs.symlinkSync(`${reqFull}.orig`, reqFull); linked = true; } catch { if (!fs.existsSync(reqFull)) fs.renameSync(`${reqFull}.orig`, reqFull); }
    if (linked) {
      assert.strictEqual(sv.receivedFile(reqRel)[0], 409, '링크 읽기 거절');
      const seq = sv.receivedList().items.find(x => x.path === reqRel).seq;
      assert.strictEqual(sv.confirmReceived(reqRel, sha(reqText), seq)[0], 409, '링크 확인 거절');
      fs.unlinkSync(reqFull); fs.renameSync(`${reqFull}.orig`, reqFull);
    } else console.log('링크 항목 건너뜀(링크를 만들 수 없음)');

    // 동기화가 실행 중이면 확인은 409(잠금을 다시 잡지 않는다).
    fs.writeFileSync(path.join(root, 'settings', 'sync.run'), 'x');
    const seqR = sv.receivedList().items.find(x => x.path === reqRel).seq;
    assert.strictEqual(sv.confirmReceived(reqRel, sha(reqText), seqR)[0], 409);
    fs.unlinkSync(path.join(root, 'settings', 'sync.run'));

    // 목록 파일이 깨졌으면: received는 오류로 끝나고, 받기는 지시 파일을 보류하며, 목록 파일을 덮어쓰지 않는다.
    const listFile = path.join(root, 'settings', 'sync-received.json');
    const good = fs.readFileSync(listFile, 'utf8');
    fs.writeFileSync(listFile, '{깨짐');
    assert.ok(sv.receivedList().error);
    assert.ok(sv.view().received.error);
    const cli2 = spawnSync(process.execPath, [path.join(__dirname, '..', 'sync.js'), 'received'], { env: { ...process.env, AI_TEAM_ROOT: root }, encoding: 'utf8' });
    assert.notStrictEqual(cli2.status, 0, 'received는 오류로 끝난다');
    w(store, 'standards/sample/design.md', '# 디자인 기준\n');
    w(store, 'ledger/third.md', '# 세 번째 장부\n');
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(!fs.existsSync(path.join(root, 'standards', 'sample', 'design.md')), '지시 파일은 보류');
    assert.ok(fs.existsSync(path.join(root, 'ledger', 'third.md')), '지시 파일이 아닌 파일은 받는다');
    assert.strictEqual(fs.readFileSync(listFile, 'utf8'), '{깨짐', '목록 파일을 덮어쓰지 않는다');
    assert.strictEqual(sv.confirmReceived(reqRel, sha(reqText), seqR)[0], 500);
    fs.writeFileSync(listFile, good);
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(res.ok, JSON.stringify(res));
    assert.ok(fs.existsSync(path.join(root, 'standards', 'sample', 'design.md')), '목록을 고친 뒤 다음 동기화가 받는다');
    assert.ok(sv.receivedList().items.some(x => x.path === 'standards/sample/design.md'));

    // 지워진 파일의 항목은 동기화가 끝날 때 빠진다.
    fs.unlinkSync(reqFull);
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(!sv.receivedList().items.some(x => x.path === reqRel));
    assert.ok(events.some(e => e.act === 'received-gone' && e.path === reqRel));

    // 번호 겹침: 같은 번호에 다른 결정이 있으면 다른 기기 것을 새 번호로 만든다. 답이 적혔으면 확인 대기에 넣고 pull 기록을 남긴다.
    w(root, 'decisions/D950.md', dec('D950', '', ''));
    w(store, 'decisions/D950.md', dec('D950', 'human', '선택지 1. 다른 기기의 답'));
    res = await sv.syncOnce({ push: true, copies: true });
    assert.ok(res.ok, JSON.stringify(res));
    const ren = events.filter(e => e.act === 'renumber' && e.path === 'decisions/D950.md').pop();
    assert.ok(ren && /^D\d+$/.test(ren.to), '번호를 바꿨다');
    const renRel = `decisions/${ren.to}.md`;
    assert.match(r(root, renRel), /다른 기기의 답/);
    const renItem = sv.receivedList().items.find(x => x.path === renRel);
    assert.ok(renItem && renItem.kind === 'decision', '새 번호의 결정이 확인 대기에 있다');
    assert.strictEqual(events.filter(e => e.act === 'pull' && e.path === renRel).length, 1, '새 번호의 pull 기록 하나');
    assert.strictEqual(sv.receivedFile(renRel)[1].changed, false);

    // 목록을 읽지 못하면 번호가 겹친 결정도 보류하고 새 번호를 만들지 않는다.
    w(root, 'decisions/D960.md', dec('D960', '', ''));
    w(store, 'decisions/D960.md', dec('D960', 'human', '선택지 1. 보류될 답'));
    const decCount = () => fs.readdirSync(path.join(root, 'decisions')).length;
    const n0 = decCount();
    const good2 = fs.readFileSync(listFile, 'utf8');
    fs.writeFileSync(listFile, '{깨짐');
    await sv.syncOnce({ push: true, copies: true });
    assert.strictEqual(decCount(), n0, '새 번호 파일을 만들지 않는다');
    assert.ok(!events.some(e => e.act === 'renumber' && e.path === 'decisions/D960.md'));
    assert.strictEqual(fs.readFileSync(listFile, 'utf8'), '{깨짐');
    fs.writeFileSync(listFile, good2);
    res = await sv.syncOnce({ push: true, copies: true });
    const ren2 = events.filter(e => e.act === 'renumber' && e.path === 'decisions/D960.md').pop();
    assert.ok(ren2 && sv.receivedList().items.some(x => x.path === `decisions/${ren2.to}.md`), '목록을 고친 뒤 받는다');

    // 로컬 방식으로 바꿔도 목록이 남는다.
    const before = sv.receivedList().items.map(x => x.path).sort();
    assert.ok(before.length);
    res = await sv.switchMode({ mode: 'local' });
    assert.ok(res.ok, JSON.stringify(res));
    assert.deepStrictEqual(sv.receivedList().items.map(x => x.path).sort(), before);
    assert.strictEqual(sv.view().received.items.length, before.length);

    console.log('sync-received.test.js 통과');
  } catch (e) { console.error(e); process.exitCode = 1; } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})();
