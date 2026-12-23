// AP-93: new-worktree.js의 --no-fetch 옵션을 시험한다(D301 선택지 1).
// 실행: node --test platform/test/new-worktree.test.js
// 시험이 만든 임시 폴더(가짜 ROOT, 가짜 origin, 가짜 원래 저장소)에서만 동작한다. Orca는 없는 실행 파일로 바꿔 실제 Orca에 등록하지 않는다.
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'new-worktree.js');

function sh(args, cwd) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

// 가짜 ROOT(ledger, worktrees), bare origin(main), origin을 clone한 원래 저장소를 만든다.
function setup(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-newwt-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'root');
  fs.mkdirSync(path.join(root, 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ledger', 'proj.md'), '# proj\n\n## TT-1 시험 작업\n- 상태: 진행 중\n');
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  sh(['init', '-q', '-b', 'main'], seed);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'a\n');
  sh(['add', 'a.txt'], seed);
  sh(['commit', '-q', '-m', 'init'], seed);
  sh(['clone', '-q', '--bare', seed, origin], tmp);
  sh(['remote', 'add', 'origin', origin], seed);
  sh(['fetch', '-q', 'origin'], seed);
  const repo = path.join(tmp, 'www', 'repo');
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  sh(['clone', '-q', origin, repo], tmp);
  return { tmp, root, origin, seed, repo };
}

// seed에서 새 커밋을 만들어 origin의 <branch>로 보낸다. 원래 저장소는 아직 모른다.
function pushNew(env, branch) {
  fs.writeFileSync(path.join(env.seed, 'a.txt'), `${branch} ${Date.now()}\n`);
  sh(['commit', '-q', '-am', `on ${branch}`], env.seed);
  sh(['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], env.seed);
  return sh(['rev-parse', 'HEAD'], env.seed);
}

function runScript(env, args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, AI_TEAM_ROOT: env.root, ORCA_EXE: path.join(env.tmp, 'no-orca.exe') },
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

const wtDir = (env, branch) => path.join(env.root, 'worktrees', 'repo', branch);
const head = dir => sh(['rev-parse', 'HEAD'], dir);
// 원래 저장소의 origin을 없는 경로로 바꿔 fetch가 반드시 실패하게 한다.
const breakOrigin = env => sh(['remote', 'set-url', 'origin', path.join(env.tmp, 'missing.git')], env.repo);

test('--no-fetch: 로컬 origin/<base>가 있으면 fetch 없이 그 커밋에서 worktree를 만든다', t => {
  const env = setup(t);
  const local = sh(['rev-parse', 'origin/main'], env.repo);
  breakOrigin(env);
  const r = runScript(env, ['TT-1', env.repo, 'feat-a', 'main', '--no-fetch']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /--no-fetch: fetch를 건너뛰고/);
  assert.doesNotMatch(r.out, /git fetch가 실패했습니다/);
  assert.strictEqual(head(wtDir(env, 'feat-a')), local);
  assert.match(r.out, /Orca 표시는 일부 실패했습니다/); // 없는 Orca: 경고만 내고 끝난다.
});

test('--no-fetch: 옵션 위치와 상관없고, base를 생략하면 로컬 origin/HEAD를 쓴다', t => {
  const env = setup(t);
  const local = sh(['rev-parse', 'origin/main'], env.repo);
  breakOrigin(env);
  const r = runScript(env, ['--no-fetch', 'TT-1', env.repo, 'feat-b']);
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(head(wtDir(env, 'feat-b')), local);
});

test('--no-fetch: 로컬 origin/<base>가 없으면 한국어 안내와 함께 멈추고 worktree를 만들지 않는다', t => {
  const env = setup(t);
  pushNew(env, 'dev'); // origin에는 dev가 있지만 원래 저장소는 fetch하지 않았다.
  const r = runScript(env, ['TT-1', env.repo, 'feat-c', 'dev', '--no-fetch']);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /로컬에 origin\/dev 기록이 없습니다/);
  assert.match(r.out, /fetch origin dev/);
  assert.ok(!fs.existsSync(wtDir(env, 'feat-c')));
  assert.strictEqual(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat-c'], { cwd: env.repo }).status, 1);
});

test('--no-fetch: base 없이 로컬 origin/HEAD도 없으면 base-branch를 달라고 멈춘다', t => {
  const env = setup(t);
  sh(['remote', 'set-head', 'origin', '--delete'], env.repo);
  const r = runScript(env, ['TT-1', env.repo, 'feat-d', '--no-fetch']);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /base-branch를 네 번째 인자로 주세요/);
  assert.ok(!fs.existsSync(wtDir(env, 'feat-d')));
});

test('옵션 없음: 지금처럼 fetch해서 origin의 최신 커밋에서 만든다', t => {
  const env = setup(t);
  const latest = pushNew(env, 'main');
  assert.notStrictEqual(sh(['rev-parse', 'origin/main'], env.repo), latest);
  const r = runScript(env, ['TT-1', env.repo, 'feat-e', 'main']);
  assert.strictEqual(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /--no-fetch/);
  assert.strictEqual(head(wtDir(env, 'feat-e')), latest);
});

test('옵션 없음: fetch가 실패하면 지금처럼 멈춘다', t => {
  const env = setup(t);
  breakOrigin(env);
  const r = runScript(env, ['TT-1', env.repo, 'feat-f', 'main']);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /git fetch가 실패했습니다/);
  assert.ok(!fs.existsSync(wtDir(env, 'feat-f')));
});
