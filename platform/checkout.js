'use strict';
// 메인 checkout 상태 경고 (AP-97). 페이지 서버가 자동 재시작(AP-66)이 지켜보는 폴더를 읽기만 한다.
// (a) main이 아닌 브랜치, (b) 로컬 origin/main보다 뒤, (c) 10분 넘게 남은 .git/index.lock을 찾는다.
// 서버는 페이지에 보이고, 재시작 대기 이유에 넣고, PM·CoS에 상태가 바뀔 때 한 번 알린다.
// 이 파일은 git 상태를 바꾸지 않는다: fetch, pull, 브랜치 바꾸기, lock 지우기를 하지 않는다.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const MAIN = 'main';
const LOCK_MIN = 10;

// 읽기 전용 git 호출. --no-optional-locks: git status 같은 명령이 index를 새로 고치려고 index.lock을 잡지 않게 한다.
function git(root, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  return { ok: r.status === 0, out: String(r.stdout || '').trim() };
}

// 지금 상태를 읽는다. 읽지 못한 값은 null이고, null이면 경고를 내지 않는다(모르는 것을 경고로 보이지 않는다).
// run: 시험용 git 대신 함수. stat: 시험용 fs.statSync 대신 함수.
function inspect(root, now = Date.now(), { run = git, stat = fs.statSync } = {}) {
  const out = { branch: null, detached: false, head: '', behind: null, lockMin: null };
  const sym = run(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (sym.ok && sym.out) out.branch = sym.out;
  else {
    const h = run(root, ['rev-parse', '--short', 'HEAD']);
    if (h.ok && h.out) { out.detached = true; out.head = h.out; }
  }
  if (out.branch === MAIN) {
    // 로컬 origin/main 기록만 본다. 서버는 fetch하지 않는다.
    const b = run(root, ['rev-list', '--count', `HEAD..refs/remotes/origin/${MAIN}`]);
    const n = Number(b.out);
    if (b.ok && Number.isInteger(n) && n >= 0) out.behind = n;
  }
  const d = run(root, ['rev-parse', '--git-dir']);
  if (d.ok && d.out) {
    try { out.lockMin = Math.max(0, Math.floor((now - stat(path.join(path.resolve(root, d.out), 'index.lock')).mtimeMs) / 60000)); }
    catch (e) { out.lockMin = e && e.code === 'ENOENT' ? -1 : null; } // -1: lock 없음
  }
  out.warnings = warnings(out);
  return out;
}

// 경고 목록. key: 종류, stamp: 같은 상태인지 가르는 값(알림을 한 번만 보내는 데 쓴다), text: 페이지 문구, en: PM·CoS 문구.
// behind의 stamp는 커밋 수를 넣지 않는다. 병합이 이어질 때마다 다시 알리지 않게 한다.
function warnings(x) {
  const w = [];
  if (x.branch && x.branch !== MAIN) w.push({ key: 'branch', stamp: x.branch, text: `메인 checkout이 main이 아니라 ${x.branch} 브랜치에 있습니다. 병합된 코드가 반영되지 않습니다.`, en: `main checkout is on branch ${x.branch}, not main` });
  else if (x.detached) w.push({ key: 'branch', stamp: 'detached', text: `메인 checkout이 브랜치 없이 커밋 ${x.head}에 있습니다. 병합된 코드가 반영되지 않습니다.`, en: `main checkout is detached at ${x.head}, not on main` });
  if (x.behind > 0) w.push({ key: 'behind', stamp: 'behind', text: `메인 checkout이 origin/main보다 ${x.behind}커밋 뒤에 있습니다. 병합된 코드가 반영되지 않습니다.`, en: `main checkout is ${x.behind} commits behind origin/main` });
  if (x.lockMin >= LOCK_MIN) w.push({ key: 'lock', stamp: 'lock', text: `.git/index.lock이 ${x.lockMin}분째 남아 있습니다. git 명령이 실패합니다.`, en: `.git/index.lock is ${x.lockMin} minutes old` });
  return w;
}

// 상태가 바뀔 때 한 번만 알린다(stalled.js createNotices와 같은 방식). 사라진 경고는 기록을 지워서, 다시 생기면 또 알린다.
function createNotices() {
  const sent = { pm: new Map(), cos: new Map() };
  return {
    prune(list) {
      const now = new Map(list.map(w => [w.key, w.stamp]));
      for (const m of Object.values(sent)) for (const [k, v] of [...m]) if (now.get(k) !== v) m.delete(k);
    },
    due: (kind, w) => sent[kind].get(w.key) !== w.stamp,
    mark: (kind, w) => { sent[kind].set(w.key, w.stamp); },
  };
}

const NOTE = 'Do not switch branches, pull or delete the lock automatically; check which process holds it first.';
const pmMessage = list => `Main checkout: ${list.map(w => w.en).join('; ')}. Merged code is not live until it is fixed. ${NOTE}`;
const cosItem = w => `main checkout warning: ${w.en}`;

module.exports = { inspect, warnings, createNotices, pmMessage, cosItem, MAIN, LOCK_MIN };
