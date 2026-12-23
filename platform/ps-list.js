// Windows 프로세스 목록 수집기(AP-101). 페이지 서버의 리소스 화면이 세션 수와 CPU·메모리를 셀 때 쓴다.
// PowerShell은 PATH가 아니라 %SystemRoot% 아래 절대 경로로 실행한다. 셸 없이 인자 배열로 넘긴다.
// 스크립트는 고정 문자열이고 .NET만 쓴다. cmdlet(Get-CimInstance, ConvertTo-Json 등)을 쓰면 PowerShell이 모듈을 자동으로 불러온다.
// 그러면 Documents\WindowsPowerShell\Modules에 둔 같은 이름·높은 버전의 가짜 모듈이 사용자 권한으로 실행된다(AP-91 보안 점검과 같은 문제).
// 출력은 JSON이 아니라 줄 형식이다. 첫 줄 'PSLIST 1', 프로세스마다 한 줄, 마지막 줄 'END'.
// 한 줄은 공백으로 나눈 6칸이다: pid, 부모 pid, 작업 집합 바이트, 커널+사용자 CPU 시간(100ns), base64 이름, base64 명령줄(700자까지).
// 형식이 하나라도 어긋나면 목록 전체를 버리고 null을 돌려준다(fail closed).
'use strict';
const cp = require('child_process');
const path = require('path');

const POWERSHELL = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TIMEOUT_MS = 20000;
const MAX_OUTPUT = 16 * 1024 * 1024;

const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'try{',
  '$u=[Text.Encoding]::UTF8',
  '$b=[Text.StringBuilder]::new()',
  "$q=[System.Management.ObjectQuery]::new('WQL','SELECT ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime,CommandLine FROM Win32_Process')",
  // 되감기를 끄고 묶음으로 받는다. 이 PC 측정에서 기본값보다 3~4배 빨랐다(AP-101).
  '$e=[System.Management.EnumerationOptions]::new();$e.Rewindable=$false;$e.ReturnImmediately=$true;$e.BlockSize=256',
  "$s=[System.Management.ManagementObjectSearcher]::new([System.Management.ManagementScope]::new('root\\cimv2'),$q,$e)",
  "[void]$b.Append('PSLIST 1').Append([char]10)",
  'foreach($p in $s.Get()){',
  "$c=[string]$p['CommandLine'];if($c.Length -gt 700){$c=$c.Substring(0,700)}",
  "$t=[UInt64]$p['KernelModeTime']+[UInt64]$p['UserModeTime']",
  "[void]$b.Append([string][UInt64]$p['ProcessId']+' '+[string][UInt64]$p['ParentProcessId']+' '+[string][UInt64]$p['WorkingSetSize']+' '+[string]$t+' '+[Convert]::ToBase64String($u.GetBytes([string]$p['Name']))+' '+[Convert]::ToBase64String($u.GetBytes($c))).Append([char]10)",
  '}',
  "[void]$b.Append('END').Append([char]10)",
  '$o=[Console]::Out;$o.Write($b.ToString());$o.Flush()',
  '[Environment]::Exit(0)',
  '}catch{[Environment]::Exit(1)}',
].join('\n');

const ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')];

const NUM = /^\d{1,20}$/;
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function text64(v) {
  if (!B64.test(v)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(v, 'base64')); } catch { return null; }
}

// 스크립트 출력을 { i, p, n, w, c, l } 목록으로 바꾼다. 잘못된 출력이면 null이다.
function parse(out) {
  const lines = String(out).split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length < 3 || lines[0] !== 'PSLIST 1' || lines[lines.length - 1] !== 'END') return null;
  const rows = [];
  for (const line of lines.slice(1, -1)) {
    const f = line.split(' ');
    if (f.length !== 6 || !f.slice(0, 4).every(x => NUM.test(x))) return null;
    const nums = f.slice(0, 4).map(Number);
    if (!nums.every(Number.isSafeInteger)) return null;
    const n = text64(f[4]), l = text64(f[5]);
    if (n === null || l === null) return null;
    rows.push({ i: nums[0], p: nums[1], w: nums[2], c: nums[3], n, l });
  }
  return rows;
}

// PSModulePath는 넘기지 않는다. 그래도 PowerShell은 Documents 경로를 기본으로 넣으므로, 안전은 스크립트가 모듈을 부르지 않는 데서 나온다.
function childEnv() {
  const env = { ...process.env };
  delete env.PSModulePath;
  return env;
}

// spawn과 env는 시험에서만 바꾼다.
function list({ spawn = cp.spawn, env = childEnv() } = {}) {
  return new Promise(resolve => {
    let done = false, size = 0, p;
    const chunks = [];
    const finish = v => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { p.kill(); } catch {} finish(null); }, TIMEOUT_MS);
    try {
      p = spawn(POWERSHELL, ARGS, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { finish(null); return; }
    p.stdout.on('data', d => {
      size += d.length;
      if (size > MAX_OUTPUT) { try { p.kill(); } catch {} finish(null); return; }
      chunks.push(d);
    });
    p.on('error', () => finish(null));
    p.on('close', code => {
      if (code !== 0) return finish(null);
      finish(parse(Buffer.concat(chunks).toString('utf8')));
    });
  });
}

module.exports = { POWERSHELL, SCRIPT, ARGS, parse, list };
