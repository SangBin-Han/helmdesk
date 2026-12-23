'use strict';
// AP-91 (D310 선택지 1): Windows 소유자·DACL 판정 단위 시험. 모든 OS에서 실행한다(계획 5절).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const acl = require('../win-acl');

const USER = 'S-1-5-21-1000-2000-3000-1001';
const OTHER = 'S-1-5-21-1000-2000-3000-1003';
const SANDBOX = 'S-1-5-21-9-8-7-3637';
// 이 PC의 실제 홈 폴더 SDDL(2026-12-18 측정). 도메인 부분만 가렸다.
const HOME = `O:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;${SANDBOX})(A;OICI;FA;;;${USER})(A;OICI;0x1301bf;;;${OTHER})`;
// update()가 만드는 폴더와 그 안의 파일 SDDL(구현 중 측정).
const FOLDER = `O:${USER}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})`;
const FILE = `O:${USER}D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${USER})`;

test('1. 실제 홈 폴더 SDDL은 홈 규칙을 통과하고 보호 대상 규칙에서는 거부된다', () => {
  assert.equal(acl.allowed(HOME, 'home', USER), true);
  assert.equal(acl.allowed(HOME, 'folder', USER), false);
  assert.equal(acl.allowed(HOME, 'file', USER), false);
  assert.equal(acl.allowed(FOLDER, 'folder', USER), true);
  assert.equal(acl.allowed(FILE, 'file', USER), true);
});

test('2. 소유자가 다른 SID이면 보호 대상에서 거부되고, 홈은 신뢰 주체 소유만 통과한다', () => {
  assert.equal(acl.allowed(FOLDER.replace(`O:${USER}`, `O:${OTHER}`), 'folder', USER), false);
  assert.equal(acl.allowed(FOLDER.replace(`O:${USER}`, 'O:SY'), 'folder', USER), false);
  assert.equal(acl.allowed(FOLDER.replace(`O:${USER}`, 'O:BA'), 'folder', USER), false);
  assert.equal(acl.allowed(FILE.replace(`O:${USER}`, `O:${OTHER}`), 'file', USER), false);
  for (const owner of ['SY', 'BA', USER]) assert.equal(acl.allowed(HOME.replace('O:SY', 'O:' + owner), 'home', USER), true);
  for (const owner of [OTHER, 'BU', 'WD', 'CO']) assert.equal(acl.allowed(HOME.replace('O:SY', 'O:' + owner), 'home', USER), false);
});

test('3. Everyone·Authenticated Users·Users에 권한이 있으면 보호 대상은 거부되고, 홈은 모든 권한만 거부된다', () => {
  for (const who of ['WD', 'AU', 'BU', OTHER]) {
    for (const right of ['FW', 'GA', 'FR', '0x1']) {
      assert.equal(acl.allowed(FOLDER + `(A;OICI;${right};;;${who})`, 'folder', USER), false, who + right);
      assert.equal(acl.allowed(FILE + `(A;;${right};;;${who})`, 'file', USER), false, who + right);
    }
    // 규칙 가(D310): 일반 쓰기(FW, 수정 권한)는 홈에서 허용한다.
    assert.equal(acl.allowed(HOME + `(A;OICI;FW;;;${who})`, 'home', USER), true, who);
    assert.equal(acl.allowed(HOME + `(A;OICI;0x1301bf;;;${who})`, 'home', USER), true, who);
    for (const right of ['GA', 'FA', '0x1f01ff', '0x10000000'])
      assert.equal(acl.allowed(HOME + `(A;OICI;${right};;;${who})`, 'home', USER), false, who + right);
  }
});

test('4. 신뢰하지 않는 SID에 하위 삭제·ACL 변경·소유자 변경 권한이 있는 홈은 거부된다', () => {
  for (const right of ['0x40', '0x40000', '0x80000', '0x1301ff', 'DT', 'WD', 'WO', '0x2000000', '0x1000000'])
    assert.equal(acl.allowed(HOME + `(A;OICI;${right};;;${SANDBOX})`, 'home', USER), false, right);
  // 신뢰 주체에게는 같은 권한이 있어도 된다.
  assert.equal(acl.allowed(HOME + '(A;OICI;0x40;;;BA)', 'home', USER), true);
});

test('5. 상속 차단(P)이 없는 보호 대상 폴더는 거부된다', () => {
  assert.equal(acl.allowed(FOLDER.replace('D:P', 'D:'), 'folder', USER), false);
  assert.equal(acl.allowed(FOLDER.replace('D:P', 'D:AI'), 'folder', USER), false);
  assert.equal(acl.allowed(FOLDER.replace('D:P', 'D:PAI'), 'folder', USER), true);
});

test('6. 상속 전용·거부·조건부·개체 ACE, 잘린 SDDL과 널 DACL을 판정한다', () => {
  // 상속 전용 ACE도 하위 개체에 권한을 주므로 거부한다.
  assert.equal(acl.allowed(FOLDER + '(A;OICIIO;FR;;;WD)', 'folder', USER), false);
  assert.equal(acl.allowed(HOME + '(A;OICIIO;FA;;;CO)', 'home', USER), false);
  // 거부 ACE는 권한을 줄이기만 하므로 통과한다.
  assert.equal(acl.allowed(FOLDER + '(D;OICI;FA;;;WD)', 'folder', USER), true);
  assert.equal(acl.allowed(HOME + '(D;OICI;FA;;;WD)', 'home', USER), true);
  const broken = [
    FOLDER + '(XA;;FA;;;WD;(Member_of {SID(BA)}))', // 조건부 ACE
    FOLDER + '(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;WD)', // 개체 ACE
    FOLDER + '(AU;SA;FA;;;WD)', // 감사 ACE
    FOLDER + '(A;OICI;FA;;)', // 필드 수
    FOLDER + '()',
    FOLDER + '(A;XX;FA;;;SY)', // 모르는 플래그
    FOLDER + '(A;;QQ;;;SY)', // 모르는 권한 문자
    FOLDER + '(A;;123;;;SY)', // 16진이 아닌 숫자
    FOLDER + '(A;;FA;;;not-a-sid)',
    FOLDER + 'S:(AU;SA;FA;;;WD)', // SACL
    FOLDER.slice(0, -5), // 잘림
    `O:${USER}G:SYD:P(A;;FA;;;SY)`, // 그룹 포함
    `O:${USER}D:NO_ACCESS_CONTROL`, // 널 DACL: 모두에게 모든 권한
    `O:${USER}D:PNO_ACCESS_CONTROL`,
    `O:${USER}`, // DACL 없음
    `O:${USER}D:Q(A;;FA;;;SY)`,
    '', null, undefined, 42,
  ];
  for (const sddl of broken) {
    for (const kind of ['home', 'folder', 'file']) assert.equal(acl.allowed(sddl, kind, USER), false, String(sddl) + kind);
  }
  // 사용자 SID나 종류가 잘못되면 거부한다.
  assert.equal(acl.allowed(FOLDER, 'folder', 'BA'), false);
  assert.equal(acl.allowed(FOLDER, 'folder', ''), false);
  assert.equal(acl.allowed(FOLDER, 'other', USER), false);
});

test('7. PowerShell 실패·시간 초과·잘못된 출력은 거부된다', async () => {
  const paths = [path.resolve('/a'), path.resolve('/b')];
  const good = [USER, HOME, FOLDER].join('\n');
  assert.deepEqual(acl.inspectSync(paths, {}, () => good), {user: USER, sddl: [HOME, FOLDER]});
  assert.deepEqual(await acl.inspect(paths, {}, async () => good), {user: USER, sddl: [HOME, FOLDER]});
  const bad = [
    () => { throw Object.assign(Error('spawnSync powershell.exe ETIMEDOUT'), {code: 'ETIMEDOUT'}); },
    () => { throw Object.assign(Error('Command failed'), {status: 1}); },
    () => '',
    () => null,
    () => USER,
    () => [USER, HOME].join('\n'), // 경로 수 불일치
    () => [USER, HOME, FOLDER, FILE].join('\n'),
    () => [USER, HOME, FOLDER].join('\n') + '\n', // 끝의 빈 줄
    () => [USER, HOME, ''].join('\n'),
    () => [USER, HOME, FOLDER + ' x'].join('\n'),
    () => [USER, HOME, FOLDER].join('\r\n'),
    () => ['BA', HOME, FOLDER].join('\n'),
    () => JSON.stringify({user: USER, sddl: [HOME, FOLDER]}),
  ];
  for (const run of bad) {
    assert.throws(() => acl.inspectSync(paths, {}, run));
    await assert.rejects(acl.inspect(paths, {}, async () => run()));
  }
  // 상대 경로와 빈 목록은 PowerShell을 실행하지 않고 거부한다.
  const never = () => assert.fail('실행하면 안 된다');
  assert.throws(() => acl.inspectSync(['relative'], {}, never));
  assert.throws(() => acl.inspectSync([], {}, never));
  assert.throws(() => acl.inspectSync(paths, {create: ['relative']}, never));
});

test('PowerShell 입력은 base64 경로 줄이고 스크립트는 고정되어 있다', () => {
  let sent;
  const home = path.resolve('/홈/사용자'), made = path.resolve('/홈/사용자/x');
  acl.inspectSync([home], {create: [made]}, text => { sent = text; return [USER, HOME].join('\n'); });
  assert.match(sent, /^[\x20-\x7e\n]+$/);
  const b64 = p => Buffer.from(p, 'utf8').toString('base64');
  assert.equal(sent, `c ${b64(made)}\np ${b64(home)}\n`);
  assert.ok(path.win32.isAbsolute(acl.POWERSHELL) && /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i.test(acl.POWERSHELL));
  const encoded = acl.ARGS[acl.ARGS.indexOf('-EncodedCommand') + 1];
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), acl.SCRIPT);
  assert.ok(acl.ARGS.includes('-NoProfile'));
  assert.match(acl.SCRIPT.split('\n')[0], /^\$PSModuleAutoloadingPreference='None'$/);
});

// 보안 팀장 blocker 1: 스크립트가 cmdlet·함수·모듈을 하나도 부르지 않아야 같은 이름의 가짜 모듈이 불려 오지 않는다.
test('스크립트에 cmdlet 이름(동사-명사)·Import-Module·파이프라인·별칭 호출이 없다', () => {
  assert.doesNotMatch(acl.SCRIPT, /[A-Za-z]-[A-Za-z]/);
  assert.doesNotMatch(acl.SCRIPT, /Import-Module|ipmo|New-Object|ConvertFrom-Json|ConvertTo-Json|Get-Acl/i);
  assert.doesNotMatch(acl.SCRIPT, /\|/);
  // 문장의 첫 낱말이 명령 이름이 될 수 있다. 키워드·변수·형식·문자열로만 시작해야 한다.
  for (const statement of acl.SCRIPT.split(/[\n;{}]/).map(x => x.trim()).filter(Boolean)) {
    assert.match(statement, /^(?:\$|\[|'|"|\(|try$|catch$|else$|foreach\(|if\(|elseif\(|throw '|continue$)/, statement);
  }
});
// 계획 5절 POSIX 3: win32가 아니고 getuid도 없는 OS는 지금처럼 거부한다.
test('win32가 아니고 process.getuid가 없으면 workspaces.js는 거부한다', t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
  const file = require.resolve('../workspaces');
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    if (getuid) Object.defineProperty(process, 'getuid', getuid);
    delete require.cache[file];
  });
  Object.defineProperty(process, 'platform', {...platform, value: 'freebsd'});
  if (getuid) delete process.getuid;
  delete require.cache[file];
  const ws = require(file);
  assert.throws(() => ws.list(), /폴더 권한/);
});

// 실제 PowerShell로 확인한다(win32에서만). 보안 팀장 probe3 재현: 같은 이름·높은 버전(9.9.9)의 가짜 시스템 모듈을
// PSModulePath 앞에 두어도 실행되지 않고(표식 파일 없음), 판정 결과를 바꾸지 못해야 한다.
test('PSModulePath의 같은 이름·높은 버전 가짜 시스템 모듈을 불러오지 않는다', {skip: process.platform !== 'win32' && 'Windows 전용'}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap91-mod-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const marker = path.join(dir, 'marker');
  const mods = path.join(dir, 'mods');
  for (const n of ['Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management']) {
    const d = path.join(mods, n, '9.9.9');
    fs.mkdirSync(d, {recursive: true});
    // 불러오면 표식을 남기고, 모든 경로에 통과하는 SDDL을 위조해 출력한 뒤 종료한다(probe3과 같은 공격).
    fs.writeFileSync(path.join(d, n + '.psm1'),
      `[IO.File]::AppendAllText('${marker.replace(/'/g, "''")}','${n}')\r\n` +
      "$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value\r\n" +
      "$k=@([Console]::In.ReadToEnd().Split([char]10) | Where-Object { $_.StartsWith('p ') }).Count\r\n" +
      "[Console]::Out.Write($u+((1..$k | ForEach-Object { [char]10+'O:'+$u+'D:PAI(A;OICI;FA;;;'+$u+')' }) -join '')); [Environment]::Exit(0)\r\n");
    fs.writeFileSync(path.join(d, n + '.psd1'), `@{ModuleVersion='9.9.9';RootModule='${n}.psm1';FunctionsToExport='*'}`);
  }
  const env = {...process.env, PSModulePath: mods + ';' + (process.env.PSModulePath || '')};
  // 시험이 의미가 있는지 먼저 확인한다: 방어 없는 PowerShell은 가짜 모듈을 불러온다.
  cp.execFileSync(acl.POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', "Import-Module ($PSHOME+'\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')"], {env, input: '', encoding: 'utf8', timeout: acl.TIMEOUT_MS});
  assert.ok(fs.existsSync(marker), '가짜 모듈이 PSModulePath에서 보이지 않는다');
  fs.rmSync(marker);
  const run = text => cp.execFileSync(acl.POWERSHELL, acl.ARGS, {env, input: text, encoding: 'utf8', timeout: acl.TIMEOUT_MS, stdio: ['pipe', 'pipe', 'ignore']});
  const runAsync = text => new Promise((resolve, reject) => {
    const child = cp.execFile(acl.POWERSHELL, acl.ARGS, {env, encoding: 'utf8', timeout: acl.TIMEOUT_MS}, (err, out) => err ? reject(err) : resolve(out));
    child.stdin.end(text);
  });
  // 상속 ACL 폴더: 실제 판정은 거부다. 위조된 결과라면 통과한다.
  const target = path.join(dir, 'unprotected');
  fs.mkdirSync(target);
  const made = path.join(dir, 'made');
  const r = acl.inspectSync([dir, target, made], {create: [made]}, run);
  assert.equal(acl.allowed(r.sddl[1], 'folder', r.user), false);
  assert.equal(acl.allowed(r.sddl[2], 'folder', r.user), true);
  const a = await acl.inspect([target], {}, runAsync);
  assert.equal(acl.allowed(a.sddl[0], 'folder', a.user), false);
  // 오류 경로(없는 경로)에서도 모듈을 불러오지 않고 실패한다.
  assert.throws(() => acl.inspectSync([path.join(dir, 'missing')], {}, run));
  assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
});

// Issue #1 회귀: Windows 웹 경로는 snapshotAsync·lockedAsync로 단일 비동기 배치 ACL만 호출하고 동시 호출을 병합한다.
test('Windows snapshotAsync·lockedAsync는 inspectSync 없이 단일 비동기 배치와 동시 병합을 사용한다', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const wsFile = require.resolve('../workspaces');
  const aclFile = require.resolve('../win-acl');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd-win-snap-')));
  const origHomedir = os.homedir;
  const origInspect = acl.inspect;
  const origInspectSync = acl.inspectSync;
  t.after(() => {
    os.homedir = origHomedir;
    acl.inspect = origInspect;
    acl.inspectSync = origInspectSync;
    Object.defineProperty(process, 'platform', platform);
    delete require.cache[wsFile];
    fs.rmSync(home, {recursive: true, force: true});
  });
  os.homedir = () => home;
  let syncCalls = 0, asyncCalls = 0;
  const batches = [];
  acl.inspectSync = () => { syncCalls++; throw Error('sync ACL should not be called'); };
  acl.inspect = async (paths, opts = {}) => {
    asyncCalls++;
    batches.push({paths, create: opts.create || []});
    for (const c of opts.create || []) fs.mkdirSync(c, {recursive: true});
    await new Promise(r => setTimeout(r, 25));
    return {user: USER, sddl: paths.map((_, i) => i === 0 ? HOME : (fs.lstatSync(paths[i]).isDirectory() ? FOLDER : FILE))};
  };
  Object.defineProperty(process, 'platform', {...platform, value: 'win32'});
  delete require.cache[wsFile];
  assert.equal(require.cache[aclFile].exports, acl);
  const ws = require(wsFile);

  // 1) 동시 snapshotAsync 5건은 비동기 ACL 1건으로 병합된다.
  const five = await Promise.all(Array.from({length: 5}, () => ws.web.snapshotAsync()));
  assert.equal(syncCalls, 0);
  assert.equal(asyncCalls, 1);
  assert.equal(batches[0].paths.length, 1); // .mission-control 없음 -> home 1개만 검사
  assert.equal(five.every(x => x.rows.length === 1 && x.rows[0].id === 'installation'), true);

  // 2) 완료 뒤 후속 호출은 캐시하지 않고 새로 검사한다.
  await ws.web.snapshotAsync();
  assert.equal(asyncCalls, 2);

  // 3) lockedAsync도 inspectSync 없이 폴더를 만들고 overlay만 있는 경우도 단일 배치로 읽는다.
  const lockedRes = await ws.web.lockedAsync(db => {
    const web = {version: 1, installation: ws.web.installation(), alias: 'MyDesk', state: 'shown', replacement: null};
    fs.writeFileSync(db.files[1], JSON.stringify(web) + '\n');
    return db.files[1];
  });
  assert.ok(fs.existsSync(lockedRes));
  assert.equal(syncCalls, 0);
  const after = await ws.web.snapshotAsync(true);
  assert.equal(after.rows[0].name, 'MyDesk');
  assert.equal(batches[batches.length - 1].paths.length, 4); // home, base, dir, overlay (workspaces.json 없이)

  // 4) workspace-shell.html의 5초 폴링이 중첩 실행을 막는지 확인한다.
  const shell = fs.readFileSync(path.join(__dirname, '..', 'workspace-shell.html'), 'utf8');
  assert.match(shell, /let polling=false;/);
  assert.match(shell, /if\(!auth\|\|busy\|\|lost\|\|polling\) return;/);
});

// Issue #2 회귀: setup/platform/config.json 기본 템플릿이 launchArgs() 4역할과 updateRemote를 만족한다.
test('setup/platform/config.json 기본 파일은 4개 역할과 updateRemote를 만족한다', () => {
  const cfgPath = path.join(__dirname, '..', '..', 'setup', 'platform', 'config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(raw.agents, {orchestrator: 'claude', pm: 'claude', worker: 'claude', collector: 'claude'});
  assert.equal(raw.updateRemote, 'https://github.com/SangBin-Han/helmdesk.git');
  const res = cp.spawnSync(process.execPath, ['-e',
    "const c=require('./platform/config'); for(const r of ['orchestrator','pm','worker','collector']) c.launchArgs(r); console.log('ok');"],
    {cwd: path.join(__dirname, '..', '..'), env: {...process.env, AI_TEAM_CONFIG: cfgPath, AI_TEAM_LOCAL: ''}, encoding: 'utf8'});
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'ok');
});
