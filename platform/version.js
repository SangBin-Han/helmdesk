// 버전과 커밋을 읽는다. 페이지 서버는 시작할 때 한 번 읽은 값과 지금 디스크의 값을 비교해 재시작이 필요한지 알린다.
// 버전: CHANGELOG.md의 "## [x.y.z] - 날짜" 제목("## x.y.z"도 읽는다, AP-72)과 그 커밋에 들어 있는 버전 태그 중 가장 높은 것(AP-108, version-rule.js). 커밋: 서버가 불러오는 파일을 마지막으로 바꾼 git 커밋.
// git이 없는 사본(배포 zip)은 zip에 든 VERSION.json의 커밋을 쓴다.
//
// AP-66(D263): 비교하는 파일은 고정 목록이 아니라 서버가 실제로 불러온 platform/ 아래 파일(require.cache)이다.
// 실행 중인 코드 폴더(CODE_DIR)와 지켜보는 폴더(watchRoot)는 다를 수 있다. 자동 재시작이 실패해 이전 버전 폴더
// (worktrees/ai-team/_server-prev)에서 서버가 켜지면 restart.js가 AI_TEAM_CODE_ROOT로 실제 폴더를 넘긴다.
// 그래야 고친 커밋이 실제 폴더에 들어왔을 때 다시 시도한다.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { versionString, mergedTags, mergedTagsAsync } = require('./version-rule');
const { readGit } = require('./run-child');

// 서버를 켠 코드가 있는 폴더(이 파일의 위 폴더).
const CODE_DIR = path.join(__dirname, '..');
// require.cache를 쓰지 않을 때의 기본 목록. index.html은 요청마다 다시 읽고 collect.js는 호출마다 새로 실행하므로 넣지 않는다.
const SERVER_FILES = ['workspace-session.js', 'workspaces.js', 'start.js', 'tab-settings.js', 'server.js', 'state-collector.js', 'decision-view.js', 'backup.js', 'workspace-queries.js', 'workspace-index.js', 'terminal-display.js', 'config.js', 'version.js', 'version-rule.js', 'run-child.js', 'update.js'].map(f => `platform/${f}`);
// config.json에서 재시작 판정에 넣지 않는 키. 이 값은 서버가 10초마다 다시 읽는다(AP-66 계획 5절).
// updateCheck, updateRemote(AP-94)는 update.js가 확인할 때마다 다시 읽는다. 바꿔도 재시작하지 않는다.
const LIVE_CONFIG_KEYS = ['autoRestart', 'updateCheck', 'updateRemote'];
const HEX_RE = /^[0-9a-f]{7,40}$/;

const local = process.env.AI_TEAM_LOCAL === '1';
const watchRoot = () => local ? CODE_DIR : path.resolve(process.env.AI_TEAM_CODE_ROOT || CODE_DIR);

// --no-optional-locks: 읽기만 하는 호출이 index.lock을 잡지 않게 한다. git status는 index를 새로 고치려고 lock을 잡고,
// 5초 제한에 걸려 중간에 끝나면 빈 index.lock이 남아 다른 git 명령을 막는다(AP-97).
// 동기 호출은 서버가 요청을 받기 전에 한 번 부르는 runningInfo만 쓴다. 실행 중에는 readGit(비동기)을 쓴다(AP-135).
function git(root, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || '').trim() };
}

// 서버 프로세스가 불러온 platform/ 아래 파일. 'platform/server.js' 꼴로, 정렬해서 돌려준다. test/는 넣지 않는다.
function loadedFiles(cache = require.cache, dir = __dirname) {
  const base = path.resolve(dir).toLowerCase() + path.sep;
  const out = new Set();
  for (const key of Object.keys(cache || {})) {
    const abs = path.resolve(key);
    if (!abs.toLowerCase().startsWith(base)) continue;
    const rel = abs.slice(base.length).split(path.sep).join('/');
    if (!/^[A-Za-z0-9_./-]+\.(js|json)$/.test(rel) || rel.startsWith('test/') || rel.includes('..')) continue;
    out.add(`platform/${rel}`);
  }
  return [...out].sort();
}

// head: root에서 읽은 커밋. 비어 있으면(git이 없는 사본, local) 태그 없이 CHANGELOG 제목만 본다.
// 태그는 head에 들어 있는 것만 본다. 다른 브랜치의 태그나 fetch만 하고 아직 받지 않은 태그로 버전이 먼저 오르지 않게 한다.
function readVersion(root, head = '') {
  const text = readChangelog(root);
  return text === null ? '' : versionString(text, head ? mergedTags(root, head) : []);
}
function readChangelog(root) { try { return fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'); } catch { return null; } }

function readHead(root) { const r = git(root, ['rev-parse', 'HEAD']); return r.ok && HEX_RE.test(r.out) ? r.out : ''; }
// rev 시점에 files를 마지막으로 바꾼 커밋의 짧은 해시.
async function readGitCommit(run, root, files, rev = 'HEAD') {
  const r = await run(root, ['log', '-1', '--format=%h', rev, '--', ...files]);
  const hash = r.out.trim();
  return r.ok && HEX_RE.test(hash) ? hash : '';
}

function readFileCommit(root) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, 'VERSION.json'), 'utf8'));
    return typeof v.commit === 'string' && HEX_RE.test(v.commit) ? v.commit.slice(0, 7) : '';
  } catch { return ''; }
}

// 파일 내용의 해시. git이 없는 사본에서도 바뀐 것을 알아낸다. names는 root 기준 경로다.
function readHash(root, names) {
  const h = crypto.createHash('sha256');
  for (const f of names) {
    try { h.update(f + '\0').update(fs.readFileSync(path.join(root, f))); } catch { h.update(f + '\0missing'); }
  }
  return h.digest('hex').slice(0, 16);
}

// config.json의 해시와 autoRestart 값. autoRestart처럼 서버가 다시 읽는 키는 해시에서 뺀다.
function readConfig(root) {
  let raw;
  try { raw = fs.readFileSync(path.join(root, 'platform', 'config.json'), 'utf8'); } catch { return { hash: 'missing', autoRestart: '' }; }
  const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
  try {
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { hash: sha(raw), autoRestart: '', invalid: true };
    const auto = typeof cfg.autoRestart === 'string' ? cfg.autoRestart : '';
    for (const k of LIVE_CONFIG_KEYS) delete cfg[k];
    return { hash: sha(JSON.stringify(cfg)), autoRestart: auto };
  } catch { return { hash: sha(raw), autoRestart: '', invalid: true }; }
}

// files 가운데 커밋하지 않은 변경이 있는 파일(새 파일 포함). git을 읽지 못하면 null.
async function dirtyFiles(root, files, run = readGit) {
  if (!files.length) return [];
  // -z: 줄 앞의 상태 칸(공백 포함)을 자르지 않고, 이름을 따옴표 없이 받는다.
  const r = await run(root, ['status', '--porcelain', '-z', '--', ...files]);
  if (!r.ok) return null;
  return r.out.split('\0').filter(e => e.length > 3).map(e => e.slice(3));
}

// 메인 checkout에서 진행 중인 git 작업(병합, rebase, cherry-pick, revert). 중간 HEAD로 서버를 켜지 않게 한다.
// 돌려주는 값: 작업 이름, 없으면 ''. git 폴더를 읽지 못하면 null.
const GIT_OPS = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];
async function gitOperation(root, run = readGit) {
  const r = await run(root, ['rev-parse', '--git-dir']);
  if (!r.ok || !r.out.trim()) return null;
  const dir = path.resolve(root, r.out.trim());
  const hit = GIT_OPS.find(([name]) => fs.existsSync(path.join(dir, name)));
  return hit ? hit[1] : '';
}

// 두 커밋 사이에 files가 바뀌었는가. 같은 저장소(worktree 포함)의 커밋이면 된다. 읽지 못하면 null.
async function codeChanged(root, from, to, files, run = readGit) {
  if (from === to) return false;
  const r = await run(root, ['diff', '--quiet', from, to, '--', ...files]);
  return r.status === 0 ? false : r.status === 1 ? true : null;
}

// 서버가 시작할 때 한 번 부른다. 실행 중인 코드 폴더(CODE_DIR)의 값이다. 커밋은 판정 때 지금 목록으로 다시 계산한다.
// codeHash는 git이 없는 사본에서만 쓴다. 불러온 파일 목록은 서버가 켜진 뒤에도 늘어나므로 고정 목록으로 계산한다.
function runningInfo(dir = CODE_DIR) {
  if (local) dir = CODE_DIR;
  const head = local ? '' : readHead(dir);
  return { version: readVersion(dir, head), head, git: !!head, codeHash: readHash(dir, SERVER_FILES), configHash: readConfig(local ? process.env.AI_TEAM_ROOT : dir).hash };
}

// 지금 지켜보는 폴더의 값과 재시작 필요 여부. running과 disk를 같은 files 목록으로 비교한다(목록이 다르면 판정이 흔들린다).
// restart: 재시작이 필요하다. dirty: 불러온 파일 가운데 커밋하지 않은 변경(null이면 모름).
// git이 시간 안에 답하지 않으면 예외(GIT_TIMEOUT)를 던지고 남은 호출을 하지 않는다. 부르는 쪽이 마지막 값을 남긴다(AP-135).
// git 호출이 잠깐 실패하면 재시작 필요로 보지 않는다. git이 없는 사본은 파일 내용으로 판정한다. config.json은 커밋하지 않는 파일이라 늘 내용으로 본다.
async function diskInfo(running, files, root = watchRoot(), run = readGit) {
  if (local) root = CODE_DIR;
  const h = local ? null : await run(root, ['rev-parse', 'HEAD']);
  const head = h && h.ok && HEX_RE.test(h.out.trim()) ? h.out.trim() : '';
  let code;
  if (running.git) code = head ? await codeChanged(root, running.head, head, files, run) : null;
  else code = readHash(root, SERVER_FILES) !== running.codeHash; // git이 없는 사본: 시작할 때와 같은 고정 목록으로 비교한다.
  const text = readChangelog(root);
  return withConfig({
    version: text === null ? '' : versionString(text, head ? await mergedTagsAsync(run, root, head) : []), head, git: !!head,
    commit: (head && await readGitCommit(run, root, files, head)) || readFileCommit(root),
    runningCommit: (running.git && await readGitCommit(run, root, files, running.head)) || readFileCommit(CODE_DIR),
    dirty: head ? await dirtyFiles(root, files, run) : [], gitOp: head ? await gitOperation(root, run) : '',
    codeUnknown: code === null, codeChanged: !!code,
  }, running, root);
}
// config.json에서 오는 값은 git을 쓰지 않으므로 늘 지금 파일에서 읽어 붙인다. 켜기/끄기를 누른 직후에도 옛 값이 보이지 않는다(AP-135).
function withConfig(info, running, root = watchRoot()) {
  const config = readConfig(local ? process.env.AI_TEAM_ROOT : root);
  return { ...info, configHash: config.hash, autoRestart: config.autoRestart, invalidConfig: !!config.invalid,
    restart: info.codeChanged || config.hash !== running.configHash };
}

module.exports = { readVersion, runningInfo, diskInfo, withConfig, loadedFiles, readConfig, dirtyFiles, gitOperation, codeChanged, watchRoot, CODE_DIR, SERVER_FILES };
