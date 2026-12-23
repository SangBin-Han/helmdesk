// AP-72 (D288): bump-version.js의 버전 계산, CHANGELOG 항목, 멈춤 조건, 다시 실행했을 때의 결과와
// version.js가 "## [X.Y.Z] - 날짜" 제목을 읽는지 시험한다.
// 실행: node --test platform/test/bump-version.test.js
// 시험이 만든 임시 git 저장소(가짜 origin 포함)에서만 동작한다. 실제 저장소에는 실행하지 않는다.
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..');
const bv = require(path.join(SRC, 'bump-version.js'));

const BASE_LOG = '# 변경 기록\n\n소개 글\n\n## [0.1.0] - 2026-12-17\n\n### Added\n- 처음 (AP-72, #14)\n';

function sh(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

function commit(dir, subject, body) {
  fs.appendFileSync(path.join(dir, 'work.txt'), subject + '\n');
  sh(dir, ['add', 'work.txt']);
  sh(dir, ['commit', '-q', '-m', subject, ...(body ? ['-m', body] : [])]);
}

// 가짜 origin(bare)과 작업 저장소를 만든다. 작업 저장소에 bump-version.js를 복사해 그 저장소를 대상으로 실행한다.
function setup(t, { email = 'me@example.com', changelog = BASE_LOG } = {}) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-bump-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origin = path.join(tmp, 'origin.git');
  const dir = path.join(tmp, 'repo');
  sh(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
  sh(tmp, ['init', '-q', '-b', 'main', dir]);
  sh(dir, ['config', 'user.name', 't']);
  if (email) sh(dir, ['config', 'user.email', email]);
  fs.mkdirSync(path.join(dir, 'platform'));
  for (const f of ['bump-version.js', 'version-rule.js']) fs.copyFileSync(path.join(SRC, f), path.join(dir, 'platform', f));
  if (changelog !== null) fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
  fs.writeFileSync(path.join(dir, 'work.txt'), '');
  sh(dir, ['add', '.']);
  sh(dir, ['commit', '-q', '-m', 'init']);
  sh(dir, ['remote', 'add', 'origin', origin]);
  sh(dir, ['push', '-q', 'origin', 'main']);
  sh(dir, ['fetch', '-q', 'origin']);
  sh(dir, ['checkout', '-q', '-b', 'feature']);
  return dir;
}

function run(dir, args) {
  const r = spawnSync(process.execPath, [path.join(dir, 'platform', 'bump-version.js'), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: r.stdout + r.stderr };
}

// stdout과 stderr를 나눠 받는다(AP-121).
function runSplit(dir, args, { node = [], env = process.env } = {}) {
  const r = spawnSync(process.execPath, [...node, path.join(dir, 'platform', 'bump-version.js'), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, env });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const read = dir => fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');

test('커밋 종류별 올리는 자리: feat는 MINOR, fix와 그 밖은 PATCH, 가장 큰 자리 하나', () => {
  const p = (s, b) => bv.parseCommit(s, b);
  assert.strictEqual(bv.bumpLevel([p('fix(AP-1): a')], [0, 1, 0]), 'patch');
  assert.strictEqual(bv.bumpLevel([p('docs: a'), p('retro(AP-2): b')], [0, 1, 0]), 'patch');
  assert.strictEqual(bv.bumpLevel([p('fix: a'), p('feat(AP-3): b'), p('test: c')], [0, 1, 0]), 'minor');
  assert.strictEqual(bv.bumpLevel([p('그냥 고침')], [0, 1, 0]), 'patch');
  assert.strictEqual(bv.nextVersion([0, 1, 0], 'patch'), '0.1.1');
  assert.strictEqual(bv.nextVersion([0, 1, 3], 'minor'), '0.2.0');
  assert.strictEqual(bv.nextVersion([1, 2, 3], 'major'), '2.0.0');
});

test('BREAKING CHANGE와 "!"는 1.0 전에는 MINOR, 1.0 뒤에는 MAJOR', () => {
  const body = bv.parseCommit('fix(AP-4): a', 'BREAKING CHANGE: 형식이 바뀐다');
  const bang = bv.parseCommit('feat(AP-5)!: b');
  assert.ok(body.breaking && bang.breaking);
  assert.strictEqual(bv.bumpLevel([body], [0, 3, 1]), 'minor');
  assert.strictEqual(bv.bumpLevel([bang], [0, 3, 1]), 'minor');
  assert.strictEqual(bv.bumpLevel([body], [1, 0, 0]), 'major');
  assert.strictEqual(bv.bumpLevel([bv.parseCommit('feat: c'), bang], [2, 0, 0]), 'major');
});

test('merge 커밋과 chore(release) 커밋은 건너뛴다', () => {
  assert.strictEqual(bv.parseCommit("Merge remote-tracking branch 'origin/main' into x"), null);
  assert.strictEqual(bv.parseCommit('chore(release): 0.2.0'), null);
  assert.deepStrictEqual(bv.parseCommit('fix(AP-73): /api/doc가 키를 숨긴다'),
    { type: 'fix', task: 'AP-73', text: '/api/doc가 키를 숨긴다', breaking: false, section: 'Fixed' });
});

test('CHANGELOG 항목: 절, 작업 번호와 PR 번호, BREAKING 표시, 위치와 CRLF 보존', () => {
  const commits = [bv.parseCommit('feat(AP-6): 새 기능'), bv.parseCommit('fix: 고침'), bv.parseCommit('docs(AP-6)!: 문서', '')];
  const lines = bv.entryLines(commits, 21);
  assert.deepStrictEqual(lines, ['### Added', '- 새 기능 (AP-6, #21)', '', '### Changed', '- **BREAKING** 문서 (AP-6, #21)', '', '### Fixed', '- 고침 (#21)']);
  const out = bv.buildChangelog(BASE_LOG, '0.2.0', '2026-12-18', lines);
  assert.ok(out.startsWith('# 변경 기록\n\n소개 글\n\n## [0.2.0] - 2026-12-18\n\n### Added\n'));
  assert.ok(out.endsWith('## [0.1.0] - 2026-12-17\n\n### Added\n- 처음 (AP-72, #14)\n'));
  const crlf = bv.buildChangelog(BASE_LOG.replace(/\n/g, '\r\n'), '0.2.0', '2026-12-18', lines);
  assert.ok(!/[^\r]\n/.test(crlf), 'CRLF 파일은 CRLF로 남는다');
  // [Unreleased] 절은 버전 제목으로 보지 않는다.
  const unrel = bv.buildChangelog('# x\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-17\n', '0.1.1', '2026-12-18', ['### Changed', '- a (#2)']);
  assert.ok(unrel.indexOf('## [Unreleased]') < unrel.indexOf('## [0.1.1]'));
});

test('출력만: --apply가 없으면 파일과 커밋을 바꾸지 않는다', t => {
  const dir = setup(t);
  commit(dir, 'feat(AP-7): 새 화면');
  const head = sh(dir, ['rev-parse', 'HEAD']);
  const r = run(dir, ['--pr', '15', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /새 버전: 0\.2\.0/);
  assert.match(r.out, /- 새 화면 \(AP-7, #15\)/);
  assert.strictEqual(read(dir), BASE_LOG);
  assert.strictEqual(sh(dir, ['rev-parse', 'HEAD']), head);
});

test('--apply: CHANGELOG.md만 담은 chore(release) 커밋을 개인 이메일로 만든다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-8): 고침');
  sh(dir, ['merge', '-q', '--no-ff', 'main', '-m', "Merge remote-tracking branch 'origin/main' into feature"]);
  const r = run(dir, ['--pr', '16', '--apply', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(sh(dir, ['log', '-1', '--format=%s|%ae']), 'chore(release): 0.1.1|me@example.com');
  assert.strictEqual(sh(dir, ['show', '--name-only', '--format=', 'HEAD']), 'CHANGELOG.md');
  assert.ok(read(dir).includes('## [0.1.1] - 2026-12-18\n\n### Fixed\n- 고침 (AP-8, #16)\n\n## [0.1.0]'));
  assert.match(r.out, /git push origin feature/);
  assert.match(r.out, /git tag 0\.1\.1 <병합 커밋>/);
});

test('다시 실행: 같은 결과면 "이미 했음"으로 끝나고 커밋을 더하지 않는다(다음 날짜여도)', t => {
  const dir = setup(t);
  commit(dir, 'feat(AP-9): 기능');
  assert.strictEqual(run(dir, ['--pr', '17', '--apply', '--date', '2026-12-18']).status, 0);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  const first = read(dir);
  const again = run(dir, ['--pr', '17', '--apply']);
  assert.strictEqual(again.status, 0, again.out);
  assert.match(again.out, /이미 했음/);
  assert.strictEqual(sh(dir, ['rev-parse', 'HEAD']), head);
  assert.strictEqual(read(dir), first);
  // autocrlf checkout처럼 작업 파일만 CRLF여도 같은 내용으로 본다.
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), first.replace(/\n/g, '\r\n'));
  assert.match(run(dir, ['--pr', '17', '--apply']).out, /이미 했음/);
});

test('main이 바뀐 뒤 다시 실행하면 main의 CHANGELOG에 항목을 다시 만든다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-10): 내 고침');
  assert.strictEqual(run(dir, ['--pr', '18', '--apply', '--date', '2026-12-18']).status, 0);
  // 다른 PR이 먼저 0.1.1로 병합됐다.
  const other = BASE_LOG.replace('## [0.1.0]', '## [0.1.1] - 2026-12-18\n\n### Fixed\n- 남의 고침 (AP-11, #19)\n\n## [0.1.0]');
  sh(dir, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), other);
  sh(dir, ['commit', '-q', '-am', 'chore(release): 0.1.1']);
  sh(dir, ['push', '-q', 'origin', 'main']);
  sh(dir, ['fetch', '-q', 'origin']);
  sh(dir, ['checkout', '-q', 'feature']);
  // 워커는 main 쪽 CHANGELOG를 받고 병합한다(plan 3절).
  spawnSync('git', ['merge', '-q', 'main', '-m', "Merge remote-tracking branch 'origin/main' into feature"], { cwd: dir, encoding: 'utf8' });
  sh(dir, ['checkout', 'main', '--', 'CHANGELOG.md']);
  sh(dir, ['commit', '-q', '--no-edit']);
  const r = run(dir, ['--pr', '18', '--apply', '--date', '2026-12-19']);
  assert.strictEqual(r.status, 0, r.out);
  const log = read(dir);
  assert.ok(log.includes('## [0.1.2] - 2026-12-19\n\n### Fixed\n- 내 고침 (AP-10, #18)\n\n## [0.1.1] - 2026-12-18'), log);
  assert.ok(!log.includes('## [0.1.1] - 2026-12-18\n\n### Fixed\n- 내 고침'));
});

// AP-105: main에 CHANGELOG를 올리고(필요하면 태그도 달고) origin에 push한 뒤 feature로 돌아온다.
function landOnMain(dir, changelog, tag) {
  sh(dir, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
  sh(dir, ['commit', '-q', '--allow-empty', '-am', 'main 변경']);
  if (tag) sh(dir, ['tag', tag]);
  sh(dir, ['push', '-q', 'origin', 'main']);
  sh(dir, ['fetch', '-q', 'origin']);
  sh(dir, ['checkout', '-q', 'feature']);
}

test('highestVersion: 모든 제목과 태그 중 가장 높은 버전, 출처, 버전이 아닌 태그는 건너뛴다', () => {
  const log = '# x\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-18\n\n## [0.3.0] - 2026-12-17\n\n## [0.10.0] - 2026-12-16\n';
  assert.deepStrictEqual(bv.highestVersion(log), { version: [0, 10, 0], from: 'CHANGELOG.md 제목' });
  assert.deepStrictEqual(bv.highestVersion(log, ['0.9.9', 'v1.0.0', 'release-2', '2.0', '']), { version: [1, 0, 0], from: '태그 v1.0.0' });
  assert.deepStrictEqual(bv.highestVersion(log, ['0.10.0']).from, 'CHANGELOG.md 제목');
  assert.strictEqual(bv.highestVersion('# x\n', ['9.9.9']), null);
});

test('순서가 뒤섞인 CHANGELOG: 맨 위가 아니라 가장 높은 제목 위로 올리고 새 항목은 맨 위에 둔다', t => {
  const mixed = '# 변경 기록\n\n## [0.2.0] - 2026-12-18\n\n- 나중에 끼어든 항목\n\n## [0.3.0] - 2026-12-18\n\n- 더 높은 항목\n\n## [0.1.0] - 2026-12-17\n';
  const dir = setup(t, { changelog: mixed });
  commit(dir, 'fix(AP-105): 고침');
  const r = run(dir, ['--pr', '50', '--apply', '--date', '2026-12-19']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /새 버전: 0\.3\.1/);
  assert.ok(read(dir).startsWith('# 변경 기록\n\n## [0.3.1] - 2026-12-19\n\n### Fixed\n- 고침 (AP-105, #50)\n\n## [0.2.0]'), read(dir));
});

test('CHANGELOG 맨 위보다 새 태그가 있으면 그 태그 위로 올린다', t => {
  const dir = setup(t);
  landOnMain(dir, BASE_LOG, '0.5.0');
  commit(dir, 'fix(AP-105): 고침');
  const r = run(dir, ['--pr', '51', '--date', '2026-12-19']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /태그 0\.5\.0\): 0\.5\.0 {2}새 버전: 0\.5\.1/);
  // feat는 태그 기준으로 MINOR를 올린다.
  commit(dir, 'feat(AP-105): 기능');
  assert.match(run(dir, ['--pr', '51']).out, /새 버전: 0\.6\.0/);
});

test('두 PR 브랜치가 각자 버전을 정해도 먼저 병합된 쪽보다 높은 버전을 고른다', t => {
  const dir = setup(t);
  // B(feature)는 PR을 열 때 0.1.1을 정해 두었다.
  commit(dir, 'fix(AP-105): B 고침');
  assert.match(run(dir, ['--pr', '61', '--apply', '--date', '2026-12-18']).out, /커밋함: chore\(release\): 0\.1\.1/);
  // A는 같은 기준에서 갈라져 0.2.0을 정했고 먼저 병합됐다(태그 0.2.0).
  const aLog = BASE_LOG.replace('## [0.1.0]', '## [0.2.0] - 2026-12-18\n\n### Added\n- A 기능 (AP-104, #60)\n\n## [0.1.0]');
  landOnMain(dir, aLog, '0.2.0');
  // origin/main을 받았지만 아직 병합하지 않은 B
  let r = run(dir, ['--pr', '61', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /새 버전: 0\.2\.1/);
  // origin/main을 병합하고(CHANGELOG는 main 쪽) 다시 실행한 B
  spawnSync('git', ['merge', '-q', 'main', '-m', "Merge remote-tracking branch 'origin/main' into feature"], { cwd: dir, encoding: 'utf8' });
  sh(dir, ['checkout', 'main', '--', 'CHANGELOG.md']);
  sh(dir, ['commit', '-q', '--no-edit']);
  r = run(dir, ['--pr', '61', '--apply', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.strictEqual(sh(dir, ['log', '-1', '--format=%s']), 'chore(release): 0.2.1');
  const log = read(dir);
  assert.ok(log.includes('## [0.2.1] - 2026-12-18\n\n### Fixed\n- B 고침 (AP-105, #61)\n\n## [0.2.0] - 2026-12-18'), log);
  assert.ok(!log.includes('## [0.1.1]'), 'B가 먼저 정한 0.1.1은 남지 않는다');
});

// AP-111: 병합 직전에 main이 움직였는데 병합하지 않은 브랜치에서는 버전을 올리지 않는다.
test('--apply: origin/main이 HEAD의 조상이 아니면 멈추고, 출력만 할 때는 주의를 보인다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-111): 내 고침');
  const aLog = BASE_LOG.replace('## [0.1.0]', '## [0.1.1] - 2026-12-18\n\n### Fixed\n- 남의 고침 (AP-110, #51)\n\n## [0.1.0]');
  landOnMain(dir, aLog, '0.1.1');
  const head = sh(dir, ['rev-parse', 'HEAD']);
  let r = run(dir, ['--pr', '52', '--apply', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /멈춤: origin\/main가 HEAD의 조상이 아닙니다\. 이 브랜치는 최신 main을 병합하지 않았습니다/);
  assert.strictEqual(sh(dir, ['rev-parse', 'HEAD']), head, '커밋을 더하지 않는다');
  assert.strictEqual(read(dir), BASE_LOG, 'CHANGELOG.md를 바꾸지 않는다');
  // 출력만 할 때는 멈추지 않고 주의를 보인다.
  r = run(dir, ['--pr', '52', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /주의: origin\/main가 HEAD의 조상이 아닙니다/);
  // origin/main을 병합하면 --apply가 동작하고 주의가 없다.
  sh(dir, ['merge', '-q', 'origin/main', '-m', "Merge remote-tracking branch 'origin/main' into feature"]);
  r = run(dir, ['--pr', '52', '--apply', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 0, r.out);
  assert.ok(!/주의:/.test(r.out), r.out);
  assert.strictEqual(sh(dir, ['log', '-1', '--format=%s']), 'chore(release): 0.1.2');
});

test('--apply: 이미 버전 커밋을 한 브랜치도 그 뒤 main이 움직였으면 멈춘다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-111): 고침');
  assert.strictEqual(run(dir, ['--pr', '53', '--apply', '--date', '2026-12-18']).status, 0);
  landOnMain(dir, BASE_LOG.replace('## [0.1.0]', '## [0.1.1] - 2026-12-18\n\n- 남의 것 (#54)\n\n## [0.1.0]'), '0.1.1');
  const r = run(dir, ['--pr', '53', '--apply', '--date', '2026-12-18']);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /최신 main을 병합하지 않았습니다/);
  assert.ok(!/이미 했음/.test(r.out), r.out);
});

test('멈춤: main에서 실행, 개인 이메일 없음, 커밋 없음, --pr 없음, 커밋하지 않은 수정', t => {
  const dir = setup(t);
  sh(dir, ['checkout', '-q', 'main']);
  let r = run(dir, ['--pr', '1', '--apply']);
  assert.strictEqual(r.status, 1);
  assert.match(r.out, /main입니다/);
  sh(dir, ['checkout', '-q', 'feature']);
  r = run(dir, ['--pr', '1', '--apply']);
  assert.strictEqual(r.status, 1);
  assert.match(r.out, /버전을 올릴 커밋이 없습니다/);
  assert.match(run(dir, ['--apply']).out, /--pr <번호>가 필요합니다/);
  commit(dir, 'fix: a');
  fs.appendFileSync(path.join(dir, 'CHANGELOG.md'), '손으로 고침\n');
  r = run(dir, ['--pr', '1', '--apply']);
  assert.strictEqual(r.status, 1);
  assert.match(r.out, /커밋하지 않은 수정/);

  const noMail = setup(t, { email: '' });
  commit(noMail, 'fix: b');
  // 시험 기기의 전역 user.email은 무시하고 저장소 설정만 본다.
  r = run(noMail, ['--pr', '1']);
  assert.strictEqual(r.status, 1);
  assert.match(r.out, /user\.email이 비어 있습니다/);
});

test('version.js가 "## [X.Y.Z] - 날짜" 제목을 읽고 [Unreleased]는 건너뛴다', t => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-ver-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'platform'));
  for (const f of ['version.js', 'version-rule.js', 'run-child.js']) fs.copyFileSync(path.join(SRC, f), path.join(tmp, 'platform', f));
  // AP-66이 versionInfo를 runningInfo(dir)로 바꿨다. 버전은 dir의 CHANGELOG.md에서 읽는다.
  const { runningInfo } = require(path.join(tmp, 'platform', 'version.js'));
  const versionInfo = () => runningInfo(tmp);
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# 변경 기록\n\n## [Unreleased]\n\n## [0.3.1] - 2026-12-20\n\n## [0.3.0] - 2026-12-19\n');
  assert.strictEqual(versionInfo().version, '0.3.1');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# 변경 기록\n\n## 1.2.3\n');
  assert.strictEqual(versionInfo().version, '1.2.3');
  // AP-108: 맨 위가 아니라 가장 높은 제목을 읽는다(git이 없는 폴더라 태그는 보지 않는다).
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# 변경 기록\n\n## [0.3.0] - 2026-12-19\n\n## [0.4.1] - 2026-12-18\n\n## [0.4.0] - 2026-12-18\n');
  assert.strictEqual(versionInfo().version, '0.4.1');
});

// AP-108: version.js, release.js, bump-version.js가 같은 규칙(version-rule.js)을 쓴다.
test('세 스크립트가 version-rule.js 하나를 쓰고 자기 정규식을 두지 않는다', () => {
  const src = f => fs.readFileSync(path.join(SRC, f), 'utf8');
  for (const f of ['bump-version.js', 'version.js', 'release.js']) {
    assert.match(src(f), /require\('\.\/version-rule'\)/, f);
    assert.ok(!src(f).includes(String.raw`\[?v?(\d+`), `${f}에 버전 정규식이 따로 있다`);
  }
  assert.strictEqual(bv.highestVersion, require(path.join(SRC, 'version-rule.js')).highestVersion);
  // release.js는 HEAD에 들어 있는 태그만 넘긴다.
  assert.match(src('release.js'), /versionString\(changelog, mergedTags\(ROOT, head\)\)/);
});

// version.js를 git 저장소에서 시험한다. 태그는 그 커밋에 들어 있는 것만 센다.
function verRepo(t, changelog) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-vertag-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  sh(tmp, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(tmp, 'platform'));
  for (const f of ['version.js', 'version-rule.js', 'run-child.js']) fs.copyFileSync(path.join(SRC, f), path.join(tmp, 'platform', f));
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), changelog);
  sh(tmp, ['add', '.']);
  sh(tmp, ['commit', '-q', '-m', 'init']);
  return tmp;
}

test('version.js: 순서가 뒤섞인 CHANGELOG에서 가장 높은 제목을 running과 disk 둘 다 보인다', async t => {
  const dir = verRepo(t, '# 변경 기록\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-18\n\n## [0.3.1] - 2026-12-18\n\n## [0.3.0] - 2026-12-17\n');
  const v = require(path.join(dir, 'platform', 'version.js'));
  const running = v.runningInfo(dir);
  assert.strictEqual(running.version, '0.3.1');
  assert.strictEqual((await v.diskInfo(running, ['platform/version.js'], dir)).version, '0.3.1');
});

test('version.js: 맨 위 제목보다 새 태그가 HEAD에 있으면 그 태그를 보이고, 다른 브랜치의 태그는 무시한다', t => {
  const dir = verRepo(t, '# 변경 기록\n\n## [0.4.0] - 2026-12-18\n');
  const v = require(path.join(dir, 'platform', 'version.js'));
  sh(dir, ['tag', '0.4.2']);
  sh(dir, ['tag', 'release-x']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  assert.strictEqual(v.readVersion(dir, head), '0.4.2');
  assert.strictEqual(v.runningInfo(dir).version, '0.4.2');
  // 다른 브랜치에만 있는 더 높은 태그: 이 코드에 들어 있지 않으므로 세지 않는다.
  sh(dir, ['checkout', '-q', '-b', 'other']);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
  sh(dir, ['add', 'other.txt']);
  sh(dir, ['commit', '-q', '-m', 'other']);
  sh(dir, ['tag', '0.9.0']);
  sh(dir, ['checkout', '-q', 'main']);
  assert.strictEqual(v.runningInfo(dir).version, '0.4.2');
  // 커밋을 모르면(git이 없는 사본) 태그 없이 제목만 본다.
  assert.strictEqual(v.readVersion(dir, ''), '0.4.0');
});

test('version-rule: mergedTags는 git을 읽지 못하면 빈 목록이다', () => {
  const rule = require(path.join(SRC, 'version-rule.js'));
  assert.deepStrictEqual(rule.mergedTags(path.join(os.tmpdir(), 'ai-team-no-such-repo-ap108'), 'HEAD'), []);
  assert.deepStrictEqual(rule.mergedTags('', 'HEAD'), []);
  assert.strictEqual(rule.versionString('# x\n', ['1.0.0']), '');
  assert.strictEqual(rule.versionString('## [0.1.0] - d\n## [0.0.9] - d\n', ['v0.2.0']), '0.2.0');
});

// ---- AP-121 (D347): 경고. 종료 코드와 stdout은 그대로 두고 stderr에만 쓴다. ----

test('WIP 커밋: CHANGELOG에서 빼고 제목을 알린다. 버전 계산과 종료 코드는 그대로다', t => {
  const dir = setup(t);
  commit(dir, 'WIP: 시험 중');
  commit(dir, 'fix(AP-121): 고침');
  commit(dir, 'wip(AP-121): 화면 반쯤');
  const r = runSplit(dir, ['--pr', '70', '--apply', '--date', '2026-12-22']);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.err, /경고: WIP 커밋 2개를 CHANGELOG에서 뺐습니다.*WIP: 시험 중 \/ wip\(AP-121\): 화면 반쯤/);
  assert.ok(!/경고/.test(r.out), 'stdout에는 경고를 쓰지 않는다');
  assert.ok(read(dir).includes('## [0.1.1] - 2026-12-22\n\n### Fixed\n- 고침 (AP-121, #70)\n\n## [0.1.0]'), read(dir));
});

test('WIP 커밋만 있으면 멈추지 않고 그대로 넣고 알린다. "wipe"는 WIP가 아니다', t => {
  const dir = setup(t);
  commit(dir, 'WIP: 전부');
  let r = runSplit(dir, ['--pr', '71']);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.out, /- WIP: 전부 \(#71\)/);
  assert.match(r.err, /경고: 커밋 제목이 모두 WIP라/);
  commit(dir, 'wipe old cache');
  r = runSplit(dir, ['--pr', '71']);
  assert.match(r.out, /- wipe old cache \(#71\)/);
  assert.match(r.err, /WIP 커밋 1개/);
});

test('되돌린 커밋이 있으면 최종 diff와 비교하라고 알린다(제목을 고쳐도 본문으로 찾는다)', t => {
  const dir = setup(t);
  commit(dir, 'feat(AP-121): 넣은 기능');
  let r = runSplit(dir, ['--pr', '72']);
  assert.ok(!/되돌린/.test(r.err), r.err);
  sh(dir, ['revert', '--no-edit', 'HEAD']);
  r = runSplit(dir, ['--pr', '72']);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.err, /경고: 되돌린 커밋이 1개 있습니다.*최종 diff.*Revert "feat\(AP-121\): 넣은 기능"/);
  sh(dir, ['commit', '-q', '--amend', '-m', 'fix(AP-121): 뺌', '-m', 'This reverts commit 1234567.']);
  assert.match(runSplit(dir, ['--pr', '72']).err, /되돌린 커밋이 1개.*fix\(AP-121\): 뺌/);
});

// Windows에서는 shell 없이 가짜 .cmd를 실행할 수 없어서, node -r로 spawnSync의 gh 호출만 가로챈다.
const FAKE_TOKEN = 'ghp_' + 'x'.repeat(36);
// 가짜 gh는 받은 호출을 모두 파일에 남긴다. token은 env의 GH_TOKEN이고, null이면 넣지 않는다.
function ghRun(t, dir, { token = FAKE_TOKEN, api = {}, env: more = {} }) {
  const fake = path.join(dir, '..', 'fake-gh.js'), log = path.join(dir, '..', 'gh-calls.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(fake, `const cp = require('child_process'); const real = cp.spawnSync;
const F = ${JSON.stringify({ api, log, secret: FAKE_TOKEN })};
cp.spawnSync = (cmd, args, opts) => {
  if (cmd !== 'gh') return real(cmd, args, opts);
  require('fs').appendFileSync(F.log, JSON.stringify(args) + '\\n');
  if (args[0] === 'auth') return { status: 0, stdout: F.secret + '\\n', stderr: F.secret };
  if (args[args.indexOf('--hostname') + 1] !== 'github.com' || opts.env.GH_TOKEN !== F.secret || !args.includes('owner=me') || !args.includes('name=repo')) return { status: 9, stdout: '', stderr: 'bad call' };
  return { status: F.api.status || 0, stdout: F.api.out, stderr: F.secret };
};`);
  const env = { ...process.env, ...more }; delete env.GH_TOKEN; delete env.GH_EXE;
  if (token !== null) env.GH_TOKEN = token;
  const r = runSplit(dir, ['--pr', '80', '--date', '2026-12-22'], { node: ['-r', fake], env });
  return { ...r, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)) };
}
const prNode = (number, versions) => ({ number, headRefName: `b${number}`,
  headRef: { target: { file: { object: { text: '# x\n\n' + versions.map(v => `## [${v}] - 2026-12-22\n`).join('\n') } } } } });
const prs = (nodes, hasNextPage = false) => ({ out: JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage }, nodes } } } }) });

test('열린 PR 브랜치에 새 버전이 이미 있으면 알린다. 이 PR 자신과 다른 버전은 알리지 않는다', t => {
  const dir = setup(t);
  sh(dir, ['remote', 'set-url', 'origin', `https://user:${FAKE_TOKEN}@github.com/me/repo.git`]);
  commit(dir, 'fix(AP-121): 고침');
  let r = ghRun(t, dir, { api: prs([prNode(80, ['0.1.1']), prNode(81, ['0.1.1', '0.1.0']), prNode(82, ['0.1.10', '0.1.0'])]) });
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.err, /경고: 열린 PR #81\(b81\)의 CHANGELOG\.md에 0\.1\.1이 이미 있습니다/);
  assert.ok(!/#80|#82|확인하지 못함/.test(r.err), r.err);
  r = ghRun(t, dir, { api: prs([prNode(80, ['0.1.1']), prNode(82, ['0.1.0'])]) });
  assert.strictEqual(r.err, '');
  // 일부만 읽었으면 그렇게 알린다.
  r = ghRun(t, dir, { api: prs([{ number: 83, headRefName: 'gone', headRef: null }], true) });
  assert.match(r.err, /확인하지 못함: .*최근 50개만 확인함, 브랜치를 읽지 못한 PR 1개/);
});

test('열린 PR을 조회하지 못하면 알리고 계속한다. 토큰은 출력하지 않는다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-121): 고침');
  // GitHub이 아닌 origin
  let r = runSplit(dir, ['--pr', '80']);
  assert.strictEqual(r.status, 0, r.err);
  assert.match(r.err, /확인하지 못함: 열린 PR에 0\.1\.1이 있는지 \(origin이 GitHub 저장소가 아님\)/);
  sh(dir, ['remote', 'set-url', 'origin', `https://user:${FAKE_TOKEN}@github.com/me/repo.git`]);
  for (const [o, why] of [
    [{ api: { status: 1, out: FAKE_TOKEN } }, /GitHub 조회 실패/],
    [{ api: { out: 'not json ' + FAKE_TOKEN } }, /응답을 읽을 수 없음/],
    [{ api: { out: '{"data":{"repository":null}}' } }, /응답을 읽을 수 없음/],
  ]) {
    r = ghRun(t, dir, o);
    assert.strictEqual(r.status, 0, r.err);
    assert.match(r.err, why);
    assert.match(r.out, /새 버전: 0\.1\.1/);
    assert.ok(!(r.out + r.err).includes(FAKE_TOKEN), '토큰을 출력했다');
  }
});

test('GH_TOKEN이 없으면 gh를 한 번도 부르지 않고 확인하지 못했다고 알린다', t => {
  const dir = setup(t);
  sh(dir, ['remote', 'set-url', 'origin', 'https://github.com/me/repo.git']);
  commit(dir, 'fix(AP-121): 고침');
  for (const token of [null, '', '  ']) {
    const r = ghRun(t, dir, { token, api: prs([prNode(81, ['0.1.1'])]) });
    assert.strictEqual(r.status, 0, r.err);
    assert.deepStrictEqual(r.calls, []);
    assert.match(r.err, /확인하지 못함: 열린 PR에 0\.1\.1이 있는지 \(GH_TOKEN이 없음\)/);
    assert.match(r.out, /새 버전: 0\.1\.1/);
  }
});

test('origin 호스트가 정확히 github.com일 때만 조회하고, GH_HOST가 있어도 github.com에 묻는다', t => {
  const dir = setup(t);
  commit(dir, 'fix(AP-121): 고침');
  const api = prs([prNode(81, ['0.1.1'])]);
  for (const url of ['https://notgithub.com/me/repo', 'https://evil.example.invalid/github.com/me/repo',
    'https://github.com@evil.example.invalid/me/repo', 'https://github.com.evil.example.invalid/me/repo', 'git@notgithub.com:me/repo.git']) {
    sh(dir, ['remote', 'set-url', 'origin', url]);
    const r = ghRun(t, dir, { api });
    assert.strictEqual(r.status, 0, r.err);
    assert.deepStrictEqual(r.calls, [], url);
    assert.match(r.err, /확인하지 못함: .*origin이 GitHub 저장소가 아님/, url);
  }
  for (const url of ['https://github.com/me/repo', 'git@github.com:me/repo.git', 'ssh://git@github.com/me/repo.git']) {
    sh(dir, ['remote', 'set-url', 'origin', url]);
    const r = ghRun(t, dir, { api, env: { GH_HOST: 'evil.example.invalid' } });
    assert.strictEqual(r.calls.length, 1, url);
    assert.deepStrictEqual(r.calls[0].slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
    assert.match(r.err, /열린 PR #81/, url);
  }
});
