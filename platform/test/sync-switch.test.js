// AP-43: 저장 방식 바꾸기가 새 git 원격에서 실패했을 때 바꾸기 전 설정으로 되돌리고, 새 원격에서 받은 파일을 다음 동기화에서 잃지 않는지 시험한다.
// 실행: node platform/test/sync-switch.test.js. git이 없으면 건너뛴다. 임시 폴더에서만 쓴다.
'use strict';
process.env.SYNC_ALLOW_FILE_REMOTE = '1'; // 시험에서만 로컬 저장소를 원격으로 받는다(모듈을 불러오기 전에 정한다).
process.env.SYNC_CLAIM_WAIT_MS = '0';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const S = require('../sync');

const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });
if (git(os.tmpdir(), '--version').status !== 0) { console.log('sync-switch.test.js 건너뜀(git 없음)'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-switch-test-'));
(async () => {
  try {
    const root = path.join(tmp, 'root'), store = path.join(tmp, 'store'), remote = path.join(tmp, 'remote');
    fs.mkdirSync(path.join(root, 'ledger'), { recursive: true }); fs.mkdirSync(store);
    fs.writeFileSync(path.join(root, 'ledger', 'mine.md'), '# 이 기기\n');
    // 거절하는 원격: 데이터 브랜치가 체크아웃된 일반 저장소(push가 "체크아웃된 브랜치"로 거절된다). 원격에만 있는 파일이 하나 있다.
    fs.mkdirSync(path.join(remote, 'ledger'), { recursive: true });
    git(remote, 'init', '-q', '-b', 'ai-team-data');
    fs.writeFileSync(path.join(remote, 'ledger', 'remote-only.md'), '# 원격에만 있음\n');
    git(remote, 'add', '-A'); git(remote, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

    const sv = S.create(root);
    let r = await sv.switchMode({ mode: 'folder', name: '시험 PC', folder: store });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(sv.device().mode, 'folder');

    // 동기화 폴더 → 거절하는 git 원격: 실패하고 바꾸기 전 설정(동기화 폴더)으로 돌아간다.
    r = await sv.switchMode({ mode: 'git', remote });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /바꾸지 않았습니다/);
    assert.strictEqual(sv.device().mode, 'folder');
    assert.ok(!fs.existsSync(path.join(root, 'settings', 'sync-base')), '기준본을 비운다');
    assert.ok(!fs.existsSync(path.join(root, 'settings', 'sync-git')), 'clone을 지운다');
    assert.strictEqual(sv.view().openItems, 0, '이번에 만든 충돌 항목은 닫는다');
    // 새 원격에서 받은 파일이 작업 사본에 있다.
    assert.ok(fs.existsSync(path.join(root, 'ledger', 'remote-only.md')));

    // 다음 넘겨받기: 받은 파일을 "지움"으로 보지 않고 이전 공유 사본에 올린다.
    r = await sv.take(false);
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(root, 'ledger', 'remote-only.md')), '받은 파일이 남는다');
    assert.ok(fs.existsSync(path.join(store, 'ledger', 'remote-only.md')), '이전 공유 사본에 올린다');
    assert.ok(fs.existsSync(path.join(store, 'ledger', 'mine.md')));
    console.log('sync-switch.test.js 통과');
  } catch (e) { console.error(e); process.exitCode = 1; } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})();
