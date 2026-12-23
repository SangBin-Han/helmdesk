// worktree를 안전하게 지운다: node platform/remove-worktree.js <worktree-path> [--dry-run] [--delete-folder]
// git worktree remove와 rm -rf는 정션(junction)과 심볼릭 링크를 따라가 원래 저장소의 파일(예: node_modules)까지 지운다.
// 이 스크립트는 worktree 안의 링크를 따라가지 않고 링크만 끊는다. 링크 대상이 그대로인지 확인한 뒤 git worktree remove를 실행한다.
//   --dry-run        찾은 링크만 출력하고 아무것도 바꾸지 않는다.
//   --delete-folder  git worktree remove가 잠김이나 시간 초과로 실패할 때 쓴다. 폴더를 지우기 전에 git status --porcelain을 실행한다.
//                    커밋하지 않은 변경(untracked 파일 포함)이 있거나 git status가 실패하거나 시간 초과면 지우지 않는다.
//                    .git 파일이 없어졌거나 다른 곳을 가리키면(폴더가 반쯤 지워짐) git status를 실행하지 않고 지우지 않는다.
//                    링크가 하나도 남지 않은 것을 다시 확인한 뒤 폴더를 지우고 git worktree prune을 실행한다. git이 무시하는 파일(.gitignore)은 함께 지워진다.
// 예상하지 못한 상태(대상이 원래 저장소, worktrees 폴더 밖, 링크 대상이 바뀜, 다른 worktree가 이 worktree를 링크로 씀,
// 다른 worktree를 끝까지 훑지 못함)면 아무것도 지우지 않고 멈춘다.
// 원래 저장소 안의 폴더(ai-team의 worktrees/처럼)는 git worktree list가 linked worktree로 보여 주는 것만 지운다(AP-83).
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// ai-team 원래 저장소(main checkout)의 루트. AI_TEAM_ROOT가 있으면 그것을 쓴다.
// 없으면 이 스크립트 폴더에서 git rev-parse --git-common-dir을 실행해 공용 .git 폴더의 부모를 쓴다.
// 그래서 task worktree에 있는 복사본을 실행해도 worktree가 아닌 원래 저장소를 루트로 잡는다(AP-88).
// git이 실패하거나 결과가 .git 폴더가 아니면 예전처럼 스크립트 위 폴더를 쓴다. 지울 대상의 검사는 루트와 상관없이 모두 그대로 한다.
let gitRoot;
function findGitRoot() {
  const env = { ...process.env };
  // 훅 등에서 물려받은 GIT_DIR류 변수가 있으면 git이 스크립트 위치가 아닌 그 저장소를 답한다.
  for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE']) delete env[k];
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: __dirname, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = r.status === 0 ? (r.stdout || '').trim() : '';
  if (!out) return null;
  const common = path.resolve(__dirname, out);
  if (path.basename(common).toLowerCase() !== '.git') return null;
  try { if (!fs.statSync(common).isDirectory()) return null; } catch { return null; }
  return path.dirname(common);
}
const ROOT = () => {
  if (process.env.AI_TEAM_ROOT) return process.env.AI_TEAM_ROOT;
  if (gitRoot === undefined) gitRoot = findGitRoot();
  return gitRoot || path.resolve(__dirname, '..');
};
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

class Refuse extends Error {}

// 링크를 따라가지 않고 폴더를 훑어 모든 정션·심볼릭 링크의 경로를 돌려준다. Node는 정션도 isSymbolicLink()로 알린다.
function findLinks(dir) {
  const links = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) links.push(full);
      else if (st.isDirectory()) stack.push(full);
    }
  }
  return links;
}

// 링크 대상의 간단한 상태: 있는지, 바로 아래 항목 수.
function snapshot(target) {
  try {
    const st = fs.statSync(target);
    return { exists: true, entries: st.isDirectory() ? fs.readdirSync(target).length : -1 };
  } catch { return { exists: false, entries: 0 }; }
}

// 링크 하나를 끊는다. 대상은 건드리지 않는다. 끊은 뒤 대상이 그대로인지 확인하고, 다르면 Refuse를 던진다.
function cutLink(link) {
  const raw = fs.readlinkSync(link);
  const target = path.resolve(path.dirname(link), raw);
  const before = snapshot(target);
  // 폴더 링크(정션 포함)는 rmdir, 파일 링크는 unlink. 둘 다 링크 자체만 지운다.
  let isDirLink = false;
  try { isDirLink = fs.statSync(link).isDirectory(); } catch { /* 대상이 없는 링크 */ }
  try {
    if (isDirLink) fs.rmdirSync(link); else fs.unlinkSync(link);
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EISDIR' || e.code === 'ENOTDIR') {
      if (isDirLink) fs.unlinkSync(link); else fs.rmdirSync(link);
    } else throw e;
  }
  let gone = false;
  try { fs.lstatSync(link); } catch (e) { gone = e.code === 'ENOENT'; }
  if (!gone) throw new Refuse(`링크를 끊지 못했습니다: ${link}`);
  const after = snapshot(target);
  if (before.exists !== after.exists || before.entries !== after.entries) {
    throw new Refuse(`링크 대상이 바뀌었습니다: ${target} (전 ${JSON.stringify(before)}, 후 ${JSON.stringify(after)})`);
  }
  return { link, target, entries: after.entries };
}

// 지워도 되는 worktree인지 확인한다. 통과하면 { dir, main }을 돌려준다.
function checkTarget(arg) {
  if (!arg) throw new Refuse('사용법: node platform/remove-worktree.js <worktree-path> [--dry-run] [--delete-folder]');
  const given = path.resolve(arg);
  let st;
  try { st = fs.lstatSync(given); } catch { throw new Refuse(`폴더가 없습니다: ${given}`); }
  if (st.isSymbolicLink()) throw new Refuse(`대상 자체가 링크입니다: ${given}`);
  if (!st.isDirectory()) throw new Refuse(`폴더가 아닙니다: ${given}`);
  const dir = fs.realpathSync.native(given);
  if (!same(dir, given)) throw new Refuse(`경로 중간에 링크가 있습니다: ${given} -> ${dir}`);
  let trees;
  try { trees = fs.realpathSync.native(path.join(ROOT(), 'worktrees')); } catch { throw new Refuse(`worktrees 폴더가 없습니다: ${path.join(ROOT(), 'worktrees')}`); }
  const rel = path.relative(trees, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Refuse(`worktrees 폴더 안의 worktree가 아닙니다: ${dir}`);
  if (rel.split(path.sep).length < 2) throw new Refuse(`worktrees/<저장소>/<브랜치> 아래만 지울 수 있습니다: ${dir}`);
  const dotgit = path.join(dir, '.git');
  let gst;
  try { gst = fs.lstatSync(dotgit); } catch { throw new Refuse(`.git이 없습니다. git worktree가 아닙니다: ${dir}`); }
  if (gst.isDirectory()) throw new Refuse(`원래 저장소(main checkout)입니다. 지우지 않습니다: ${dir}`);
  if (!gst.isFile()) throw new Refuse(`.git이 파일이 아닙니다: ${dotgit}`);
  const m = fs.readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
  if (!m) throw new Refuse(`.git 파일에 gitdir이 없습니다: ${dotgit}`);
  const gitdir = path.resolve(dir, m[1]);
  const parts = gitdir.split(/[\\/]/);
  if (parts.length < 3 || parts[parts.length - 2] !== 'worktrees' || parts[parts.length - 3] !== '.git') {
    throw new Refuse(`gitdir이 <저장소>/.git/worktrees/ 아래가 아닙니다: ${gitdir}`);
  }
  const main = path.resolve(gitdir, '..', '..', '..');
  if (!fs.existsSync(path.join(main, '.git')) || !fs.lstatSync(path.join(main, '.git')).isDirectory()) {
    throw new Refuse(`원래 저장소를 찾지 못했습니다: ${main}`);
  }
  const mainReal = fs.realpathSync.native(main);
  const relMain = path.relative(mainReal, dir);
  if (!relMain) throw new Refuse(`원래 저장소(main checkout)입니다. 지우지 않습니다: ${dir}`);
  // ai-team은 worktrees/를 원래 저장소 안에 둔다. 원래 저장소 안의 폴더는 git이 linked worktree로 등록한 것만 지운다(AP-83).
  if (!relMain.startsWith('..') && !path.isAbsolute(relMain)) assertRegistered(dir, mainReal, gitdir);
  return { dir, main: mainReal, gitdir };
}

// 실제 경로. 없거나 읽지 못하면 null.
function real(p) { try { return fs.realpathSync.native(p); } catch { return null; } }

// dir이 원래 저장소의 linked worktree로 등록됐는지 확인한다. 아니면 Refuse를 던진다(AP-83).
// 1) git worktree list --porcelain에서 첫 항목(main worktree)이 아닌 항목으로 dir이 나와야 한다.
// 2) .git 파일이 가리키는 <저장소>/.git/worktrees/<이름>/gitdir 파일이 다시 dir/.git을 가리켜야 한다.
// 등록되지 않은 일반 폴더(가짜 .git 파일을 둔 폴더 포함)는 원래 저장소의 일부일 수 있으므로 지우지 않는다.
function assertRegistered(dir, main, gitdir) {
  const r = git(['worktree', 'list', '--porcelain'], main, 60000);
  if (!r.ok) throw new Refuse(`git worktree list 실패${r.timedOut ? '(시간 초과)' : ''}. 원래 저장소 안의 폴더가 등록된 worktree인지 확인하지 못해 멈춥니다: ${r.out.slice(0, 300)}`);
  const listed = r.out.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => l.slice('worktree '.length));
  const linked = listed.slice(1).map(real).filter(Boolean);
  if (!linked.some(p => same(p, dir))) throw new Refuse(`원래 저장소 안의 폴더이고 git worktree list에 linked worktree로 없습니다: ${dir}`);
  let back = null;
  try { back = fs.readFileSync(path.join(gitdir, 'gitdir'), 'utf8').trim(); } catch { /* 아래에서 거절 */ }
  const backDir = back && real(path.dirname(path.resolve(gitdir, back)));
  if (!backDir || !same(backDir, dir)) throw new Refuse(`원래 저장소 안의 폴더이고 ${path.join(gitdir, 'gitdir')}가 이 폴더를 가리키지 않습니다: ${dir}`);
}

// worktree의 .git 파일이 가리키는 gitdir. 파일이 없거나 읽지 못하면 null.
function readGitdir(dir) {
  try {
    const m = fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
    return m ? path.resolve(dir, m[1]) : null;
  } catch { return null; }
}

function git(args, cwd, timeout = 120000) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout });
  return { ok: r.status === 0, timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'), out: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}`.trim() };
}

// 다른 worktree가 이 worktree 안을 가리키는 링크(예: 다른 worktree의 node_modules 정션)를 찾는다.
// 같은 저장소의 worktrees/<저장소>/ 아래는 깊이 훑는다. 이름에 /가 있는 브랜치(feat/x)의 worktree와
// packages/x/node_modules 같은 깊은 곳의 링크도 찾는다. 실제 폴더인 .git, node_modules, vendor 안으로는 들어가지 않는다(AP-63 수정 1차).
// 다른 저장소의 worktree는 바로 아래 항목만 본다. 브랜치 이름의 / 때문에 생긴 중간 폴더(.git이 없는 폴더)는 3단계까지 내려간다.
// 읽지 못한 폴더가 있거나 읽은 폴더 수·시간 예산을 넘으면 끝까지 확인하지 못한 것이므로 Refuse를 던진다.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor']);
function linkedFrom(dir, { scanLimit = 300000, scanTime = 90000 } = {}) {
  const trees = fs.realpathSync.native(path.join(ROOT(), 'worktrees'));
  const repoName = path.relative(trees, dir).split(path.sep)[0];
  const norm = p => process.platform === 'win32' ? p.toLowerCase() : p;
  const inside = target => { const rel = path.relative(norm(dir), norm(target)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  const found = [];
  const deadline = Date.now() + scanTime;
  let count = 0;
  const incomplete = why => new Refuse(`다른 worktree를 끝까지 훑지 못했습니다(${why}). 이 worktree를 링크로 쓰는 곳이 없는지 확인하지 못해 멈춥니다. 디스크가 바쁠 때면 잠시 뒤 다시 실행하세요.`);
  const list = d => {
    if (++count > scanLimit) throw incomplete(`폴더 ${scanLimit}개 초과`);
    if (Date.now() > deadline) throw incomplete(`${Math.round(scanTime / 1000)}초 초과`);
    try { return fs.readdirSync(d).map(n => path.join(d, n)); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw incomplete(`읽지 못함: ${d}: ${e.code || e.message}`);
    }
  };
  const lst = p => { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw incomplete(`읽지 못함: ${p}: ${e.code || e.message}`); } };
  const check = entry => {
    let target;
    try { target = path.resolve(path.dirname(entry), fs.readlinkSync(entry)); } catch (e) {
      if (e.code === 'ENOENT') return;
      throw incomplete(`링크를 읽지 못함: ${entry}: ${e.code || e.message}`);
    }
    if (inside(target)) found.push(`${entry} -> ${target}`);
  };
  for (const repo of list(trees)) {
    const rst = lst(repo);
    if (!rst || !rst.isDirectory() || rst.isSymbolicLink()) continue;
    if (same(path.basename(repo), repoName)) {
      // 같은 저장소: 깊이 훑는다. 링크는 따라가지 않는다.
      const stack = [repo];
      while (stack.length) {
        for (const entry of list(stack.pop())) {
          if (same(entry, dir)) continue;
          const st = lst(entry);
          if (!st) continue;
          if (st.isSymbolicLink()) check(entry);
          else if (st.isDirectory() && !SKIP_DIRS.has(path.basename(entry).toLowerCase())) stack.push(entry);
        }
      }
    } else {
      // 다른 저장소: worktree 바로 아래 항목만 본다.
      const walk = (d, depth) => {
        for (const wt of list(d)) {
          const st = lst(wt);
          if (!st) continue;
          if (st.isSymbolicLink()) { check(wt); continue; }
          if (!st.isDirectory()) continue;
          if (lst(path.join(wt, '.git'))) { for (const entry of list(wt)) { const est = lst(entry); if (est && est.isSymbolicLink()) check(entry); } }
          else if (depth < 3) walk(wt, depth + 1);
        }
      };
      walk(repo, 1);
    }
  }
  return found;
}

// --delete-folder가 폴더를 지워도 되는지 확인한다: 아직 같은 worktree이고, 커밋하지 않은 변경이 없어야 한다.
// git worktree remove가 중간에 멈추면 .git 파일이 먼저 지워졌을 수 있다. 그때 git status는 위 폴더의 저장소(예: ai-team)를 읽고,
// 그 저장소가 깨끗하면 "변경 없음"으로 보인다(지우다 멈춘 worktree에서 실제로 있었던 일). 그래서 status 전에 .git 파일이 처음과 같은 gitdir을 가리키는지 본다(AP-63 수정 2차).
function checkClean(dir, gitdir, statusTimeout = 60000) {
  const now = readGitdir(dir);
  if (!now || !same(now, gitdir)) {
    return { ok: false, log: [`.git 파일이 없거나 바뀌었습니다(처음 ${gitdir}, 지금 ${now || '없음'}). 폴더가 반쯤 지워졌을 수 있어 지우지 않았습니다. 그대로 두고 보고하세요.`] };
  }
  // --untracked-files=all: status.showUntrackedFiles=no 설정이어도 untracked 파일을 보여 준다.
  const st = git(['status', '--porcelain', '--untracked-files=all'], dir, statusTimeout);
  if (!st.ok) {
    return { ok: false, log: [`git status 실패${st.timedOut ? '(시간 초과)' : ''}: ${st.out.slice(0, 300)}`, '커밋하지 않은 변경이 없는지 확인하지 못해 폴더를 지우지 않았습니다.'] };
  }
  if (st.out) {
    return { ok: false, log: [`커밋하지 않은 변경이 있어 폴더를 지우지 않았습니다. 변경을 정리한 뒤 다시 실행하세요:\n  ${st.out.split('\n').slice(0, 20).join('\n  ')}`] };
  }
  return { ok: true, log: [] };
}

// 전체 절차. 출력할 줄 목록과 결과를 돌려준다. 거절하면 Refuse를 던진다.
function removeWorktree(arg, { dryRun = false, deleteFolder = false, timeout = 120000, statusTimeout = 60000, scanLimit, scanTime } = {}) {
  const log = [];
  const { dir, main, gitdir } = checkTarget(arg);
  log.push(`worktree: ${dir}`, `원래 저장소: ${main}`);
  const links = findLinks(dir);
  log.push(links.length ? `링크 ${links.length}개:` : '링크 없음');
  for (const l of links) log.push(`  ${l} -> ${path.resolve(path.dirname(l), fs.readlinkSync(l))}`);
  const users = linkedFrom(dir, { scanLimit, scanTime });
  if (users.length) throw new Refuse(`다른 worktree ${users.length}곳이 이 worktree 안을 링크로 쓰고 있습니다. 지우면 그쪽이 깨집니다:\n  ${users.join('\n  ')}`);
  if (dryRun) { log.push('--dry-run: 아무것도 바꾸지 않았습니다.'); return { ok: true, log, dir, main, links }; }
  for (const l of links) {
    const r = cutLink(l);
    log.push(`끊음: ${r.link} (대상 ${r.target} 그대로, 항목 ${r.entries}개)`);
  }
  const left = findLinks(dir);
  if (left.length) throw new Refuse(`링크가 남아 있습니다: ${left.join(', ')}`);
  const rm = git(['worktree', 'remove', dir], main, timeout);
  if (rm.ok) { log.push('git worktree remove 완료'); return { ok: true, log, dir, main, links }; }
  log.push(`git worktree remove 실패${rm.timedOut ? '(시간 초과)' : ''}: ${rm.out.slice(0, 400)}`);
  if (!deleteFolder) {
    log.push('링크는 모두 끊었습니다. 바뀐 파일이 있으면 정리한 뒤 다시 실행하세요. 잠기거나 멈춘 worktree면 --delete-folder를 붙여 다시 실행하세요.');
    return { ok: false, log, dir, main, links };
  }
  // 커밋하지 않은 변경이 있으면 폴더를 지우지 않는다. 작업이 사라진다.
  // git worktree remove의 오류 문구는 믿지 않는다. 잠김이나 시간 초과면 git이 변경을 확인하기 전에 멈추기 때문이다(AP-63 수정 1차).
  const clean = checkClean(dir, gitdir, statusTimeout);
  if (!clean.ok) { log.push(...clean.log); return { ok: false, log, dir, main, links }; }
  const again = findLinks(dir);
  if (again.length) throw new Refuse(`폴더를 지우기 전에 링크가 다시 생겼습니다: ${again.join(', ')}`);
  fs.rmSync(dir, { recursive: true, force: true });
  const prune = git(['worktree', 'prune'], main, timeout);
  log.push(`폴더를 지웠습니다. git worktree prune ${prune.ok ? '완료' : `실패: ${prune.out.slice(0, 200)}`}`);
  return { ok: prune.ok, log, dir, main, links };
}

module.exports = { findLinks, cutLink, checkTarget, checkClean, linkedFrom, removeWorktree, Refuse };

if (require.main === module) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter(a => a.startsWith('--')));
  const unknown = [...flags].filter(f => f !== '--dry-run' && f !== '--delete-folder');
  const pos = args.filter(a => !a.startsWith('--'));
  try {
    if (unknown.length || pos.length !== 1) throw new Refuse('사용법: node platform/remove-worktree.js <worktree-path> [--dry-run] [--delete-folder]');
    const r = removeWorktree(pos[0], { dryRun: flags.has('--dry-run'), deleteFolder: flags.has('--delete-folder') });
    console.log(r.log.join('\n'));
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    console.log(`멈춤: ${e.message}`);
    console.log('worktree를 그대로 두고 이 출력을 보고하세요.');
    process.exit(2);
  }
}
