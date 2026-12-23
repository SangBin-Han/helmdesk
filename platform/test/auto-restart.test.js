// AP-66: 자동 재시작의 판정 부분을 시험한다. 실행: node --test platform/test/auto-restart.test.js
// 서버를 켜지 않는다. 시험 저장소는 임시 폴더에 만든다.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const version = require('../version');
const { restartSafety } = require('../restart-safety');
const help = require('../restart');
const { serverArgs, pageServerEnv } = require('../start');
const http = require('node:http');

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap66-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't'); git('config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(root, 'platform'));
  fs.writeFileSync(path.join(root, '.gitignore'), 'platform/config.json\n');
  for (const f of ['server.js', 'project-team.js', 'version.js', 'config.js', 'terminal-display.js']) fs.writeFileSync(path.join(root, 'platform', f), `// ${f}\n`);
  fs.writeFileSync(path.join(root, 'platform', 'config.json'), JSON.stringify({ agents: { worker: 'claude' } }));
  git('add', '-A'); git('commit', '-qm', 'one');
  const commit = (file, text) => { fs.writeFileSync(path.join(root, file), text); git('add', file); git('commit', '-qm', file); return git('rev-parse', 'HEAD'); };
  return { root, git, commit };
}
const FILES = ['platform/server.js', 'platform/project-team.js', 'platform/version.js'];

test('restartSafety: AP-66 값은 키가 있을 때만 보고, 모르면 안전하지 않다', () => {
  const idle = { workers: 0, leads: 0, drafts: 0, jobs: {} };
  assert.deepEqual(restartSafety(idle), { safe: true, reasons: [] });
  const all = { ...idle, taskWrite: false, decisionWrite: false, editing: false, recentRequest: false, syncPaused: false };
  assert.deepEqual(restartSafety(all), { safe: true, reasons: [] });
  assert.deepEqual(restartSafety({ ...all, editing: true, taskWrite: true }).reasons, ['작업 기록 쓰는 중', '페이지에서 입력 중']);
  assert.deepEqual(restartSafety({ ...all, decisionWrite: null }).reasons, ['결정 파일 상태 모름']);
  assert.deepEqual(restartSafety({ ...all, recentRequest: true, syncPaused: true }).reasons, ['방금 저장함', '다른 기기가 동기화 잠금을 가짐']);
  assert.deepEqual(restartSafety({ ...all, jobs: { digest: true, tidy: true, collect: true, prs: true } }).reasons, ['하루 정리 요청 중', '하루 정리 실행 중', '수집 중', 'PR 점검 중']);
});

test('version: 불러온 모듈 하나만 바뀐 커밋도 재시작이 필요하다', async t => {
  const { root, commit } = repo(t);
  const running = version.runningInfo(root);
  assert.ok(running.git && running.head);
  assert.equal((await version.diskInfo(running, FILES, root)).restart, false);
  const head = commit('platform/project-team.js', '// changed\n');
  const d = await version.diskInfo(running, FILES, root);
  assert.equal(d.restart, true);
  assert.equal(d.head, head);
  assert.deepEqual(d.dirty, []);
  // 예전 고정 목록(server.js 등 4개)만 보면 놓치는 경우다.
  assert.equal((await version.diskInfo(running, version.SERVER_FILES, root)).restart, false);
});

test('version: 불러오지 않은 파일만 바뀐 커밋은 재시작하지 않는다', async t => {
  const { root, commit } = repo(t);
  const running = version.runningInfo(root);
  commit('platform/index.html', '<p>new</p>\n');
  assert.equal((await version.diskInfo(running, FILES, root)).restart, false);
});

test('version: 커밋하지 않은 변경은 dirty로 알린다', async t => {
  const { root } = repo(t);
  const running = version.runningInfo(root);
  fs.writeFileSync(path.join(root, 'platform', 'server.js'), '// half done\n');
  const d = await version.diskInfo(running, FILES, root);
  assert.deepEqual(d.dirty, ['platform/server.js']);
  assert.equal(d.restart, false); // 커밋이 그대로이므로 재시작 필요도 아니다.
});

test('version: config.json의 autoRestart만 바꾸면 재시작하지 않고, 다른 값을 바꾸면 재시작한다', async t => {
  const { root } = repo(t);
  const running = version.runningInfo(root);
  const cfg = path.join(root, 'platform', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ agents: { worker: 'claude' }, autoRestart: 'off' }, null, 2));
  let d = await version.diskInfo(running, FILES, root);
  assert.equal(d.restart, false);
  assert.equal(d.autoRestart, 'off');
  fs.writeFileSync(cfg, JSON.stringify({ agents: { worker: 'codex' }, autoRestart: 'off' }));
  d = await version.diskInfo(running, FILES, root);
  assert.equal(d.restart, true);
});

test('version: loadedFiles는 platform 아래 js만, test 폴더는 빼고 돌려준다', () => {
  const dir = path.join(os.tmpdir(), 'x', 'platform');
  const cache = { [path.join(dir, 'server.js')]: 1, [path.join(dir, 'integrations', 'github.js')]: 1, [path.join(dir, 'test', 'a.test.js')]: 1, [path.join(os.tmpdir(), 'other.js')]: 1 };
  assert.deepEqual(version.loadedFiles(cache, dir), ['platform/integrations/github.js', 'platform/server.js']);
});

test('restart: 메모리 상태 파일은 30분 안에만 쓰고 읽으면 지운다', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap66s-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-17T10:00:00Z');
  help.writeJson(help.file(root, 'state'), { savedAt: new Date(now - 60000).toISOString(), lastSweepKey: 'k1' });
  assert.equal(help.takeState(root, now).lastSweepKey, 'k1');
  assert.equal(fs.existsSync(help.file(root, 'state')), false);
  help.writeJson(help.file(root, 'state'), { savedAt: new Date(now - 31 * 60000).toISOString(), lastSweepKey: 'old' });
  assert.equal(help.takeState(root, now), null);
  fs.writeFileSync(help.file(root, 'state'), '{broken');
  assert.equal(help.takeState(root, now), null);
});

test('restart: 실패한 커밋과 설정으로는 다시 시도하지 않는다', () => {
  const f = { commit: 'a'.repeat(40), configHash: 'c1' };
  assert.equal(help.failedBefore(f, 'a'.repeat(40), 'c1'), true);
  assert.equal(help.failedBefore(f, 'b'.repeat(40), 'c1'), false);
  assert.equal(help.failedBefore(f, 'a'.repeat(40), 'c2'), false);
  assert.equal(help.failedBefore(null, 'a'.repeat(40), 'c1'), false);
});

test('restart: 장부의 화면 확인 줄을 작업별로 읽는다', () => {
  const text = '# 장부\n- 화면 확인: 머리줄 (커밋 abcdef1)\n## AP-66 자동 재시작\n- 상태: 진행 중\n- 화면 확인: 설정 > 버전과 재시작의 켜기/끄기 (커밋 1234567)\n- 화면 확인: 커밋 없음\n## AP-67 표시\n- 화면 확인: 홈의 한 줄 (커밋 89abcde0)\n';
  assert.deepEqual(help.screenLines(text).map(x => [x.task, x.what, x.commit]), [
    ['AP-66', '설정 > 버전과 재시작의 켜기/끄기', '1234567'], ['AP-67', '홈의 한 줄', '89abcde0']]);
});

test('restart: 이전 버전 폴더를 실행 중인 커밋으로 만들고 config.json을 복사한다', async t => {
  const { root, git, commit } = repo(t);
  const first = git('rev-parse', 'HEAD');
  commit('platform/server.js', '// two\n');
  const a = await help.archivePrev(root, first);
  assert.ok(a.ok, a.reason);
  t.after(() => spawnSync('git', ['-C', root, 'worktree', 'remove', '--force', a.dir]));
  assert.equal(spawnSync('git', ['-C', a.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), first);
  assert.equal(fs.readFileSync(path.join(a.dir, 'platform', 'server.js'), 'utf8'), '// server.js\n');
  assert.ok(fs.existsSync(path.join(a.dir, 'platform', 'config.json')));
  // 다른 커밋으로 다시 만들면 지우고 새로 만든다.
  const second = git('rev-parse', 'HEAD');
  assert.ok((await help.archivePrev(root, second)).ok);
  assert.equal(fs.readFileSync(path.join(a.dir, 'platform', 'server.js'), 'utf8'), '// two\n');
});

test('start: startServer 명령에 환경 변수를 셸에 맞게 넣는다', () => {
  const args = serverArgs('C:\\a b\\server.js', { AI_TEAM_ROOT: "D:\\it's", PORT: '4617', bad: 'x', EMPTY: '' });
  const cmd = args[args.length - 1];
  if (process.platform === 'win32') {
    assert.deepEqual(args.slice(0, 2), ['--shell', 'powershell.exe']);
    assert.match(cmd, /^\$env:AI_TEAM_ROOT='D:\/it''s'; \$env:PORT='4617'; & '/);
  } else assert.match(cmd, /^AI_TEAM_ROOT='D:\\it'\\''s' PORT='4617' '/);
  assert.doesNotMatch(cmd, /bad|EMPTY/);
});

test('restart: 자동 재시작 기본값은 start.js·restart.js가 켠 실제 폴더 서버에서만 켠다', () => {
  const live = 'D:/ai-team';
  const main = { gitDir: '.git', commonDir: '.git' };
  const mark = { AI_TEAM_PAGE_SERVER: '1' };
  // start.js(start.sh)가 켠 실제 폴더 서버: 표지가 있고, 데이터와 코드가 같고, 메인 checkout
  assert.equal(help.autoInterval({ env: pageServerEnv({}), dataRoot: live, watchRoot: live, ...main }), 10000);
  // restart.js가 켠 새 서버와 되돌린 서버: 서버가 넘긴 PASS_ENV 값에 startServer()가 표지를 더한다
  const passed = {};
  for (const k of help.PASS_ENV) if (({ ...mark, AI_TEAM_ROOT: live })[k]) passed[k] = ({ ...mark, AI_TEAM_ROOT: live })[k];
  assert.equal(passed.AI_TEAM_PAGE_SERVER, '1');
  assert.equal(help.autoInterval({ env: pageServerEnv(passed), dataRoot: live, watchRoot: live, ...main }), 10000);
  assert.equal(help.autoInterval({ env: pageServerEnv({ ...passed, AI_TEAM_CODE_ROOT: live }), dataRoot: live, watchRoot: live, ...main }), 10000);
  // 실제 폴더에서 `node platform/server.js`로 직접 켠 서버: 표지가 없다
  assert.equal(help.autoInterval({ env: {}, dataRoot: live, watchRoot: live, ...main }), 0);
  assert.equal(help.autoInterval({ env: { AI_TEAM_ROOT: live, AI_TEAM_CODE_ROOT: live }, dataRoot: live, watchRoot: live, ...main }), 0);
  assert.equal(help.autoInterval({ env: { AI_TEAM_PAGE_SERVER: 'yes' }, dataRoot: live, watchRoot: live, ...main }), 0);
  // 작업 worktree에서 켠 사본: 표지가 있어도 git-dir이 common-dir과 다르다
  const wt = 'D:/ai-team/worktrees/ai-team/x';
  assert.equal(help.autoInterval({ env: mark, dataRoot: wt, watchRoot: wt, gitDir: 'D:/ai-team/.git/worktrees/x', commonDir: 'D:/ai-team/.git' }), 0);
  // 시험 데이터로 켠 사본
  assert.equal(help.autoInterval({ env: { ...mark, AI_TEAM_ROOT: 'D:/tmp/data' }, dataRoot: 'D:/tmp/data', watchRoot: live, ...main }), 0);
  // git을 읽지 못함, SWEEP_MS=0, 명시한 값
  assert.equal(help.autoInterval({ env: mark, dataRoot: live, watchRoot: live }), 0);
  assert.equal(help.autoInterval({ env: { ...mark, SWEEP_MS: '0' }, dataRoot: live, watchRoot: live, ...main }), 0);
  assert.equal(help.autoInterval({ env: { AUTO_RESTART_MS: '5000' }, dataRoot: 'D:/tmp/data', watchRoot: live }), 5000);
});

test('restart: 일반 git clone은 표지가 없으면 자동 재시작이 꺼진다', t => {
  // dev lead 재현: clone은 git-dir과 common-dir이 같아서 표지 없이는 켜졌다.
  const { root } = repo(t);
  const dirs = help.gitDirs(root);
  assert.ok(dirs.gitDir && dirs.commonDir);
  assert.equal(help.autoInterval({ env: {}, dataRoot: root, watchRoot: root, ...dirs }), 0);
  assert.equal(help.autoInterval({ env: { AI_TEAM_ROOT: root }, dataRoot: root, watchRoot: root, ...dirs }), 0);
  assert.equal(help.autoInterval({ env: pageServerEnv({ AI_TEAM_ROOT: root }), dataRoot: root, watchRoot: root, ...dirs }), 10000);
});

test('start: startServer가 넘기는 명령에 표지 AI_TEAM_PAGE_SERVER=1이 들어간다', () => {
  const cmd = serverArgs('C:/x/server.js', pageServerEnv({ PORT: '4617' })).pop();
  assert.match(cmd, /AI_TEAM_PAGE_SERVER/);
  assert.match(cmd, process.platform === 'win32' ? /\$env:AI_TEAM_PAGE_SERVER='1'/ : /AI_TEAM_PAGE_SERVER='1'/);
  assert.ok(help.PASS_ENV.includes('AI_TEAM_PAGE_SERVER'));
});

test('version: 병합·rebase·cherry-pick이 진행 중이면 gitOp로 알린다', async t => {
  const { root } = repo(t);
  assert.equal(await version.gitOperation(root), '');
  fs.writeFileSync(path.join(root, '.git', 'MERGE_HEAD'), 'x\n');
  assert.equal(await version.gitOperation(root), 'merge');
  fs.unlinkSync(path.join(root, '.git', 'MERGE_HEAD'));
  fs.mkdirSync(path.join(root, '.git', 'rebase-merge'));
  assert.equal(await version.gitOperation(root), 'rebase');
  assert.equal(await version.gitOperation(path.join(os.tmpdir(), 'ap66-none-' + Date.now())), null);
});

test('restart: 새 서버가 요청한 커밋의 다음 커밋으로 켜져도 성공으로 본다', async t => {
  const { root, git, commit } = repo(t);
  const to = git('rev-parse', 'HEAD');
  const later = commit('platform/server.js', '// later\n');
  let head = later;
  const srv = http.createServer((q, r) => { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify({ running: { head } })); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  // root를 주면 to의 자손 커밋을 받는다
  assert.equal(await help.waitHead(port, to, 3000, root), later);
  // root가 없으면(되돌린 서버 확인) 정확히 같은 커밋만 받는다
  assert.equal(await help.waitHead(port, to, 1500), '');
  // 관계없는 커밋은 받지 않는다
  head = 'f'.repeat(40);
  assert.equal(await help.waitHead(port, to, 1500, root), '');
});

test('restart: 새 버전과 이전 버전 모두 리디렉션을 따라가지 않는다', async t => {
  const head = 'b'.repeat(40);
  let hits = 0;
  const target = http.createServer((req, res) => {
    hits++;
    res.end(JSON.stringify({ running: { head } }));
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => target.close());
  const port = target.address().port;
  assert.equal(await help.waitHead(port, head, 800), head);
  assert.equal(hits, 1);
  hits = 0;

  let probes = 0;
  const source = http.createServer((req, res) => {
    probes++;
    res.writeHead(302, { Location: `http://127.0.0.1:${port}/fake` });
    res.end();
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  t.after(() => source.close());
  const fresh = await help.waitHead(source.address().port, head, 800, 'synthetic');
  const rollback = await help.waitHead(source.address().port, head, 800);
  assert.deepEqual({ probes, hits, fresh, rollback }, { probes: 2, hits: 0, fresh: '', rollback: '' });
});

test('restart: 재시작 대기 카드는 1시간을 넘게 기다릴 때만 보인다 (D336)', () => {
  const H = 3600000, since = 1000000;
  assert.equal(help.WAIT_CARD_MS, H);
  assert.equal(help.waitCardDue('waiting', since, since + 59 * 60000), false);
  assert.equal(help.waitCardDue('waiting', since, since + H), false);
  assert.equal(help.waitCardDue('waiting', since, since + H + 1), true);
  assert.equal(help.waitCardDue('waiting', since, since + 6 * H), true);
  assert.equal(help.waitCardDue('waiting', 0, since + 2 * H), false);
  for (const s of ['idle', 'confirming', 'manual', 'failed', 'off']) assert.equal(help.waitCardDue(s, since, since + 2 * H), false, s);
});
