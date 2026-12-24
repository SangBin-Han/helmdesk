'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');

// Run only in the disposable child. Keep the real HTTP handler, omit the
// startup callback (immediate record/sync and recurring maintenance).
function serve() {
  const http = require('node:http');
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, host) {
    assert.equal(port, 0);
    assert.equal(host, '127.0.0.1');
    return listen.call(this, port, host, () => process.send(this.address().port));
  };
  const assert = require('node:assert/strict');
  require('node:child_process').spawnSync = () => ({ status: 1, stdout: '', stderr: '' });
  process.on('disconnect', () => process.exit(1));
  require('./platform/server.js');
}

function fixture(root) {
  const dest = path.join(root, 'platform');
  fs.mkdirSync(path.join(dest, 'integrations'), { recursive: true });
  fs.mkdirSync(path.join(root, 'settings'));
  fs.writeFileSync(path.join(root, 'settings/integrations.json'), JSON.stringify({
    code: 'none', mail: 'none', chat: 'none', docs: 'none'
  }));
  fs.writeFileSync(path.join(root, 'projects.md'),
    '|프로젝트|작업 목록|다루는 범위|PM 터미널|PM 상태|팀장|\n|---|---|---|---|---|---|\n');
  fs.writeFileSync(path.join(dest, 'config.json'), JSON.stringify({
    agents: { orchestrator: 'antigravity', pm: 'codex', worker: 'claude' }
  }));
  const files = 'workspace-session workspaces win-acl start server task-state integrations/index integrations/github integrations/gmail integrations/slack integrations/notion tab-settings guides config version version-rule update local-usage token-metrics dependencies deploy sync sync-check sync-merge state-collector decision-view terminal-display stalled project-team project-ops decision-id decision-answer tidy restart-safety claude-model remove-worktree restart macos-resources checkout run-child ps-list';
  for (const file of ['index.html','workspace-shell.html', ...files.split(' ').map(name => name + '.js')]) {
    const source = path.join(__dirname, file);
    assert(fs.lstatSync(source).isFile(), file);
    fs.copyFileSync(source, path.join(dest, file));
  }
}

async function check(port, signal) {
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const date = '2026-01-15';
  const checks = {
    '/': html => {
      for (const marker of ['id="inbox"', 'function drawHome(', 'function loadReport(',
        'href="#more"', 'function loadOps(', 'drawRoleDefaults(s.roleDefaults)',
        ...['orchestrator', 'pm', 'worker'].map(role => "roleBadge(s.roleDefaults, '" + role + "'"),
        "const BOARD_COLS = ['내 확인', '진행 중', '대기', '외부 대기', '완료']",
        'function boardColumn(']) assert(html.includes(marker), marker);
    },
    '/api/state': s => {
      assert.deepEqual(s.projects, []);
      assert(Array.isArray(s.decisions));
      assert.deepEqual(s.roleDefaults, {
        orchestrator: {service:'antigravity'}, pm: {service:'codex'}, worker: {service:'claude', source:'claude-settings'} // AP-60이 Claude 역할에 source를 더했다.
      });
    },
    '/api/project-ops': s => {
      assert.equal(s.error, false);
      assert.deepEqual(s.rows, []);
      assert.match(s.revision, /^[a-f0-9]{64}$/);
    },
    ['/api/report?date=' + date]: s => {
      assert.equal(s.date, date);
      assert(Array.isArray(s.rows) && Array.isArray(s.dates));
      assert.equal(s.completed, 0);
    },
    ['/api/day?date=' + date]: s => {
      assert.equal(s.date, date);
      assert.equal(s.collection, 'off');
      assert.deepEqual(s.sessions, []);
      assert.equal(s.hours.workStart, null);
      assert.equal(s.automated.count, null);
    }
  };
  for (const [route, validate] of Object.entries(checks)) {
    console.log('GET', route);
    // HOSTS is computed from PORT=0 before the OS assigns the socket.
    const res = await new Promise((resolve, reject) => {
      require('node:http').get({
        host: '127.0.0.1', port, path: route, headers: { Host: '127.0.0.1:0' },
        agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(3000)])
      }, resolve).on('error', reject);
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const html = route === '/';
    assert.equal(res.headers['content-type']?.split(';')[0], html ? 'text/html' : 'application/json');
    let body = '';
    for await (const chunk of res.setEncoding('utf8')) body += chunk;
    validate(html ? body : JSON.parse(body));
  }
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('interrupted or timed out'));
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, stop);
  const timer = setTimeout(stop, 15000);
  // AP-70: guides.js safe()는 루트의 상위 폴더를 realpath로 읽는다. 권한 모델이 그 읽기를 막지 않도록
  // 루트를 빈 바깥 폴더 안에 한 단계 더 두고 바깥 폴더만 읽기를 허용한다. 바깥 폴더에는 루트만 있다.
  const outer = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc-smoke-'));
  const root = path.join(outer, 'root');
  fs.mkdirSync(root);
  let child, closed;
  try {
    fixture(root);
    child = spawn(process.execPath, ['--permission', '--allow-fs-read=' + outer, '-e', '(' + serve + ')()'], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      // AP-114: Windows의 os.homedir()는 USERPROFILE을 읽는다. 홈 폴더 값 네 개를 모두 루트로 둔다(AP-113 isolatedEnv와 같은 규칙).
      env: { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMPDIR: root, AI_TEAM_ROOT: root, PORT: '0', NOTIFY: 'off',
        SWEEP_MS: '0', COLLECT_AT: 'off', COMPACT_AT: 'off' }
    });
    closed = new Promise(resolve => child.once('close', resolve));
    const { signal } = controller;
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('server exited')));
      child.once('message', port => check(port, signal).then(resolve, reject));
    });
  } finally {
    clearTimeout(timer);
    if (child?.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await closed;
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().then(() => console.log('PASS 5 GET checks')).catch(error => {
  console.error('FAIL', error.message);
  process.exitCode = 1;
});
