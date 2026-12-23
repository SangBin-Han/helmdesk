// AP-63: remove-worktree.js가 정션을 따라가지 않고 끊는지, 원래 저장소의 node_modules가 그대로 남는지 시험한다.
// 실행: node --test platform/test/remove-worktree.test.js
// 시험이 만든 임시 폴더(가짜 원래 저장소, 가짜 worktrees 폴더)에서만 동작한다. 실제 저장소에는 실행하지 않는다.
// 정션은 관리자 권한 없이 만들 수 있다. 만들지 못하면 시험을 건너뛰지 않고 실패시킨다.
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'remove-worktree.js');
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function sh(args, cwd) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

// 임시 ROOT 아래에 가짜 원래 저장소(main)와 worktrees/<repo>/<branch> worktree를 만든다.
function setup(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-rmwt-')));
  t.after(() => {
    // 남은 링크부터 끊고 지운다. 시험 정리도 링크를 따라가지 않는다.
    try { for (const l of require(SCRIPT).findLinks(tmp)) { try { fs.rmdirSync(l); } catch { fs.unlinkSync(l); } } } catch { /* 이미 없다 */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const root = path.join(tmp, 'root');
  const main = path.join(tmp, 'www', 'repo');
  fs.mkdirSync(main, { recursive: true });
  sh(['init', '-q', '-b', 'main'], main);
  fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(main, 'package.json'), '{"dependencies":{"pkg":"1"}}\n');
  sh(['add', '.gitignore', 'package.json'], main);
  sh(['commit', '-q', '-m', 'init'], main);
  // 가짜 main의 node_modules: 지워지면 안 되는 파일들.
  const nm = path.join(main, 'node_modules');
  fs.mkdirSync(path.join(nm, 'pkg', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(nm, 'pkg', 'lib', 'deep.js'), 'x\n');
  fs.mkdirSync(path.join(nm, 'other'));
  fs.writeFileSync(path.join(nm, 'other', 'a.txt'), 'a\n');
  const wt = path.join(root, 'worktrees', 'repo', 'feature-x');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  sh(['worktree', 'add', '-q', '-b', 'feature-x', wt], main);
  return { tmp, root, main, nm, wt };
}

function link(target, at) {
  fs.symlinkSync(target, at, LINK_TYPE); // 실패하면 시험이 실패한다.
  assert.ok(fs.lstatSync(at).isSymbolicLink(), `링크로 보이지 않습니다: ${at}`);
}

function mainIntact(nm) {
  assert.strictEqual(fs.readFileSync(path.join(nm, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.ok(fs.existsSync(path.join(nm, 'pkg', 'lib', 'deep.js')));
  assert.ok(fs.existsSync(path.join(nm, 'other', 'a.txt')));
}

function runCli(root, args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, AI_TEAM_ROOT: root } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('정션으로 연결된 node_modules를 끊고 worktree를 지운다. 가짜 main의 node_modules는 그대로다', (t) => {
  const { root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  // 깊은 곳의 링크와 파일 링크도 찾는다.
  fs.mkdirSync(path.join(wt, 'packages', 'a'), { recursive: true });
  link(path.join(nm, 'other'), path.join(wt, 'packages', 'a', 'node_modules'));
  const r = runCli(root, [wt]);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /링크 2개/);
  assert.match(r.out, /git worktree remove 완료/);
  assert.ok(!fs.existsSync(wt), 'worktree 폴더가 남았습니다');
  assert.ok(!sh(['worktree', 'list'], main).includes('feature-x'));
  mainIntact(nm);
});

test('--dry-run은 링크를 출력만 하고 아무것도 바꾸지 않는다', (t) => {
  const { root, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  const r = runCli(root, [wt, '--dry-run']);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /링크 1개/);
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink());
  mainIntact(nm);
});

test('커밋하지 않은 파일이 있으면 링크만 끊고 worktree는 남긴다. --delete-folder도 지우지 않는다', (t) => {
  const { root, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  fs.writeFileSync(path.join(wt, 'work.txt'), 'unsaved\n');
  const r = runCli(root, [wt, '--delete-folder']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(fs.existsSync(path.join(wt, 'work.txt')));
  assert.ok(!fs.existsSync(path.join(wt, 'node_modules')));
  mainIntact(nm);
});

test('git worktree remove가 멈추면 --delete-folder로 링크 없는 폴더만 지우고 prune한다', (t) => {
  const { root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  const prev = process.env.AI_TEAM_ROOT;
  process.env.AI_TEAM_ROOT = root;
  t.after(() => { if (prev === undefined) delete process.env.AI_TEAM_ROOT; else process.env.AI_TEAM_ROOT = prev; });
  const { removeWorktree } = require(SCRIPT);
  // timeout 1ms로 git worktree remove가 시간 초과로 실패한 상황을 만든다. prune은 같은 timeout을 쓰므로 따로 확인한다.
  const r = removeWorktree(wt, { deleteFolder: true, timeout: 1 });
  assert.match(r.log.join('\n'), /시간 초과/);
  assert.ok(!fs.existsSync(wt), r.log.join('\n'));
  sh(['worktree', 'prune'], main);
  assert.ok(!sh(['worktree', 'list'], main).includes('feature-x'));
  mainIntact(nm);
});

test('원래 저장소, worktrees 밖, worktrees 폴더 자체, 링크인 대상, 없는 경로는 거절하고 아무것도 지우지 않는다', (t) => {
  const { tmp, root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  const refused = (target, re) => {
    const r = runCli(root, [target]);
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /멈춤/);
    if (re) assert.match(r.out, re);
  };
  refused(main, /worktrees 폴더 안/);                         // 원래 저장소(worktrees 밖)
  refused(path.join(tmp, 'www'), /worktrees 폴더 안/);         // 다른 폴더
  refused(path.join(root, 'worktrees'), /worktrees 폴더 안/);  // worktrees 폴더 자체
  refused(path.join(root, 'worktrees', 'repo'), /브랜치/);     // 저장소 폴더 단계
  refused(path.join(root, 'worktrees', 'repo', 'none'), /폴더가 없습니다/);
  // worktrees 아래에 놓인 원래 저장소(.git 폴더)
  const fakeMain = path.join(root, 'worktrees', 'repo', 'clone');
  fs.mkdirSync(path.join(fakeMain, '.git'), { recursive: true });
  refused(fakeMain, /원래 저장소/);
  // worktrees 아래의 링크가 원래 저장소를 가리키는 경우
  const alias = path.join(root, 'worktrees', 'repo', 'alias');
  link(main, alias);
  refused(alias, /링크/);
  // .git 파일이 .git/worktrees/ 밖을 가리키는 경우
  const odd = path.join(root, 'worktrees', 'repo', 'odd');
  fs.mkdirSync(odd);
  fs.writeFileSync(path.join(odd, '.git'), `gitdir: ${path.join(main, '.git')}\n`);
  refused(odd, /gitdir/);
  // 알 수 없는 옵션
  assert.strictEqual(runCli(root, [wt, '--force']).code, 2);
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), '거절했는데 링크가 끊겼습니다');
  assert.ok(fs.existsSync(main) && fs.existsSync(path.join(main, '.git')));
  mainIntact(nm);
});

test('tidy.js runs는 링크가 있는 scratch를 압축하지도 지우지도 않는다', (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-rmwt-tidy-')));
  const nm = path.join(tmp, 'www', 'repo', 'node_modules');
  t.after(() => {
    try { for (const l of require(SCRIPT).findLinks(tmp)) { try { fs.rmdirSync(l); } catch { fs.unlinkSync(l); } } } catch { /* 이미 없다 */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(nm, 'pkg', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(nm, 'pkg', 'lib', 'deep.js'), 'x\n');
  fs.mkdirSync(path.join(nm, 'other'));
  fs.writeFileSync(path.join(nm, 'other', 'a.txt'), 'a\n');
  fs.mkdirSync(path.join(tmp, 'ledger', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ledger', 'archive', 'p.md'), '# p\n\n## AB-1 linked\n- 상태: 끝남\n\n## AB-2 plain\n- 상태: 끝남\n');
  const linked = path.join(tmp, 'runs', 'AB-1', 'scratch', 'wt');
  fs.mkdirSync(linked, { recursive: true });
  link(nm, path.join(linked, 'node_modules'));
  fs.mkdirSync(path.join(tmp, 'runs', 'AB-2', 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'runs', 'AB-2', 'scratch', 'log.txt'), 'x\n');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tidy.js'), 'runs', '--apply'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, AI_TEAM_ROOT: tmp } });
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /링크가 있어 건너뜀/, out);
  assert.ok(fs.lstatSync(path.join(linked, 'node_modules')).isSymbolicLink(), out);
  assert.ok(!fs.existsSync(path.join(tmp, 'runs', 'AB-1', 'scratch.zip')), out);
  // 링크가 없는 scratch는 지금처럼 압축하고 지운다.
  assert.ok(!fs.existsSync(path.join(tmp, 'runs', 'AB-2', 'scratch')), out);
  mainIntact(nm);
});

test('다른 worktree가 이 worktree의 node_modules를 링크로 쓰면 멈추고 아무것도 지우지 않는다', (t) => {
  const { root, main, wt } = setup(t);
  // wt는 실제 node_modules를 갖고, 두 번째 worktree가 그것을 정션으로 쓴다.
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'hub\n');
  const wt2 = path.join(root, 'worktrees', 'repo', 'feature-y');
  sh(['worktree', 'add', '-q', '-b', 'feature-y', wt2], main);
  link(path.join(wt, 'node_modules'), path.join(wt2, 'node_modules'));
  const r = runCli(root, [wt]);
  assert.strictEqual(r.code, 2, r.out);
  assert.match(r.out, /다른 worktree 1곳/);
  assert.match(r.out, /feature-y/);
  assert.strictEqual(fs.readFileSync(path.join(wt2, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'hub\n');
  // 링크를 쓰는 쪽(wt2)은 지울 수 있고, 지운 뒤에는 원본(wt)도 지울 수 있다.
  assert.strictEqual(runCli(root, [wt2]).code, 0);
  assert.strictEqual(fs.readFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'hub\n');
  assert.strictEqual(runCli(root, [wt]).code, 0);
  assert.ok(!fs.existsSync(wt));
});

// AP-63 수정 1차: --delete-folder는 git status로 확인한 뒤에만 폴더를 지운다.
test('잠긴 worktree에 커밋하지 않은 파일이 있으면 --delete-folder도 지우지 않는다', (t) => {
  const { root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  sh(['worktree', 'lock', wt], main);
  t.after(() => { try { sh(['worktree', 'unlock', wt], main); } catch { /* 이미 없다 */ } });
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'unsaved\n');
  const r = runCli(root, [wt, '--delete-folder']);
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /locked/);
  assert.match(r.out, /커밋하지 않은 변경/);
  assert.strictEqual(fs.readFileSync(path.join(wt, 'uncommitted.txt'), 'utf8'), 'unsaved\n');
  mainIntact(nm);
});

test('status.showUntrackedFiles=no 설정이어도 커밋하지 않은 파일을 찾아 지우지 않는다', (t) => {
  const { root, main, nm, wt } = setup(t);
  sh(['config', 'status.showUntrackedFiles', 'no'], main);
  sh(['worktree', 'lock', wt], main);
  t.after(() => { try { sh(['worktree', 'unlock', wt], main); } catch { /* 이미 없다 */ } });
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'unsaved\n');
  const r = runCli(root, [wt, '--delete-folder']);
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /커밋하지 않은 변경/);
  assert.strictEqual(fs.readFileSync(path.join(wt, 'uncommitted.txt'), 'utf8'), 'unsaved\n');
  mainIntact(nm);
});

function inProcess(t, root) {
  const prev = process.env.AI_TEAM_ROOT;
  process.env.AI_TEAM_ROOT = root;
  t.after(() => { if (prev === undefined) delete process.env.AI_TEAM_ROOT; else process.env.AI_TEAM_ROOT = prev; });
  return require(SCRIPT);
}

test('git worktree remove가 시간 초과로 실패하고 커밋하지 않은 파일이 있으면 --delete-folder도 지우지 않는다', (t) => {
  const { root, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'unsaved\n');
  const { removeWorktree } = inProcess(t, root);
  const r = removeWorktree(wt, { deleteFolder: true, timeout: 1 });
  assert.strictEqual(r.ok, false, r.log.join('\n'));
  assert.match(r.log.join('\n'), /커밋하지 않은 변경/);
  assert.strictEqual(fs.readFileSync(path.join(wt, 'uncommitted.txt'), 'utf8'), 'unsaved\n');
  mainIntact(nm);
});

test('git status가 실패하거나 시간 초과면 --delete-folder도 지우지 않는다', (t) => {
  const { root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  const { removeWorktree } = inProcess(t, root);
  // 1) status 시간 초과(바뀐 파일은 없다)
  let r = removeWorktree(wt, { deleteFolder: true, timeout: 1, statusTimeout: 1 });
  assert.strictEqual(r.ok, false, r.log.join('\n'));
  assert.match(r.log.join('\n'), /git status/);
  assert.ok(fs.existsSync(path.join(wt, 'package.json')), r.log.join('\n'));
  // 2) status 실패: 잠근 뒤 worktree의 HEAD를 망가뜨린다
  sh(['worktree', 'lock', wt], main);
  t.after(() => { try { sh(['worktree', 'unlock', wt], main); } catch { /* 이미 없다 */ } });
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'feature-x', 'HEAD'), 'garbage\n');
  r = removeWorktree(wt, { deleteFolder: true });
  assert.strictEqual(r.ok, false, r.log.join('\n'));
  assert.match(r.log.join('\n'), /git status/);
  assert.ok(fs.existsSync(path.join(wt, 'package.json')), r.log.join('\n'));
  mainIntact(nm);
});

// AP-63 수정 1차: 다른 worktree의 깊은 곳 링크와 이름에 /가 있는 브랜치의 worktree도 찾는다.
test('브랜치 이름에 /가 있는 worktree나 깊은 곳의 링크가 이 worktree를 가리키면 멈춘다', (t) => {
  const { root, main, wt } = setup(t);
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'hub\n');
  // feat/y: worktrees/repo/feat/y
  const wtSlash = path.join(root, 'worktrees', 'repo', 'feat', 'y');
  sh(['worktree', 'add', '-q', '-b', 'feat/y', wtSlash], main);
  link(path.join(wt, 'node_modules'), path.join(wtSlash, 'node_modules'));
  let r = runCli(root, [wt]);
  assert.strictEqual(r.code, 2, r.out);
  assert.match(r.out, /다른 worktree 1곳/);
  assert.strictEqual(runCli(root, [wtSlash]).code, 0);
  // packages/x/node_modules: 다른 worktree 깊은 곳의 링크
  const wt2 = path.join(root, 'worktrees', 'repo', 'feature-z');
  sh(['worktree', 'add', '-q', '-b', 'feature-z', wt2], main);
  fs.mkdirSync(path.join(wt2, 'packages', 'x'), { recursive: true });
  link(path.join(wt, 'node_modules'), path.join(wt2, 'packages', 'x', 'node_modules'));
  r = runCli(root, [wt]);
  assert.strictEqual(r.code, 2, r.out);
  assert.match(r.out, /packages/);
  assert.strictEqual(fs.readFileSync(path.join(wt2, 'packages', 'x', 'node_modules', 'pkg', 'index.js'), 'utf8'), 'hub\n');
  assert.ok(fs.existsSync(wt));
});

test('다른 worktree를 끝까지 훑지 못하면 멈추고 아무것도 지우지 않는다', (t) => {
  const { root, main, nm, wt } = setup(t);
  link(nm, path.join(wt, 'node_modules'));
  const wt2 = path.join(root, 'worktrees', 'repo', 'feature-z');
  sh(['worktree', 'add', '-q', '-b', 'feature-z', wt2], main);
  const { removeWorktree, Refuse } = inProcess(t, root);
  // 1) 항목 수 예산을 넘음
  assert.throws(() => removeWorktree(wt, { scanLimit: 1 }), e => e instanceof Refuse && /끝까지 훑지 못했습니다/.test(e.message));
  // 2) 읽지 못하는 폴더
  const orig = fs.readdirSync;
  fs.readdirSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(wt2)) { const e = new Error('EACCES: denied'); e.code = 'EACCES'; throw e; }
    return orig.call(this, p, ...rest);
  };
  try {
    assert.throws(() => removeWorktree(wt), e => e instanceof Refuse && /끝까지 훑지 못했습니다/.test(e.message));
  } finally { fs.readdirSync = orig; }
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink());
  assert.ok(fs.existsSync(wt));
  mainIntact(nm);
});

// AP-63 수정 2차 (실제 사고와 대조)
// 실제로 있었던 사고와 같은 모양: 최상위 node_modules는 실제 폴더이고, 그 안에 원래 저장소의 node_modules로 가는 정션이 있다.
test('실제 node_modules 폴더 안의 정션도 끊고 지운다. 가짜 main의 node_modules는 그대로다', (t) => {
  const { root, main, nm, wt } = setup(t);
  fs.mkdirSync(path.join(wt, 'node_modules', '@scope'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules', 'own.js'), 'x\n');
  link(nm, path.join(wt, 'node_modules', '@scope', 'shared'));
  const r = runCli(root, [wt]);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /링크 1개/);
  assert.ok(!fs.existsSync(wt), 'worktree 폴더가 남았습니다');
  assert.ok(!sh(['worktree', 'list'], main).includes('feature-x'));
  mainIntact(nm);
});

// 실제 삭제 결과: worktree를 지우다 멈추면 .git 파일이 먼저 지워질 수 있다. 그러면 git status가 위 폴더의 저장소를 읽는다.
test('.git 파일이 없어진 worktree는 위 저장소가 깨끗해도 --delete-folder가 지우지 않는다', (t) => {
  const { root, nm, wt } = setup(t);
  // ai-team처럼 ROOT를 깨끗한 저장소로 만든다. worktrees/는 git이 무시한다.
  sh(['init', '-q', '-b', 'main'], root);
  fs.writeFileSync(path.join(root, '.gitignore'), 'worktrees/\n');
  sh(['add', '.gitignore'], root);
  sh(['commit', '-q', '-m', 'init'], root);
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'unsaved\n');
  const { checkTarget, checkClean } = inProcess(t, root);
  const { dir, gitdir } = checkTarget(wt);
  fs.unlinkSync(path.join(wt, '.git'));
  // 위험한 상황인지 먼저 확인한다: 이 폴더의 git status는 ROOT 저장소를 읽고 아무것도 출력하지 않는다.
  assert.strictEqual(sh(['status', '--porcelain', '--untracked-files=all'], wt), '');
  const c = checkClean(dir, gitdir);
  assert.strictEqual(c.ok, false, c.log.join('\n'));
  assert.match(c.log.join('\n'), /\.git 파일이 없거나 바뀌었습니다/);
  assert.strictEqual(fs.readFileSync(path.join(wt, 'uncommitted.txt'), 'utf8'), 'unsaved\n');
  mainIntact(nm);
});

// AP-83: ai-team은 worktrees/를 원래 저장소(ROOT) 안에 둔다. 그 구조를 임시 폴더에 만든다.
// ROOT가 원래 저장소이고, worktrees/는 git이 무시하며, ROOT/worktrees/root/<브랜치>가 linked worktree다.
function setupNested(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-rmwt-nested-')));
  t.after(() => {
    try { for (const l of require(SCRIPT).findLinks(tmp)) { try { fs.rmdirSync(l); } catch { fs.unlinkSync(l); } } } catch { /* 이미 없다 */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root);
  sh(['init', '-q', '-b', 'main'], root);
  fs.writeFileSync(path.join(root, '.gitignore'), 'worktrees/\nnode_modules/\n');
  fs.writeFileSync(path.join(root, 'keep.txt'), 'keep\n');
  sh(['add', '.gitignore', 'keep.txt'], root);
  sh(['commit', '-q', '-m', 'init'], root);
  const nm = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(nm, 'pkg', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(nm, 'pkg', 'lib', 'deep.js'), 'x\n');
  fs.mkdirSync(path.join(nm, 'other'));
  fs.writeFileSync(path.join(nm, 'other', 'a.txt'), 'a\n');
  const wt = path.join(root, 'worktrees', 'root', 'feature-n');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  sh(['worktree', 'add', '-q', '-b', 'feature-n', wt], root);
  return { tmp, root, nm, wt };
}

test('원래 저장소 안의 등록된 linked worktree는 정션을 끊고 지운다. 정션 대상은 그대로다', (t) => {
  const { root, nm, wt } = setupNested(t);
  link(nm, path.join(wt, 'node_modules'));
  const r = runCli(root, [wt]);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /링크 1개/);
  assert.match(r.out, /끊음: .*node_modules/);
  assert.match(r.out, /git worktree remove 완료/);
  assert.ok(!fs.existsSync(wt), 'worktree 폴더가 남았습니다');
  assert.ok(!sh(['worktree', 'list'], root).includes('feature-n'));
  assert.strictEqual(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'keep\n');
  mainIntact(nm);
});

test('원래 저장소 안의 등록되지 않은 폴더와 원래 저장소 자체는 거절하고 아무것도 지우지 않는다', (t) => {
  const { root, nm, wt } = setupNested(t);
  link(nm, path.join(wt, 'node_modules'));
  const refused = (target, re) => {
    const r = runCli(root, [target]);
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /멈춤/);
    if (re) assert.match(r.out, re);
    assert.ok(fs.existsSync(target), `거절했는데 지워졌습니다: ${target}`);
  };
  // 원래 저장소 자체: worktrees 밖이라 먼저 거절된다.
  refused(root, /worktrees 폴더 안/);
  // .git 없는 일반 폴더
  const plain = path.join(root, 'worktrees', 'root', 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'a.txt'), 'a\n');
  refused(plain, /\.git이 없습니다/);
  // 가짜 .git 파일로 등록된 worktree처럼 꾸민 폴더: 형식은 맞지만 git worktree list에 없다.
  const fake = path.join(root, 'worktrees', 'root', 'fake');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(fake, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'fake')}\n`);
  refused(fake, /git worktree list에 linked worktree로 없습니다/);
  // 등록된 worktree의 gitdir을 빌려 쓰는 다른 폴더: 등록 목록과 역방향 gitdir 모두 다른 폴더를 가리킨다.
  const borrow = path.join(root, 'worktrees', 'root', 'borrow');
  fs.mkdirSync(borrow);
  fs.writeFileSync(path.join(borrow, '.git'), fs.readFileSync(path.join(wt, '.git')));
  refused(borrow, /git worktree list에 linked worktree로 없습니다/);
  // checkTarget 단위: ROOT 아래 원래 저장소 자체를 worktrees/로 본 경우도 main checkout으로 거절한다.
  const { checkTarget, Refuse } = inProcess(t, root);
  assert.throws(() => checkTarget(path.join(root, 'worktrees', 'root', 'fake')), e => e instanceof Refuse);
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), '거절했는데 링크가 끊겼습니다');
  assert.ok(sh(['worktree', 'list'], root).includes('feature-n'));
  mainIntact(nm);
});

// AP-88: AI_TEAM_ROOT 없이 실행하면 스크립트 위치에서 git rev-parse --git-common-dir로 원래 저장소 루트를 찾는다.
// 가짜 ai-team 루트(root)를 git 저장소로 만들고 platform/remove-worktree.js 복사본을 커밋한 뒤,
// root/worktrees/ai-team/task에 그 저장소의 task worktree를 만든다. 지울 대상은 다른 저장소(www/repo)의 worktree다.
function setupRepoRoot(t) {
  const s = setup(t);
  fs.writeFileSync(path.join(s.root, '.gitignore'), 'worktrees/\n');
  fs.mkdirSync(path.join(s.root, 'platform'));
  fs.copyFileSync(SCRIPT, path.join(s.root, 'platform', 'remove-worktree.js'));
  sh(['init', '-q', '-b', 'main'], s.root);
  sh(['add', '.gitignore', 'platform/remove-worktree.js'], s.root);
  sh(['commit', '-q', '-m', 'init'], s.root);
  const task = path.join(s.root, 'worktrees', 'ai-team', 'task');
  sh(['worktree', 'add', '-q', '-b', 'task', task], s.root);
  link(s.nm, path.join(s.wt, 'node_modules'));
  return { ...s, task, mainCopy: path.join(s.root, 'platform', 'remove-worktree.js'), taskCopy: path.join(task, 'platform', 'remove-worktree.js') };
}

function runCopy(script, args, rootEnv) {
  const env = { ...process.env };
  delete env.AI_TEAM_ROOT;
  if (rootEnv) env.AI_TEAM_ROOT = rootEnv;
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, env });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('AP-88: AI_TEAM_ROOT 없이 메인 checkout의 복사본을 실행해도 루트를 찾아 worktree를 지운다', (t) => {
  const { main, nm, wt, mainCopy } = setupRepoRoot(t);
  const r = runCopy(mainCopy, [wt]);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /git worktree remove 완료/);
  assert.ok(!fs.existsSync(wt), 'worktree 폴더가 남았습니다');
  assert.ok(!sh(['worktree', 'list'], main).includes('feature-x'));
  mainIntact(nm);
});

test('AP-88: AI_TEAM_ROOT 없이 task worktree 안의 복사본을 실행해도 원래 저장소 루트를 찾는다', (t) => {
  const { main, nm, wt, task, taskCopy } = setupRepoRoot(t);
  // 예전 방식(스크립트 위 폴더)이면 루트가 task worktree가 되고, 그 아래에 worktrees/가 없어 멈춘다.
  assert.ok(!fs.existsSync(path.join(task, 'worktrees')));
  const r = runCopy(taskCopy, [wt]);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /git worktree remove 완료/);
  assert.ok(!fs.existsSync(wt), 'worktree 폴더가 남았습니다');
  assert.ok(!sh(['worktree', 'list'], main).includes('feature-x'));
  assert.ok(fs.existsSync(taskCopy), 'task worktree가 지워졌습니다');
  mainIntact(nm);
});

test('AP-88: AI_TEAM_ROOT가 있으면 git으로 찾은 루트보다 먼저 쓴다', (t) => {
  const { tmp, root, nm, wt, taskCopy } = setupRepoRoot(t);
  const other = path.join(tmp, 'other');
  fs.mkdirSync(path.join(other, 'worktrees'), { recursive: true });
  const r = runCopy(taskCopy, [wt], other);
  assert.strictEqual(r.code, 2, r.out);
  assert.match(r.out, /worktrees 폴더 안의 worktree가 아닙니다/);
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), '거절했는데 링크가 끊겼습니다');
  // 같은 대상도 AI_TEAM_ROOT를 원래 루트로 주면 지운다.
  const ok = runCopy(taskCopy, [wt], root);
  assert.strictEqual(ok.code, 0, ok.out);
  assert.ok(!fs.existsSync(wt));
  mainIntact(nm);
});

test('AP-88: task worktree의 복사본도 원래 저장소, worktrees 밖, worktrees 폴더 자체는 거절한다', (t) => {
  const { tmp, root, main, nm, wt, task, taskCopy } = setupRepoRoot(t);
  const refused = (target, re) => {
    const r = runCopy(taskCopy, [target]);
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /멈춤/);
    if (re) assert.match(r.out, re);
    assert.ok(fs.existsSync(target), `거절했는데 지워졌습니다: ${target}`);
  };
  refused(root, /worktrees 폴더 안/);                         // ai-team 원래 저장소(main checkout) 자체
  refused(main, /worktrees 폴더 안/);                         // 다른 저장소의 원래 저장소(worktrees 밖)
  refused(path.join(tmp, 'www'), /worktrees 폴더 안/);         // worktrees 밖의 다른 폴더
  refused(path.join(root, 'worktrees'), /worktrees 폴더 안/);  // worktrees 폴더 자체
  refused(path.join(root, 'worktrees', 'ai-team'), /브랜치/);  // 저장소 폴더 단계
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), '거절했는데 링크가 끊겼습니다');
  assert.ok(fs.existsSync(path.join(root, '.git')) && fs.existsSync(taskCopy) && fs.existsSync(task));
  mainIntact(nm);
});
