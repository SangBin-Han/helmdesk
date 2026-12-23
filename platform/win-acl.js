'use strict';
// AP-91 (D310 선택지 1): Windows에서 작업 공간 목록 폴더의 소유자와 DACL을 확인한다.
// PowerShell에서 .NET(GetAccessControl)으로 SDDL만 읽고, 판정은 이 파일의 순수 함수(allowed)가 한다.
// 해석할 수 없는 SDDL, PowerShell 실패, 시간 초과, 잘못된 출력은 모두 거부한다.
const path = require('path');
const cp = require('child_process');
const { createLane } = require('./run-child');

// PATH에 의존하지 않도록 절대 경로로 실행한다(PATH의 Git whoami가 먼저 실행된 사례, AP-91 계획 3절).
// 늘 Windows 경로이므로 path.win32로 만든다(POSIX에서 시험할 때도 절대 경로가 되도록).
const POWERSHELL = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// PowerShell 1회 실행 제한 시간(ms). 넘으면 거부한다. 계획 3절은 5초였으나 CPU 99%에서 첫 실행이 5초를 넘어(AP-91 구현 측정) 15초로 했다.
const TIMEOUT_MS = 15000;
// PowerShell 출력 상한(바이트). 경로 4개의 SDDL은 1 KB 안쪽이다.
const MAX_OUTPUT = 64 * 1024;

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const SID = /^S-1-\d+(?:-\d+)+$/;
// SDDL 별칭 중 신뢰하는 두 개만 SID로 바꾼다. 다른 별칭은 신뢰하지 않는 주체로 본다.
const ALIASES = {SY: SYSTEM, BA: ADMINISTRATORS};

// SDDL 권한 문자. 이 목록에 없는 문자는 해석하지 않고 거부한다.
const RIGHTS = {
  GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
};
// 홈 폴더 규칙 가(D310): 다른 주체에게 허용하지 않는 권한.
// FILE_DELETE_CHILD, WRITE_DAC, WRITE_OWNER, ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED, GENERIC_ALL. FA는 앞의 세 비트를 포함한다.
const HOME_DENIED = 0x40 | 0x40000 | 0x80000 | 0x1000000 | 0x2000000 | 0x10000000;
const ACE_FLAGS = new Set(['OI', 'CI', 'NP', 'IO', 'ID']);
const DACL_FLAGS = /^P?(?:AI|AR)*$/;

function sid(text) {
  if (SID.test(text)) return text;
  if (/^[A-Z]{2}$/.test(text)) return ALIASES[text] || 'alias:' + text;
  return null;
}
function mask(text) {
  if (/^0x[0-9a-fA-F]{1,8}$/.test(text)) return parseInt(text, 16);
  if (!text || text.length % 2) return null;
  let m = 0;
  for (let i = 0; i < text.length; i += 2) {
    const v = RIGHTS[text.slice(i, i + 2)];
    if (v === undefined) return null;
    m |= v;
  }
  return m >>> 0;
}
// 'O:<소유자>D:<DACL 플래그>(ACE)...' 형식만 받는다. 그룹·SACL·조건부 ACE가 있으면 null.
function parse(sddl) {
  if (typeof sddl !== 'string') return null;
  const m = /^O:(S-1-[0-9-]+|[A-Z]{2})D:([A-Z]*)((?:\([^()]*\))*)$/.exec(sddl);
  if (!m || !DACL_FLAGS.test(m[2])) return null;
  const owner = sid(m[1]);
  if (!owner) return null;
  const aces = [];
  for (const body of m[3] ? m[3].slice(1, -1).split(')(') : []) {
    const f = body.split(';');
    if (f.length !== 6 || f[3] || f[4]) return null;
    const [type, flags, rights, , , who] = f;
    if (type !== 'A' && type !== 'D') return null;
    if (flags.length % 2) return null;
    const flagList = flags.match(/../g) || [];
    if (!flagList.every(x => ACE_FLAGS.has(x))) return null;
    const bits = mask(rights), principal = sid(who);
    if (bits === null || !principal) return null;
    aces.push({allow: type === 'A', flags: new Set(flagList), mask: bits, sid: principal});
  }
  return {owner, protected: m[2].startsWith('P'), aces};
}
// kind: 'home'(홈 폴더 규칙 가), 'folder'(보호 대상 폴더), 'file'(보호 대상 파일).
// 보호 대상은 소유자가 현재 사용자이고, 허용 ACE가 현재 사용자·SYSTEM·Administrators에게만 있다(POSIX 0o077과 같이 읽기도 막는다).
// 폴더는 상속 차단(P)도 필요하다. 파일은 보호된 폴더의 ACE를 상속하므로 P를 요구하지 않는다.
// 거부 ACE는 권한을 줄이기만 하므로 보지 않는다. 상속 전용(IO) ACE도 하위 개체에 권한을 주므로 똑같이 본다.
function allowed(sddl, kind, user) {
  if (typeof user !== 'string' || !SID.test(user) || !['home', 'folder', 'file'].includes(kind)) return false;
  const d = parse(sddl);
  if (!d) return false;
  const trusted = new Set([user, SYSTEM, ADMINISTRATORS]);
  if (kind === 'home') {
    if (!trusted.has(d.owner)) return false;
    return d.aces.every(a => !a.allow || trusted.has(a.sid) || !(a.mask & HOME_DENIED));
  }
  if (d.owner !== user || (kind === 'folder' && !d.protected)) return false;
  return d.aces.every(a => !a.allow || trusted.has(a.sid));
}

// 고정 스크립트. 경로는 표준 입력으로만 받는다. 한 줄에 하나씩 'c <base64 UTF-8 경로>'(보호 ACL로 만들 폴더) 또는
// 'p <base64 UTF-8 경로>'(SDDL을 읽을 경로)이고, 받은 순서대로 처리한다. 출력은 첫 줄이 현재 사용자 SID, 다음 줄부터 'p' 경로마다 SDDL 한 줄이다.
// cmdlet과 모듈을 하나도 쓰지 않고 .NET 형식만 쓴다(AP-91 보안 팀장 blocker 1). 규칙 가로 다른 주체도 수정할 수 있는
// Documents\WindowsPowerShell\Modules에 같은 이름·높은 버전의 시스템 모듈(Microsoft.PowerShell.Security 9.9.9 등)을 두면
// $PSHOME 경로로 Import-Module해도 그 모듈이 실행되었다. cmdlet을 부르지 않으면 모듈을 불러올 일이 없다.
// 파이프라인으로 아무것도 출력하지 않고(포맷 cmdlet이 쓰이지 않게), 오류는 catch에서 종료 코드 1로만 알린다.
// create의 폴더는 보호 ACL을 지정해 만든다(만들기와 ACL 지정 사이 틈 없음). 이미 있는 폴더는 CreateDirectory가 바꾸지 않고, Node 판정에서 거부된다.
const SCRIPT = [
  "$PSModuleAutoloadingPreference='None'",
  "$ErrorActionPreference='Stop'",
  'try{',
  '$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$out=[Collections.Generic.List[string]]::new()',
  '[void]$out.Add($user)',
  '$sections=[Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access',
  'foreach($line in [Console]::In.ReadToEnd().Split([char]10)){',
  '$line=$line.Trim()',
  'if($line.Length -eq 0){continue}',
  "if($line.Length -lt 3 -or $line[1] -ne ' '){throw 'input'}",
  '$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line.Substring(2)))',
  "if($line[0] -ceq 'c'){",
  '$s=[Security.AccessControl.DirectorySecurity]::new()',
  '$s.SetAccessRuleProtection($true,$false)',
  "foreach($id in @($user,'S-1-5-18','S-1-5-32-544')){",
  '$s.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id),[Security.AccessControl.FileSystemRights]::FullControl,([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit),[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow))}',
  '[void][IO.Directory]::CreateDirectory($p,$s)}',
  "elseif($line[0] -ceq 'p'){",
  'if([IO.Directory]::Exists($p)){$a=[IO.Directory]::GetAccessControl($p,$sections)}else{$a=[IO.File]::GetAccessControl($p,$sections)}',
  '[void]$out.Add($a.GetSecurityDescriptorSddlForm($sections))}',
  "else{throw 'input'}}",
  '[Console]::Out.Write([string]::Join([string][char]10,$out.ToArray()))',
  '}catch{[Environment]::Exit(1)}',
].join('\n');
const ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')];
// 콘솔 코드 페이지와 무관하게 전달되도록 경로는 base64(UTF-8)로 보낸다. 만들 폴더를 먼저 보낸다.
const b64 = p => Buffer.from(p, 'utf8').toString('base64');
const input = (paths, create) => [...create.map(p => 'c ' + b64(p)), ...paths.map(p => 'p ' + b64(p))].join('\n') + '\n';
function options() {
  const env = {...process.env};
  delete env.PSModulePath;
  return {env, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true, encoding: 'utf8'};
}
// AP-135: "확인하지 못함"(시간 초과, PowerShell을 실행하지 못함)에는 status 503을 붙인다. 접근은 똑같이 거부하고, 응답 코드만 409와 구분한다.
// PowerShell이 끝났는데 실패했거나(종료 코드 1) 출력이 잘못되면 status를 붙이지 않는다. 부르는 쪽은 그것을 409로 답한다.
const unchecked = () => Object.assign(Error('접근 권한을 시간 안에 확인하지 못했습니다.'), {status: 503});
const failed = () => Error('접근 권한 확인에 실패했습니다.');
function runSync(text) {
  try { return cp.execFileSync(POWERSHELL, ARGS, {...options(), input: text, stdio: ['pipe', 'pipe', 'ignore']}); }
  // execFileSync 오류의 status는 프로세스 종료 코드다. HTTP 코드로 쓰이지 않게 새 오류로 바꾼다.
  catch (e) { throw e.code === 'ETIMEDOUT' || (e.status == null && e.code !== 'ENOBUFS') ? unchecked() : failed(); }
}
// 요청마다 새로 확인하므로 결과를 캐시하지 않는다. 끝나지 않은 PowerShell이 4개면 더 띄우지 않고 503으로 답한다.
const lane = createLane(4);
async function runAsync(text) {
  const {env} = options();
  const r = await lane.run(POWERSHELL, ARGS, {env, timeout: TIMEOUT_MS, maxBytes: MAX_OUTPUT, input: text});
  if (r.timedOut || r.failed) throw unchecked();
  if (!r.ok) throw failed();
  return r.out;
}
// 출력은 정확히 count+1줄이어야 한다. SDDL 줄은 공백 없는 출력 가능 ASCII만 받는다(해석은 allowed가 다시 한다).
function result(out, count) {
  const lines = typeof out === 'string' ? out.split('\n') : [];
  const [user, ...sddl] = lines;
  if (lines.length !== count + 1 || !SID.test(user) || !sddl.every(s => /^[\x21-\x7e]+$/.test(s))) {
    throw Error('ACL 확인 결과를 해석할 수 없습니다.');
  }
  return {user, sddl};
}
function request(paths, create) {
  if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === 'string' && path.isAbsolute(p))) throw Error('경로가 필요합니다.');
  if (!create.every(p => typeof p === 'string' && path.isAbsolute(p))) throw Error('경로가 필요합니다.');
  return input(paths, create);
}
// 반환: {user: 현재 사용자 SID, sddl: paths와 같은 순서의 SDDL}. 실패하면 예외.
function inspectSync(paths, {create = []} = {}, run = runSync) {
  return result(run(request(paths, create)), paths.length);
}
async function inspect(paths, {create = []} = {}, run = runAsync) {
  return result(await run(request(paths, create)), paths.length);
}

module.exports = {allowed, parse, inspect, inspectSync, SCRIPT, ARGS, POWERSHELL, TIMEOUT_MS};
