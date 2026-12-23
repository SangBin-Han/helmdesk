// 워커가 코드 작업을 시작할 때 실행한다: node platform/new-worktree.js <task-id> <repo-path> <branch> [base-branch] [--no-fetch]
// git worktree를 worktrees/<repo>/<branch>에 만들고, Orca 사이드바에 작업 이름으로 보이게 등록한다.
// Orca 등록이 실패해도 worktree는 쓸 수 있다. 그때는 경고만 출력한다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = process.env.AI_TEAM_ROOT || path.resolve(__dirname, '..');
const { ORCA } = require('./config');

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
function fail(msg) { console.log(msg); process.exit(1); }

// --no-fetch: 워커가 개인 토큰으로 먼저 fetch했을 때 쓴다(D301). fetch를 건너뛰고 로컬의 origin/<base> 기록을 쓴다.
const argv = process.argv.slice(2);
const noFetch = argv.includes('--no-fetch');
const [id, repoArg, branch, baseArg] = argv.filter(a => a !== '--no-fetch');
if (!id || !repoArg || !branch) fail('사용법: node platform/new-worktree.js <task-id> <repo-path> <branch> [base-branch] [--no-fetch]');
if (!/^[A-Z]{1,5}-\d{1,4}$/.test(id)) fail(`작업 번호 형식이 아닙니다: ${id}`);
if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,80}$/.test(branch) || branch.includes('..')) fail(`브랜치 이름을 쓸 수 없습니다: ${branch}`);

// 작업 번호로 프로젝트와 작업 제목을 찾는다.
let project = '', title = '';
for (const f of fs.readdirSync(path.join(ROOT, 'ledger')).filter(n => n.endsWith('.md'))) {
  const m = fs.readFileSync(path.join(ROOT, 'ledger', f), 'utf8').match(new RegExp(`^## ${id} (.+)$`, 'm'));
  if (m) { project = f.replace(/\.md$/, ''); title = m[1].trim(); break; }
}
if (!project) fail(`장부에 ${id} 작업이 없습니다.`);

const repo = path.resolve(repoArg);
if (!fs.existsSync(path.join(repo, '.git'))) fail(`git 저장소가 아닙니다: ${repo}`);
const treesRoot = path.join(ROOT, 'worktrees');
if (repo.toLowerCase().startsWith(treesRoot.toLowerCase())) fail('worktree가 아니라 원래 저장소 경로를 주세요.');
if (!fs.statSync(path.join(repo, '.git')).isDirectory()) fail('worktree가 아니라 원래 저장소 경로를 주세요.');

const dir = path.join(treesRoot, path.basename(repo), ...branch.split('/'));
const git = args => run('git', args, repo);

if (fs.existsSync(dir)) {
  console.log(`이미 있는 worktree를 씁니다: ${dir}`);
} else {
  if (noFetch) {
    console.log('--no-fetch: fetch를 건너뛰고 로컬에 있는 origin 기록을 씁니다.');
  } else {
    const fetch = git(['fetch', 'origin', '--prune']);
    if (!fetch.ok) fail(`git fetch가 실패했습니다.\n${fetch.out.slice(0, 400)}`);
  }
  let add;
  if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok) {
    add = git(['worktree', 'add', dir, branch]); // 이어서 하는 작업: 로컬 브랜치가 있다.
  } else if (git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).ok) {
    add = git(['worktree', 'add', '--track', '-b', branch, dir, `origin/${branch}`]); // origin에만 있는 브랜치.
  } else {
    let base = baseArg;
    if (!base && noFetch) {
      // --no-fetch에서는 origin에 묻지 않고 로컬의 origin/HEAD 기록을 쓴다.
      const m = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).out.match(/^refs\/remotes\/origin\/(\S+)$/);
      if (!m) fail('--no-fetch에서는 기본 브랜치를 origin에 묻지 않습니다. base-branch를 네 번째 인자로 주세요.');
      base = m[1];
    } else if (!base) {
      // 로컬의 origin/HEAD 기록은 오래됐을 수 있어서 origin에 직접 묻는다.
      const m = git(['ls-remote', '--symref', 'origin', 'HEAD']).out.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m);
      if (!m) fail('기본 브랜치를 알 수 없습니다. base-branch를 네 번째 인자로 주세요.');
      base = m[1];
    }
    if (!git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]).ok) {
      if (noFetch) fail(`로컬에 origin/${base} 기록이 없습니다. 먼저 개인 토큰으로 git -C "${repo}" fetch origin ${base} 를 실행한 뒤 --no-fetch로 다시 실행하세요.`);
      fail(`origin에 ${base} 브랜치가 없습니다.`);
    }
    add = git(['worktree', 'add', '--no-track', '-b', branch, dir, `origin/${base}`]);
  }
  if (!add.ok) fail(`worktree를 만들지 못했습니다.\n${add.out.slice(0, 400)}`);
  console.log(`worktree: ${dir}`);
}

// Orca 표시. 저장소를 등록하고, 이 worktree에 작업 이름과 상위 워크스페이스를 붙인다.
const orca = args => run(ORCA, [...args, '--json']);
const warn = [];
const step = (what, r) => { if (!r.ok) warn.push(`${what}: ${r.out.slice(0, 200)}`); return r.ok; };
if (step('저장소 등록', orca(['repo', 'add', '--path', repo, '--kind', 'git']))) {
  orca(['repo', 'unhide', '--repo', `path:${repo}`]);
  step('Orca 밖 worktree 표시', orca(['repo', 'set', '--repo', `path:${repo}`, '--external-worktree-visibility', 'show']));
  const set = ['worktree', 'set', '--worktree', `path:${dir}`, '--display-name', `${id} ${title}`.slice(0, 60), '--comment', `${project} · ${branch}`];
  const parent = path.join(ROOT, 'workspaces', project);
  if (fs.existsSync(parent)) set.push('--parent-worktree', `path:${parent}`);
  step('이름과 상위 워크스페이스', orca(set));
}
if (warn.length) console.log(`Orca 표시는 일부 실패했습니다. 작업은 그대로 진행하세요.\n- ${warn.join('\n- ')}`);
console.log(`이 폴더에서만 작업하세요: ${dir}`);
