// AP-72 (D288): main에 PR을 병합하기 직전에 그 PR 브랜치에 버전 커밋 하나를 더한다.
// 실행: node platform/bump-version.js --pr <번호> [--apply] [--date YYYY-MM-DD]
// --apply가 없으면 새 버전과 CHANGELOG 항목을 출력만 한다(개발 기준 4절 1번).
//
// 규칙(standards/ai-team-platform/dev.md 9절):
// - 버전 원본은 CHANGELOG.md 맨 위의 "## [X.Y.Z] - YYYY-MM-DD" 제목 하나다.
// - 새 버전은 origin/main CHANGELOG의 모든 버전 제목과 모든 버전 태그 중 가장 높은 것 위로 올린다(AP-105).
//   태그는 로컬 목록을 읽으므로 실행 전에 git fetch로 origin/main과 태그를 받아 둔다.
// - 이 PR에만 있는 커밋(origin/main..HEAD)을 읽는다. merge 커밋과 chore(release) 커밋은 건너뛴다.
// - feat는 MINOR, fix와 그 밖의 종류는 PATCH, BREAKING CHANGE나 "!"는 MAJOR(1.0 전에는 MINOR)다. 가장 큰 자리 하나만 올린다.
// - 새 CHANGELOG는 늘 origin/main의 CHANGELOG에 항목을 더해 만든다. 그래서 다시 실행해도 결과가 같다.
//
// 지키는 것:
// - 현재 브랜치가 main이거나 브랜치가 없으면(detached) 멈춘다.
// - git config --local user.email이 비어 있으면 멈춘다. 버전 커밋은 저장소의 개인 이메일로만 남긴다.
// - --apply일 때 origin/main이 HEAD의 조상이 아니면 멈춘다. 최신 main을 병합하지 않은 브랜치에서 버전을 올리지 않는다(AP-111).
// - push, 병합, 태그 명령은 출력만 한다.
// - 저장된 계정의 토큰을 읽지 않는다. 열린 PR은 호출한 쪽이 GH_TOKEN을 줬을 때만 github.com에서 조회한다. 토큰을 출력하거나 저장하지 않는다.
//
// 경고(AP-121, D347): stderr에만 쓴다. 종료 코드와 stdout의 형식은 바꾸지 않는다.
// - 제목이 WIP로 시작하는 커밋은 CHANGELOG에 넣지 않고 제목을 알린다. 버전 계산에는 넣는다. WIP 커밋만 있으면 그대로 넣고 알린다.
// - 되돌린 커밋이 있으면 CHANGELOG를 최종 diff와 비교하라고 알린다. Revert 표시 없이 줄을 뺀 커밋은 찾지 못한다.
// - 다른 열린 PR 브랜치의 CHANGELOG에 새 버전이 이미 있으면 알린다. GH_TOKEN이 없거나 조회하지 못하면 "확인하지 못함"을 적고 계속한다.
// 저장소는 이 파일이 든 checkout(이 파일의 위 폴더)이다. 버전 커밋은 코드 checkout의 PR 브랜치에 남기는 것이라
// 데이터 폴더를 가리키는 AI_TEAM_ROOT를 따르지 않는다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BASE = 'origin/main';
const FILE = 'CHANGELOG.md';
// git 명령 시간 제한(밀리초). 로컬 명령만 실행하므로 짧게 둔다.
const GIT_TIMEOUT_MS = 15000;
// 버전 제목과 가장 높은 버전을 고르는 규칙은 version-rule.js에 있다. version.js, release.js와 같은 규칙이다(AP-108).
const { VERSION_RE, highestVersion } = require('./version-rule');
// Conventional Commits 첫 줄: type(scope)!: 설명
const CC_RE = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;
const TASK_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const SECTIONS = ['Added', 'Changed', 'Fixed']; // Keep a Changelog 순서
const RELEASE_RE = /^chore\(release\)/;
const WIP_RE = /^wip\b/i; // "WIP: a", "wip(AP-66): a"
const REVERT_RE = /^revert\b/i;
const REVERT_BODY_RE = /^This reverts commit /m; // git revert가 본문에 남기는 줄. 제목을 고쳐도 남는다.
const GH = process.env.GH_EXE || 'gh';
const GH_TIMEOUT_MS = 20000;
// 호스트가 정확히 github.com인 https, ssh 주소만 받는다. notgithub.com이나 경로에 github.com이 든 주소는 받지 않는다.
const ORIGIN_RE = /^(?:https:\/\/(?:[^\/@?#\\]*@)?github\.com(?::443)?\/|ssh:\/\/(?:[^\/@?#\\]*@)?github\.com(?::22)?\/|(?:[^\/@:?#\\]+@)?github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const OPEN_PRS_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC})'
  + '{pageInfo{hasNextPage}nodes{number headRefName headRef{target{...on Commit{file(path:"CHANGELOG.md"){object{...on Blob{text}}}}}}}}}}';

class Stop extends Error {}

function git(args, opts = {}) {
  const r = spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', windowsHide: true, shell: false, timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 && !opts.allowFail) throw new Stop(`git ${args.join(' ')} 실패: ${(r.stderr || r.stdout || '').trim()}`);
  return r.status === 0 ? r.stdout : null;
}

function topVersion(text) {
  const m = String(text).match(VERSION_RE);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// 커밋 하나를 읽는다. 버전 계산과 CHANGELOG에 쓰지 않을 커밋이면 null.
function parseCommit(subject, body = '') {
  const s = String(subject).trim();
  if (!s || /^Merge /.test(s) || RELEASE_RE.test(s)) return null;
  const m = s.match(CC_RE);
  const breaking = /^BREAKING[ -]CHANGE:/m.test(body) || !!(m && m[3]);
  if (!m) return { type: '', task: '', text: s, breaking, section: 'Changed' };
  const type = m[1];
  const scope = (m[2] || '').trim();
  return { type, task: TASK_RE.test(scope) ? scope : '', text: m[4].trim(), breaking,
    section: type === 'feat' ? 'Added' : type === 'fix' ? 'Fixed' : 'Changed' };
}

// 커밋 목록으로 올릴 자리를 정한다. 'major' | 'minor' | 'patch'
function bumpLevel(commits, current) {
  let level = 'patch';
  for (const c of commits) {
    if (c.breaking) level = current[0] === 0 ? (level === 'major' ? level : 'minor') : 'major';
    else if (c.type === 'feat' && level === 'patch') level = 'minor';
  }
  return level;
}

function nextVersion(current, level) {
  const [a, b, c] = current;
  if (level === 'major') return `${a + 1}.0.0`;
  if (level === 'minor') return `${a}.${b + 1}.0`;
  return `${a}.${b}.${c + 1}`;
}

function entryLines(commits, pr) {
  const out = [];
  for (const sec of SECTIONS) {
    const items = commits.filter(c => c.section === sec);
    if (!items.length) continue;
    if (out.length) out.push('');
    out.push(`### ${sec}`);
    for (const c of items) {
      const ref = [c.task, `#${pr}`].filter(Boolean).join(', ');
      out.push(`- ${c.breaking ? '**BREAKING** ' : ''}${c.text} (${ref})`);
    }
  }
  return out;
}

// origin/main의 CHANGELOG 맨 위 버전 제목 앞에 새 항목을 넣는다. 줄바꿈(CRLF/LF)은 원래 파일을 따른다.
function buildChangelog(baseText, version, date, lines) {
  const eol = /\r\n/.test(baseText) ? '\r\n' : '\n';
  const text = baseText.replace(/\r\n/g, '\n');
  const m = text.match(VERSION_RE);
  if (!m) throw new Stop(`${BASE}의 ${FILE}에 "## [X.Y.Z] - 날짜" 형식의 버전 제목이 없습니다.`);
  const block = [`## [${version}] - ${date}`, '', ...lines, '', ''].join('\n');
  return (text.slice(0, m.index) + block + text.slice(m.index)).replace(/\n/g, eol);
}

function warn(text) { console.error(`경고: ${text}`); }

function gh(args) {
  return spawnSync(GH, args, { encoding: 'utf8', windowsHide: true, shell: false, timeout: GH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
}

// 새 버전 제목이 CHANGELOG에 이미 있는 다른 열린 PR을 찾는다.
// 반환: { hits: [{ number, branch }], error: 확인하지 못한 이유 }. gh의 출력과 origin 주소에는 토큰이 있을 수 있어 이유에 옮기지 않는다.
function openPrsWithVersion(version, pr) {
  const fail = error => ({ hits: [], error });
  const url = (git(['remote', 'get-url', 'origin'], { allowFail: true }) || '').trim();
  const m = url.match(ORIGIN_RE);
  if (!m) return fail('origin이 GitHub 저장소가 아님');
  const [, owner, name] = m;
  // GH_TOKEN 없이 gh를 부르면 gh가 저장된 활성 계정의 토큰을 쓴다. 그래서 gh를 부르기 전에 멈춘다.
  if (!(process.env.GH_TOKEN || '').trim()) return fail('GH_TOKEN이 없음');
  // --hostname이 없으면 gh가 GH_HOST의 호스트로 요청할 수 있다.
  const r = gh(['api', 'graphql', '--hostname', 'github.com', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`]);
  if (r.error && r.error.code === 'ENOENT') return fail('gh를 실행할 수 없음');
  if (r.error || r.status !== 0) return fail('GitHub 조회 실패(네트워크나 권한)');
  let prs;
  try { prs = JSON.parse(r.stdout).data.repository.pullRequests; } catch { /* 아래에서 처리한다. */ }
  if (!prs || !Array.isArray(prs.nodes)) return fail('GitHub 응답을 읽을 수 없음');
  const heading = new RegExp(VERSION_RE.source, 'gm');
  const hits = [];
  let unread = 0;
  for (const n of prs.nodes) {
    if (String(n.number) === String(pr)) continue;
    if (!n.headRef) { unread++; continue; }
    const file = n.headRef.target && n.headRef.target.file;
    const text = (file && file.object && file.object.text) || '';
    if ([...text.matchAll(heading)].some(h => `${+h[1]}.${+h[2]}.${+h[3]}` === version)) hits.push({ number: n.number, branch: n.headRefName });
  }
  const partial = [prs.pageInfo && prs.pageInfo.hasNextPage ? '최근 50개만 확인함' : '', unread ? `브랜치를 읽지 못한 PR ${unread}개` : ''].filter(Boolean);
  return { hits, error: partial.join(', ') };
}

function kstDate() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseArgs(argv) {
  const a = { apply: false, pr: '', date: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') a.apply = true;
    else if (argv[i] === '--pr') a.pr = argv[++i] || '';
    else if (argv[i] === '--date') a.date = argv[++i] || '';
    else throw new Stop(`모르는 인자: ${argv[i]}`);
  }
  if (!/^[1-9]\d{0,5}$/.test(a.pr)) throw new Stop('--pr <번호>가 필요합니다.');
  if (a.date && !/^\d{4}-\d{2}-\d{2}$/.test(a.date)) throw new Stop('--date는 YYYY-MM-DD 형식입니다.');
  return a;
}

function run(argv) {
  const args = parseArgs(argv);
  const branch = (git(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
  if (branch === 'main' || branch === 'HEAD') throw new Stop(`현재 브랜치가 ${branch === 'HEAD' ? '없습니다(detached)' : 'main입니다'}. PR 브랜치에서 실행하세요.`);
  const email = (git(['config', '--local', 'user.email'], { allowFail: true }) || '').trim();
  if (!email) throw new Stop('git config --local user.email이 비어 있습니다. 저장소에 개인 이메일을 설정한 뒤 실행하세요.');
  if (git(['rev-parse', '--verify', '--quiet', BASE], { allowFail: true }) === null) throw new Stop(`${BASE}가 없습니다. git fetch를 먼저 실행하세요.`);
  // 병합 직전에 main이 움직였는데 병합하지 않았으면 다른 PR과 같은 번호를 고를 수 있다(AP-108 회고).
  const behind = git(['merge-base', '--is-ancestor', BASE, 'HEAD'], { allowFail: true }) === null;
  const behindMsg = `${BASE}가 HEAD의 조상이 아닙니다. 이 브랜치는 최신 main을 병합하지 않았습니다. git fetch 뒤 ${BASE}를 병합하고 다시 실행하세요.`;
  if (behind && args.apply) throw new Stop(behindMsg);
  const base = git(['show', `${BASE}:${FILE}`], { allowFail: true });
  if (base === null) throw new Stop(`${BASE}에 ${FILE}가 없습니다.`);
  const tags = (git(['tag', '--list'], { allowFail: true }) || '').split('\n');
  const highest = highestVersion(base, tags);
  const current = highest && highest.version;
  if (!current) throw new Stop(`${BASE}의 ${FILE}에 "## [X.Y.Z] - 날짜" 형식의 버전 제목이 없습니다.`);

  const log = git(['log', '--reverse', '--no-merges', '--format=%s%x1f%b%x1e', `${BASE}..HEAD`]);
  const raw = log.split('\x1e').map(r => r.replace(/^\n/, '')).filter(r => r.trim())
    .map(r => { const [subject, body = ''] = r.split('\x1f'); return { subject: subject.trim(), body, commit: parseCommit(subject, body) }; });
  const used = raw.filter(r => r.commit);
  const commits = used.map(r => r.commit);
  if (!commits.length) throw new Stop(`${BASE}..HEAD에 버전을 올릴 커밋이 없습니다.`);

  const version = nextVersion(current, bumpLevel(commits, current));
  const date = args.date || kstDate();
  // WIP 커밋은 버전 계산에는 넣고 CHANGELOG 줄에서만 뺀다. 모두 WIP이면 항목이 비므로 그대로 넣는다.
  const wip = used.filter(r => WIP_RE.test(r.subject));
  const allWip = wip.length === used.length;
  const lines = entryLines(allWip ? commits : used.filter(r => !wip.includes(r)).map(r => r.commit), args.pr);
  const file = path.join(ROOT, FILE);
  const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  // 같은 버전 항목이 이미 있으면 날짜는 그 항목의 것을 쓴다. 다음 날 다시 실행해도 같은 결과가 나온다.
  const sameHead = now.match(new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\] - (\\d{4}-\\d{2}-\\d{2})`, 'm'));
  const target = buildChangelog(base, version, args.date || (sameHead && sameHead[1]) || date, lines);
  const committed = git(['show', `HEAD:${FILE}`], { allowFail: true });
  // core.autocrlf가 켜진 checkout은 작업 파일만 CRLF다. 내용 비교는 줄바꿈을 LF로 맞춘 뒤 한다.
  const lf = t => (t === null ? null : t.replace(/\r\n/g, '\n'));

  console.log(`현재 버전(${BASE}의 가장 높은 버전, ${highest.from}): ${current.join('.')}  새 버전: ${version}  브랜치: ${branch}  PR: #${args.pr}`);
  console.log(['', ...lines, ''].join('\n'));
  if (behind) console.log(`주의: ${behindMsg}`);
  if (wip.length) warn(`${allWip ? '커밋 제목이 모두 WIP라 CHANGELOG에 그대로 넣었습니다. 문구를 고치세요' : `WIP 커밋 ${wip.length}개를 CHANGELOG에서 뺐습니다. 필요한 내용이면 직접 적으세요`}: ${wip.map(r => r.subject).join(' / ')}`);
  const reverts = raw.filter(r => REVERT_RE.test(r.subject) || REVERT_BODY_RE.test(r.body));
  if (reverts.length) warn(`되돌린 커밋이 ${reverts.length}개 있습니다. CHANGELOG 문구를 최종 diff(git diff ${BASE}...HEAD)와 비교하세요: ${reverts.map(r => r.subject).join(' / ')}`);
  const open = openPrsWithVersion(version, args.pr);
  for (const h of open.hits) warn(`열린 PR #${h.number}(${h.branch})의 ${FILE}에 ${version}이 이미 있습니다. 어느 PR을 먼저 병합할지 정하고 버전을 다시 확인하세요.`);
  if (open.error) console.error(`확인하지 못함: 열린 PR에 ${version}이 있는지 (${open.error}). 계속합니다.`);
  if (lf(committed) === lf(target) && lf(now) === lf(target)) {
    console.log(`이미 했음: ${branch}의 ${FILE}에 ${version} 항목이 커밋되어 있습니다.`);
  } else if (!args.apply) {
    console.log('출력만 했습니다. --apply를 붙이면 CHANGELOG.md를 고치고 버전 커밋을 만듭니다.');
    return { version, applied: false };
  } else {
    if (lf(committed) !== lf(now)) throw new Stop(`${FILE}에 커밋하지 않은 수정이 있습니다. 정리한 뒤 다시 실행하세요.`);
    fs.writeFileSync(file + '.tmp', target);
    fs.renameSync(file + '.tmp', file);
    git(['add', '--', FILE]);
    git(['commit', '-q', '-m', `chore(release): ${version}`, '-m', `PR #${args.pr}의 병합 전 버전 커밋 (dev.md 9절)`, '--', FILE]);
    console.log(`커밋함: chore(release): ${version}`);
  }
  console.log([
    '',
    '다음 명령은 워커가 저장소 프로필의 개인 토큰 방식으로 실행한다(이 스크립트는 push와 병합을 하지 않는다):',
    `  1. git push origin ${branch}`,
    `  2. gh pr merge ${args.pr} --merge`,
    `  3. git fetch origin && git tag ${version} <병합 커밋>`,
    `  4. git push origin ${version}`,
  ].join('\n'));
  return { version, applied: true };
}

if (require.main === module) {
  try { run(process.argv.slice(2)); } catch (e) {
    if (e instanceof Stop) { console.error(`멈춤: ${e.message}`); process.exit(1); }
    throw e;
  }
}

module.exports = { openPrsWithVersion, parseCommit, bumpLevel, nextVersion, entryLines, buildChangelog, topVersion, highestVersion, VERSION_RE };
