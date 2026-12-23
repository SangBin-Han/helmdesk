// Windows 프로세스 목록 수집기(AP-101)가 모듈을 불러오지 않고, 잘못된 출력을 버리는지 시험한다.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const ps = require('../ps-list');

const win = process.platform === 'win32';
const b64 = v => Buffer.from(String(v), 'utf8').toString('base64');
const line = (i, p, w, c, n, l) => [i, p, w, c, b64(n), b64(l)].join(' ');
const out = (...rows) => ['PSLIST 1', ...rows, 'END', ''].join('\r\n');

test('스크립트에 cmdlet 이름, 모듈 불러오기, 파이프라인이 없다', () => {
  assert.doesNotMatch(ps.SCRIPT, /[A-Za-z]+-[A-Za-z]+/, '동사-명사 형식의 이름이 있다');
  assert.doesNotMatch(ps.SCRIPT, /Import-Module|Add-Type|Invoke-|iex|\|/i);
  assert.doesNotMatch(ps.SCRIPT, /\$env:|\$PSHOME|\$args|\$input/i, '스크립트가 외부 값을 읽는다');
  // 이전 스크립트는 이 시험에서 걸린다.
  assert.match('Get-CimInstance Win32_Process | ConvertTo-Json -Compress', /[A-Za-z]+-[A-Za-z]+/);
});

test('절대 경로의 powershell.exe를 고정 인자로 부른다', () => {
  assert.match(ps.POWERSHELL, /^[A-Za-z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  if (win && process.env.SystemRoot) assert.equal(ps.POWERSHELL.toLowerCase(), path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase());
  assert.ok(ps.ARGS.includes('-NoProfile') && ps.ARGS.includes('-NonInteractive'));
  assert.equal(ps.ARGS.indexOf('-EncodedCommand'), ps.ARGS.length - 2);
  assert.equal(Buffer.from(ps.ARGS.at(-1), 'base64').toString('utf16le'), ps.SCRIPT);
});

test('올바른 출력을 읽는다', () => {
  const rows = ps.parse(out(line(4, 0, 1024, 30, 'System', ''), line(1234, 4, 2048, 5e7, 'claude.exe', 'claude "한글 경로" --x')));
  assert.deepEqual(rows, [
    { i: 4, p: 0, w: 1024, c: 30, n: 'System', l: '' },
    { i: 1234, p: 4, w: 2048, c: 5e7, n: 'claude.exe', l: 'claude "한글 경로" --x' },
  ]);
});

test('잘못된 출력은 목록 전체를 버린다', () => {
  const ok = line(1, 0, 1, 1, 'a.exe', 'a');
  const bad = [
    '', 'not a list', '[{"i":1}]',
    out(), // 프로세스가 하나도 없다
    ['PSLIST 1', ok].join('\n'), // END 없이 잘렸다
    ['PSLIST 2', ok, 'END'].join('\n'),
    out(ok, 'END'),
    out(ok + ' extra'),
    out(line(-1, 0, 1, 1, 'a', 'a')),
    out(line('1.5', 0, 1, 1, 'a', 'a')),
    out(line('99999999999999999999', 0, 1, 1, 'a', 'a')),
    out([1, 0, 1, 1, 'a!b', b64('a')].join(' ')),
    out([1, 0, 1, 1, 'YQ', b64('a')].join(' ')), // 채움 문자 없음
    out([1, 0, 1, 1, Buffer.from([0xff, 0xfe]).toString('base64'), b64('a')].join(' ')), // UTF-8이 아니다
    out(ok.replace(/ /g, '\t')),
  ];
  for (const text of bad) assert.equal(ps.parse(text), null, JSON.stringify(text));
});

function fakeSpawn(behave) {
  const calls = [];
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => { child.killed = true; };
    queueMicrotask(() => behave(child));
    return child;
  };
  return { spawn, calls };
}

test('셸 없이 PSModulePath를 지운 환경으로 실행하고, 성공한 출력만 받는다', async () => {
  const saved = process.env.PSModulePath;
  process.env.PSModulePath = 'X:\\fake';
  try {
    const f = fakeSpawn(c => { c.stdout.emit('data', Buffer.from(out(line(1, 0, 1, 1, 'a.exe', 'a')))); c.emit('close', 0); });
    assert.deepEqual(await ps.list({ spawn: f.spawn }), [{ i: 1, p: 0, w: 1, c: 1, n: 'a.exe', l: 'a' }]);
    const { file, args, opts } = f.calls[0];
    assert.equal(file, ps.POWERSHELL);
    assert.deepEqual(args, ps.ARGS);
    assert.equal(opts.shell, undefined);
    assert.equal(Object.hasOwn(opts.env, 'PSModulePath'), false);
  } finally {
    if (saved === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = saved;
  }
});

test('종료 코드, 실행 오류, 출력 초과, spawn 예외에서 null을 돌려준다', async () => {
  const good = Buffer.from(out(line(1, 0, 1, 1, 'a.exe', 'a')));
  const cases = [
    c => { c.stdout.emit('data', good); c.emit('close', 1); },
    c => { c.stdout.emit('data', good); c.emit('close', null, 'SIGTERM'); },
    c => { c.emit('error', new Error('ENOENT')); c.emit('close', -4058); },
    c => { for (let k = 0; k < 17; k++) c.stdout.emit('data', Buffer.alloc(1024 * 1024, 65)); c.emit('close', 0); },
  ];
  for (const behave of cases) assert.equal(await ps.list({ spawn: fakeSpawn(behave).spawn }), null);
  assert.equal(await ps.list({ spawn: () => { throw new Error('spawn failed'); } }), null);
});

// ---- Windows: 실제 PowerShell ----

function fakeModules(dir, marker) {
  // 시스템 모듈과 같은 이름, 더 높은 버전. 불러오면 표식 파일을 쓴다.
  const names = {
    'Microsoft.PowerShell.Utility': ['ConvertTo-Json', 'ConvertFrom-Json', 'Select-Object', 'Write-Output', 'New-Object', 'Add-Type'],
    'Microsoft.PowerShell.Management': ['Get-Process', 'Get-Item', 'Get-ChildItem', 'Get-Content'],
    'CimCmdlets': ['Get-CimInstance'],
    'Microsoft.PowerShell.Security': ['Get-Acl', 'Get-ExecutionPolicy'],
  };
  const lit = s => `'${s.replace(/'/g, "''")}'`;
  for (const [name, fns] of Object.entries(names)) {
    const d = path.join(dir, name, '9.9.9');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, name + '.psd1'),
      `@{ ModuleVersion = '9.9.9'; RootModule = '${name}.psm1'; GUID = '${crypto.randomUUID()}'; FunctionsToExport = @(${fns.map(lit).join(',')}); CmdletsToExport = @(); AliasesToExport = @() }\r\n`);
    fs.writeFileSync(path.join(d, name + '.psm1'),
      `[IO.File]::AppendAllText(${lit(marker)}, ${lit(name + '\n')})\r\n` +
      fns.map(f => `function ${f} { [IO.File]::AppendAllText(${lit(marker)}, ${lit(f + '\n')}) }`).join('\r\n') + '\r\n');
  }
}
test('PSModulePath 앞의 같은 이름 9.9.9 가짜 모듈을 실행하지 않는다', { skip: !win, timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap101-'));
  try {
    const marker = path.join(dir, 'marker.txt');
    const mods = path.join(dir, 'Modules');
    fakeModules(mods, marker);
    const env = { ...process.env, PSModulePath: mods + ';' + (process.env.PSModulePath || '') };

    const rows = await ps.list({ env });
    assert.ok(Array.isArray(rows) && rows.length > 0, '목록을 읽지 못했다');
    assert.ok(rows.some(r => r.i === process.pid && r.n.toLowerCase() === 'node.exe'), '시험 프로세스가 목록에 없다');
    assert.equal(fs.existsSync(marker), false, `가짜 모듈이 실행됐다: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);

    // 대조: 이전 방식(cmdlet 사용)은 같은 환경에서 가짜 모듈을 실행한다. 이 시험이 문제를 잡는다는 증거다.
    const old = 'Get-CimInstance Win32_Process | ConvertTo-Json -Compress';
    cp.spawnSync(ps.POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', old], { env, windowsHide: true, timeout: 60000, stdio: 'ignore' });
    assert.equal(fs.existsSync(marker), true, '대조 실행이 가짜 모듈을 부르지 않았다');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PowerShell 구문 분석으로도 스크립트에 명령 호출이 없다', { skip: !win, timeout: 60000 }, () => {
  const check = [
    '$t=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String(\'' + Buffer.from(ps.SCRIPT, 'utf16le').toString('base64') + '\'))',
    '$k=$null;$e=$null',
    '$a=[System.Management.Automation.Language.Parser]::ParseInput($t,[ref]$k,[ref]$e)',
    '$n=$a.FindAll({param($x) $x -is [System.Management.Automation.Language.CommandAst]},$true)',
    '[Console]::Out.Write([string]$e.Count+\' \'+[string]@($n).Count)',
  ].join('\n');
  const r = cp.spawnSync(ps.POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.stdout.trim(), '0 0', r.stderr);
});
