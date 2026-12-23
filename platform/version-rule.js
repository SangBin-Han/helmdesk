// AP-108: 버전을 정하는 규칙 하나. bump-version.js, version.js, release.js가 함께 쓴다.
// 지금 버전은 CHANGELOG.md 맨 위 제목 하나가 아니라 CHANGELOG의 모든 버전 제목과 버전 태그 중 가장 높은 것이다(AP-105).
// 병합 충돌을 풀다 순서가 뒤섞인 CHANGELOG나, 틀려도 지우지 않는 태그(dev.md 9.7)보다 낮은 번호를 쓰지 않기 위해서다.
// 어느 태그를 넘길지는 부르는 쪽이 정한다. bump-version.js는 다음 번호를 고르므로 로컬 태그 전부를 넘기고,
// version.js와 release.js는 그 코드에 들어 있는 태그(git tag --merged <커밋>)만 넘긴다.
'use strict';
const { spawnSync } = require('child_process');

// 버전 제목: "## [X.Y.Z] - 날짜" 또는 "## X.Y.Z"(AP-72). "## [Unreleased]"는 숫자가 없어 맞지 않는다.
const VERSION_RE = /^##\s+\[?v?(\d+)\.(\d+)\.(\d+)\b/m;
// 버전 태그 이름. 가벼운 태그 "X.Y.Z"(dev.md 9.5)와 "vX.Y.Z"를 받는다.
const TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const GIT_TIMEOUT_MS = 5000;

const cmpVersion = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// 반환: { version: [a, b, c], from: 'CHANGELOG.md 제목' | '태그 X.Y.Z' }. CHANGELOG에 버전 제목이 없으면 null.
function highestVersion(changelog, tags = []) {
  const re = new RegExp(VERSION_RE.source, 'gm');
  let best = null;
  for (const m of String(changelog).matchAll(re)) {
    const v = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!best || cmpVersion(v, best.version) > 0) best = { version: v, from: 'CHANGELOG.md 제목' };
  }
  if (!best) return null;
  for (const t of tags) {
    const m = String(t).trim().match(TAG_RE);
    if (!m) continue;
    const v = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (cmpVersion(v, best.version) > 0) best = { version: v, from: `태그 ${String(t).trim()}` };
  }
  return best;
}

// root 저장소에서 rev 커밋에 들어 있는 태그 이름 목록. git이 없거나 실패하면 빈 목록(제목만으로 계산한다).
function mergedTags(root, rev = 'HEAD') {
  if (!root || !rev) return [];
  const r = spawnSync('git', ['--no-optional-locks', '-C', root, 'tag', '--list', '--merged', rev], { encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? String(r.stdout || '').split(/\r?\n/).filter(Boolean) : [];
}

// mergedTags의 비동기판(AP-135). 페이지 서버가 디스크 버전을 읽을 때 쓴다. git: readGit(root, args).
async function mergedTagsAsync(git, root, rev = 'HEAD') {
  if (!root || !rev) return [];
  const r = await git(root, ['tag', '--list', '--merged', rev]);
  return r.ok ? r.out.split(/\r?\n/).filter(Boolean) : [];
}

// "x.y.z" 문자열. 버전 제목이 없으면 ''.
function versionString(changelog, tags = []) {
  const h = highestVersion(changelog, tags);
  return h ? h.version.join('.') : '';
}

module.exports = { VERSION_RE, TAG_RE, cmpVersion, highestVersion, mergedTags, mergedTagsAsync, versionString };
