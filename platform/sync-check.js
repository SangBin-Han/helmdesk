'use strict';
// 데이터 저장 방식의 판단 함수 (AP-43, D169). 파일을 읽거나 쓰지 않는 순수 함수만 둔다. 시험: platform/test/sync-check.test.js
// - 동기화 대상 경로 판정(SYNC_PATH_RE): 공유 사본에서 이 정규식에 맞는 파일만 받는다(보안 기준 3절 1·2번).
// - 사용자가 적는 값(기기 이름, 동기화 폴더 경로 형식, 원격 주소, 포트, 충돌 id) 확인(개발 기준 1절 5·7번).
// - 잠금 판정(내 잠금, 다른 기기, 오래됨, 풀림, 모름)과 자동 작업을 멈출지(개발 기준 1절 10번).
// - 동기화 폴더 업체가 만든 충돌 사본 이름 판정(Dropbox, OneDrive, iCloud).
const path = require('path');

// 동기화 대상. AP-25 자동 커밋 범위(tidy.js DATA_DIRS)와 projects.md다. 점 파일, scratch/, decisions/_template.md는 넣지 않는다.
// 파일 이름 글자: 글자(한글 포함), 숫자, _, -, . (첫 글자는 점이 아님). 공백과 괄호가 없으므로 충돌 사본 이름은 여기에 맞지 않는다.
const N = '[\\p{L}\\p{N}_-][\\p{L}\\p{N}_.-]{0,120}';
const SYNC_PATH_RE = new RegExp('^(?:projects\\.md' +
  `|ledger/${N}\\.md|ledger/archive/${N}\\.md` +
  '|decisions/D\\d{3,6}\\.md|decisions/archive/D\\d{3,6}\\.md' +
  `|runs/metrics\\.csv|runs/${N}/${N}\\.md` +
  `|reports/${N}\\.(?:jsonl|md|json)|reports/alerts/${N}\\.(?:jsonl|md)` +
  `|handover/${N}\\.md|requests/${N}\\.md|standards/${N}/${N}\\.md)$`, 'u');
// 동기화 대상 폴더(작업 사본과 공유 사본에서 이 폴더만 읽는다).
const SYNC_DIRS = ['ledger', 'ledger/archive', 'decisions', 'decisions/archive', 'runs', 'reports', 'reports/alerts', 'handover', 'requests', 'standards'];
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)$/i;
const isDevice = seg => DEVICE_RE.test(seg.split('.')[0]);

// 동기화 대상인지. 상대 경로(/ 구분)만 받는다.
function syncPath(rel) {
  if (typeof rel !== 'string' || rel.length > 300 || rel.includes('\\') || rel.includes('..')) return false;
  if (!SYNC_PATH_RE.test(rel)) return false;
  if (rel.split('/').some(isDevice)) return false;
  if (/^reports\/[^/]*\.json$/.test(rel)) return false; // reports/collect-state.json 같은 서버 상태 파일은 기기별 값이다.
  return true;
}

// 기기 이름: 1~30자. 줄바꿈, |, 제어 문자는 공백으로 바꾼다.
function cleanName(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/[\u0000-\u001f\u007f|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);
}

// 동기화 폴더 경로의 형식. 실제 위치(realpath, 쓰기 가능, 작업 사본과 겹치지 않음)는 sync.js가 확인한다.
function folderFormat(p) {
  if (typeof p !== 'string' || !p || p.length > 260) return '폴더 경로를 적으세요.';
  if (/[\u0000-\u001f"<>|?*]/.test(p.replace(/^[A-Za-z]:/, ''))) return '폴더 경로에 쓸 수 없는 글자가 있습니다.';
  const win = /^[A-Za-z]:[\\/]/.test(p), posix = p.startsWith('/');
  if (!win && !posix) return '절대 경로를 적으세요. 예: C:\\Users\\<이름>\\OneDrive\\ai-team-data';
  if (p.startsWith('\\\\') || p.startsWith('//')) return '네트워크 경로는 쓸 수 없습니다.';
  const segs = p.split(/[\\/]+/).filter(Boolean);
  if (segs.some(s => s === '..' || s === '.')) return '경로에 .이나 ..을 쓸 수 없습니다.';
  if (segs.some(isDevice)) return '경로에 장치 이름을 쓸 수 없습니다.';
  return '';
}
// 두 경로가 겹치는지(한쪽이 다른 쪽 안에 있음). Windows는 대소문자를 무시한다.
function overlaps(a, b) {
  const norm = x => { let s = path.resolve(x).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
  const x = norm(a) + '/', y = norm(b) + '/';
  return x.startsWith(y) || y.startsWith(x);
}

// 원격 주소: https://호스트/경로, ssh://[사용자@]호스트/경로, 사용자@호스트:경로. 인증 값이 든 주소, -로 시작, <이름>:: 형식은 거절한다.
// allowFile: 시험 서버(SYNC_ALLOW_FILE_REMOTE=1)만 로컬 bare 저장소의 절대 경로를 받는다.
const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})';
const RPATH = '[A-Za-z0-9._~/-]{1,200}';
const REMOTE_RES = [
  new RegExp(`^https://${HOST}(?::\\d{1,5})?/${RPATH}$`),
  new RegExp(`^ssh://(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?${HOST}(?::\\d{1,5})?/${RPATH}$`),
  new RegExp(`^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@${HOST}:(?!/?-)${RPATH}$`),
];
function remoteFormat(u, allowFile) {
  if (typeof u !== 'string' || !u) return '원격 주소를 적으세요.';
  if (u.length > 300 || /[\s\u0000-\u001f]/.test(u)) return '원격 주소에 공백이나 제어 문자가 있습니다.';
  if (u.startsWith('-')) return '원격 주소는 -로 시작할 수 없습니다.';
  if (/^[A-Za-z0-9+.-]+::/.test(u)) return '이 형식의 원격 주소는 쓸 수 없습니다.';
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(u)) return '주소에 비밀번호나 토큰을 넣지 마세요. 인증은 git 자격 증명 도우미가 합니다.';
  if (/^https?:\/\/[^/]*@/i.test(u)) return '주소에 사용자 이름이나 토큰을 넣지 마세요. 인증은 git 자격 증명 도우미가 합니다.';
  if (REMOTE_RES.some(re => re.test(u))) return '';
  if (allowFile && !folderFormat(u)) return '';
  return '원격 주소 형식이 틀립니다. https://, ssh://, 사용자@호스트:경로 형식만 받습니다.';
}
// 받은 원격 주소가 file 형식인지(시험용). git 환경 변수 GIT_ALLOW_PROTOCOL에 file을 더할지 정한다.
const isFileRemote = u => !REMOTE_RES.some(re => re.test(u));

function portOk(p) { return Number.isInteger(p) && p >= 1024 && p <= 65535; }

// 충돌 id: YYYY-MM-DD-HHMM, 같은 분에 또 생기면 -2, -3. 항목 번호는 1부터의 정수.
const CONFLICT_ID_RE = /^\d{4}-\d{2}-\d{2}-\d{4}(?:-\d{1,3})?$/;
const conflictId = id => typeof id === 'string' && CONFLICT_ID_RE.test(id);
const itemNo = n => Number.isInteger(n) && n >= 1 && n <= 9999;

// 잠금 판정. lock: 읽은 잠금 파일(null이면 읽지 못함, undefined면 파일 없음).
// 반환: 'unknown'(모름), 'free'(아무도 안 잡음), 'mine', 'other', 'stale'(다른 기기, 신호가 staleMs보다 오래됨).
function lockState(lock, myId, now, staleMs) {
  if (lock === null) return 'unknown';
  if (lock === undefined || lock.released) return 'free';
  if (typeof lock !== 'object' || typeof lock.id !== 'string') return 'unknown';
  if (lock.id === myId) return 'mine';
  const beat = Date.parse(lock.beat || lock.since || '');
  if (!Number.isFinite(beat)) return 'unknown';
  return now - beat > staleMs ? 'stale' : 'other';
}
// 자동 작업(sweep, 하루 정리, 수집, PM 시작)을 멈출지. 로컬이면 멈추지 않는다.
// 모름이면 직전 판정을 따른다: 직전에 이 기기가 잠금을 가졌으면 계속하고, 아니면 멈춘다.
function paused(mode, state, prevState) {
  if (!mode || mode === 'local') return false;
  if (state === 'mine') return false;
  if (state === 'unknown') return prevState !== 'mine';
  return true;
}

// 동기화 폴더 업체가 만든 충돌 사본이면 원본 파일 이름을, 아니면 null을 반환한다.
// siblings: 같은 폴더의 파일 이름 목록. hosts: 등록된 기기의 컴퓨터 이름 목록(OneDrive 판정용).
function conflictCopy(name, siblings, hosts) {
  const has = n => siblings.includes(n);
  let m = name.match(/^(.+?) \([^()]*(?:conflicted copy|충돌된 사본)[^()]*\)(?: \(\d+\))?(\.[A-Za-z0-9]+)$/i); // Dropbox
  if (m && has(m[1] + m[2])) return { orig: m[1] + m[2], vendor: 'Dropbox' };
  m = name.match(/^(.+) (\d{1,3})(\.[A-Za-z0-9]+)$/); // iCloud: "이름 2.md"
  if (m && has(m[1] + m[3])) return { orig: m[1] + m[3], vendor: 'iCloud' };
  m = name.match(/^(.+)-([A-Za-z0-9_-]{1,63}?)(?:-\d{1,3})?(\.[A-Za-z0-9]+)$/); // OneDrive: "이름-컴퓨터이름.md"
  if (m) {
    const lc = (hosts || []).map(h => String(h).toLowerCase());
    // 컴퓨터 이름에 -가 있을 수 있으므로 등록된 이름마다 접미사를 맞춰 본다.
    for (const h of lc) {
      for (const suf of [`-${h}`]) {
        const ext = path.extname(name), stem = name.slice(0, -ext.length);
        const st = stem.toLowerCase();
        const k = st.lastIndexOf(suf);
        if (k > 0 && (k + suf.length === st.length || /^-\d{1,3}$/.test(st.slice(k + suf.length)))) {
          const orig = stem.slice(0, k) + ext;
          if (has(orig)) return { orig, vendor: 'OneDrive' };
        }
      }
    }
  }
  return null;
}

module.exports = { SYNC_PATH_RE, SYNC_DIRS, syncPath, cleanName, folderFormat, overlaps, remoteFormat, isFileRemote, portOk, conflictId, itemNo, CONFLICT_ID_RE, lockState, paused, conflictCopy };
