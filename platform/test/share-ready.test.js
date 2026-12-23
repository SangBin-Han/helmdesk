'use strict';
// AP-92: 공유 준비. 코드에 회사 조직 이름과 알림 채널 이름을 두지 않고, PC마다 다른 값은 git에 올리지 않는 설정에서 읽는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLATFORM = path.join(__dirname, '..');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ap92-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const node = (args, env) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true });

// 서버의 deployView를 글에서 잘라, 장부 대신 시험용 함수로 실행한다.
const src = fs.readFileSync(path.join(PLATFORM, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = name => { const i = src.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i) + 3); };
function deployList(owner, projects, index) {
  let got = null;
  const deploy = { setLedger: l => { got = l; }, view: () => 'view' };
  const f = new Function('featureOn', 'allTasks', 'ledgerPrIndex', 'deploy', 'GITHUB_OWNER', `${cut('deployView')}\nreturn deployView;`);
  f(() => true, p => p.tasks, () => index, deploy, owner)(projects);
  return got;
}

test('코드에 회사 GitHub 조직 이름 기본값이 없다', () => {
  assert.doesNotMatch(cut('deployView'), /\|\|\s*'[A-Za-z0-9-]+'\s*;/);
});

test('소유자를 모르는 `저장소#번호` PR은 배포 확인에서 빠진다', () => {
  const index = { 'shop-api#3': { project: 'p', task: 'AB-1', status: '진행 중' } };
  assert.deepEqual(deployList('', [{ tasks: [] }], index), []);
});

test('장부 주소의 소유자, 설정의 githubOwner, 가장 흔한 소유자 순서로 쓴다', () => {
  const index = { 'shop-api#3': { project: 'p', task: 'AB-1', status: '진행 중' }, 'shop-web#4': { project: 'p', task: 'AB-2', status: '진행 중' } };
  const projects = [{ tasks: [{ prs: ['https://github.com/acme/shop-api/pull/1', 'https://github.com/acme/other/pull/2', 'https://github.com/acme/other/pull/5'] }] }];
  const urls = owner => deployList(owner, projects, index).map(x => x.url);
  assert.deepEqual(urls(''), ['https://github.com/acme/shop-api/pull/3', 'https://github.com/acme/shop-web/pull/4']);
  assert.deepEqual(urls('my-org'), ['https://github.com/acme/shop-api/pull/3', 'https://github.com/my-org/shop-web/pull/4']);
});

test('config.json의 githubOwner는 GitHub 이름 형식일 때만 쓴다', t => {
  const d = tmp(t);
  const read = cfg => {
    const f = path.join(d, `c${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify(cfg));
    return node(['-e', `process.stdout.write(require(${JSON.stringify(path.join(PLATFORM, 'config.js'))}).GITHUB_OWNER)`], { AI_TEAM_CONFIG: f, AI_TEAM_LOCAL: '' }).stdout;
  };
  assert.equal(read({ githubOwner: 'my-org' }), 'my-org');
  assert.equal(read({}), '');
  for (const bad of ['-x', 'a/b', 'a b', 'x'.repeat(40), 3]) assert.equal(read({ githubOwner: bad }), '', String(bad));
});

test('collect.js seen은 알림 채널 이름을 settings/alert-channels.json에서 읽고, 없거나 틀리면 키 이름을 쓴다', t => {
  const root = tmp(t);
  const seen = () => node([path.join(PLATFORM, 'collect.js'), 'seen'], { AI_TEAM_ROOT: root }).stdout.split(/\r?\n/).find(l => l.startsWith('alert channels:'));
  assert.equal(seen(), 'alert channels: health-check=#health-check aws-alerts=#aws-alerts');
  fs.mkdirSync(path.join(root, 'settings'));
  fs.writeFileSync(path.join(root, 'settings', 'alert-channels.json'), JSON.stringify({ 'health-check': '#ops-health', 'aws-alerts': 'bad name!' }));
  assert.equal(seen(), 'alert channels: health-check=#ops-health aws-alerts=#aws-alerts');
  fs.writeFileSync(path.join(root, 'settings', 'alert-channels.json'), JSON.stringify({ 'health-check': '서버-상태', 'aws-alerts': '#Upper' }));
  assert.equal(seen(), 'alert channels: health-check=#서버-상태 aws-alerts=#aws-alerts');
});

test('collect.js seen은 기본 개발 주소 표지에 settings의 devMarkers를 더하고, 틀린 값은 버린다', t => {
  const root = tmp(t);
  const seen = () => node([path.join(PLATFORM, 'collect.js'), 'seen'], { AI_TEAM_ROOT: root }).stdout.split(/\r?\n/).find(l => l.startsWith('dev markers:'));
  assert.equal(seen(), 'dev markers: -dev dev. stg');
  fs.mkdirSync(path.join(root, 'settings'));
  fs.writeFileSync(path.join(root, 'settings', 'alert-channels.json'), JSON.stringify({ devMarkers: ['test01', 'stg', 'a b', 'x', 3, 'qa.'] }));
  assert.equal(seen(), 'dev markers: -dev dev. stg test01 qa.');
  fs.writeFileSync(path.join(root, 'settings', 'alert-channels.json'), JSON.stringify({ devMarkers: 'test01' }));
  assert.equal(seen(), 'dev markers: -dev dev. stg');
});
