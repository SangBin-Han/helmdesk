# Mission Control 설치 스크립트 (Windows) (AP-42, D168)
# Claude Code가 INSTALL.md 순서대로 단계 이름을 주어 실행한다. 이 스크립트는 입력을 받지 않는다.
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 check [--code github|none]
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 install <node|git|gh|orca> <winget|portable> [--no-user-path]
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 first-run [--apply]
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 integrations --code .. --mail .. --chat .. --docs .. [--apply]
# -ExecutionPolicy Bypass는 이 한 번의 실행에만 적용된다. 이 스크립트는 Set-ExecutionPolicy로 PC 설정을 바꾸지 않는다.
# 외부 명령은 인자 배열로 실행하고 Invoke-Expression을 쓰지 않는다. 도구 이름과 방법은 아래 고정 목록에 있는 값만 받는다.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8 # Claude Code가 한국어 출력을 깨지지 않게 읽도록 UTF-8로 쓴다.

# ---- 상수 ----
# 사본 폴더에 넣는 Node. 같은 서버의 SHASUMS256.txt와 비교하지 않고 해시를 여기에 고정한다.
# 서버나 주소가 바뀌어도 다른 파일을 받아 쓰지 않게 하기 위해서다.
# 값의 출처: https://nodejs.org/dist/v26.15.0/SHASUMS256.txt.asc (Node.js 릴리스 키 서명을 gpg로 확인함, 2026-12-11).
# 새 버전으로 바꿀 때는 버전과 해시 두 줄을 함께 고치고 setup.sh도 같은 버전으로 맞춘다.
$NodeVersion = 'v26.15.0'
$NodeSha256 = @{
  'win-x64'   = '879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53'
  'win-arm64' = 'bc314197252db356d936f0e3d9c5e6f7fe3440769d1e34360994dae99cbdf32b'
}
$NodeMinMajor = 20          # 상황판 서버가 쓰는 fetch, AbortSignal.timeout이 이 버전부터 있다.
$VersionTimeoutSec = 15     # 버전 확인, gh 로그인 확인
$DownloadTimeoutSec = 300   # Node 내려받기
$InstallTimeoutSec = 540    # winget 설치. 관리자 권한 창에서 사람을 기다리므로 길게 둔다. Claude Code의 명령 시간 제한(최대 10분)보다 짧게 둔다.
# 도구마다 쓸 수 있는 설치 방법. winget id는 `winget search`로 확인했다(2026-12-11).
$Tools = @{
  node = @{ winget = 'OpenJS.NodeJS.LTS'; portable = $true }
  git  = @{ winget = 'Git.Git' }
  gh   = @{ winget = 'GitHub.cli' }
  orca = @{ winget = 'StablyAI.Orca' }
}

$Root = if ($env:AI_TEAM_ROOT) { [IO.Path]::GetFullPath($env:AI_TEAM_ROOT) } else { $PSScriptRoot }
$RuntimeNode = Join-Path $Root 'runtime\node'

function Stop-Setup([string]$msg) { Write-Output "멈춤: $msg"; exit 1 }

# 실행 파일을 인자 배열로 실행하고 시간 제한을 둔다. 반환: @{ ok; code; out; timeout }
function Invoke-Tool([string]$exe, [string[]]$argList, [int]$sec, [switch]$Quiet) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  # PowerShell 5.1의 .NET에는 ArgumentList가 없다. 인자는 이 스크립트의 고정 목록에서만 오므로 따옴표로 감싸 이어 붙인다.
  $psi.Arguments = ($argList | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  try { $p = [System.Diagnostics.Process]::Start($psi) } catch { return @{ ok = $false; code = -1; out = ''; timeout = $false } }
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($sec * 1000)) {
    try { $p.Kill() } catch {}
    return @{ ok = $false; code = -1; out = ''; timeout = $true }
  }
  $p.WaitForExit()
  $out = if ($Quiet) { '' } else { "$($o.Result)$($e.Result)" }
  return @{ ok = ($p.ExitCode -eq 0); code = $p.ExitCode; out = $out; timeout = $false }
}

# 설치 직후에도 찾을 수 있게 레지스트리의 PATH를 지금 PATH 뒤에 더한다. 이 스크립트를 실행한 Claude Code는 설치 전의 PATH를 넘겨주기 때문이다.
function Update-SessionPath {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine'); $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$env:Path;$m;$u"
}

function Find-Exe([string]$name) {
  $c = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { return $c.Source } else { return $null }
}
function Find-Node {
  $n = Find-Exe 'node'
  if ($n) { return $n }
  $p = Join-Path $RuntimeNode 'node.exe'
  if (Test-Path $p) { return $p } else { return $null }
}
function Find-Orca {
  if ($env:ORCA_EXE -and (Test-Path $env:ORCA_EXE)) { return $env:ORCA_EXE }
  $p = Join-Path $env:LOCALAPPDATA 'Programs\orca\resources\bin\orca.exe'
  if (Test-Path $p) { return $p }
  return Find-Exe 'orca'
}
function Get-Version([string]$exe, [string[]]$argList) {
  if (-not $exe) { return @{ state = '없음'; ver = '' } }
  $r = Invoke-Tool $exe $argList $VersionTimeoutSec
  if ($r.timeout) { return @{ state = '확인 못 함'; ver = "${VersionTimeoutSec}초 안에 응답 없음" } }
  if (-not $r.ok) { return @{ state = '확인 못 함'; ver = "종료 코드 $($r.code)" } }
  $line = ($r.out -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
  return @{ state = '있음'; ver = "$line".Trim() }
}

function Read-Flags([string[]]$rest, [string[]]$allowed) {
  $f = @{}
  for ($i = 0; $i -lt $rest.Count; $i++) {
    $a = $rest[$i]
    if ($a -eq '--apply' -and $allowed -contains 'apply') { $f.apply = $true; continue }
    if ($a -eq '--no-user-path' -and $allowed -contains 'no-user-path') { $f.noUserPath = $true; continue }
    if ($a -eq '--code' -and $allowed -contains 'code' -and $i + 1 -lt $rest.Count) { $f.code = $rest[++$i]; continue }
    Stop-Setup "모르는 인자입니다: $a"
  }
  return $f
}

# ---- 단계: check ----
function Invoke-Check([string[]]$rest) {
  $f = Read-Flags $rest @('code')
  Update-SessionPath
  if ($f.code -and @('github', 'none') -notcontains $f.code) { Stop-Setup '--code는 github 또는 none입니다.' }
  $code = if ($f.code) { $f.code } else { 'github' }
  Write-Output "설치 폴더: $Root"
  Write-Output "코드 저장소: $code"
  Write-Output ''
  $rows = @(); $missing = @()

  $claude = Get-Version (Find-Exe 'claude') @('--version')
  $rows += ,@('Claude Code CLI', $claude.state, $claude.ver)
  if ($claude.state -ne '있음') { $missing += 'claude' }

  $orcaExe = Find-Orca
  $rows += ,@('Orca', $(if ($orcaExe) { '있음' } else { '없음' }), '')
  if (-not $orcaExe) { $missing += 'orca' }

  $nodeExe = Find-Node
  $node = Get-Version $nodeExe @('--version')
  if ($node.state -eq '있음') {
    $major = 0; if ($node.ver -match '^v(\d+)\.') { $major = [int]$Matches[1] }
    if ($major -lt $NodeMinMajor) { $node.state = "낮은 버전($NodeMinMajor 이상 필요, winget으로 업데이트)"; $missing += 'node' }
    elseif ($nodeExe -like "$RuntimeNode*") { $node.ver += ' (사본 폴더의 Node)' }
  } else { $missing += 'node' }
  $rows += ,@('Node.js', $node.state, $node.ver)

  # Windows에서는 Git Bash 때문에 코드 저장소가 없어도 git이 필요하다(start.sh, 규칙 파일의 셸 명령).
  $git = Get-Version (Find-Exe 'git') @('--version')
  $rows += ,@('git (Git Bash)', $git.state, $git.ver)
  if ($git.state -ne '있음') { $missing += 'git' }

  if ($code -eq 'github') {
    $ghExe = Find-Exe 'gh'
    $gh = Get-Version $ghExe @('--version')
    $rows += ,@('GitHub CLI (gh)', $gh.state, $gh.ver)
    if ($gh.state -ne '있음') { $missing += 'gh' }
    else {
      # 로그인 여부는 종료 코드로만 본다. 출력(계정 이름, 가린 토큰)은 읽지도 옮기지도 않는다.
      $a = Invoke-Tool $ghExe @('auth', 'status') $VersionTimeoutSec -Quiet
      $login = if ($a.timeout) { '확인 못 함' } elseif ($a.ok) { '로그인됨' } else { '안 됨' }
      $rows += ,@('gh 로그인', $login, '')
      if ($login -ne '로그인됨') { $missing += 'gh-login' }
    }
  } else { $rows += ,@('GitHub CLI (gh)', '건너뜀', '코드 저장소 없음') }

  Write-Output '| 도구 | 상태 | 버전 |'
  Write-Output '| --- | --- | --- |'
  foreach ($r in $rows) { Write-Output "| $($r[0]) | $($r[1]) | $($r[2]) |" }
  Write-Output ''
  if ($missing.Count -eq 0) { Write-Output '결과: 빠진 도구가 없습니다.' }
  else {
    Write-Output "결과: 빠진 도구 $($missing -join ', ')"
    foreach ($m in $missing) {
      switch ($m) {
        'claude' { Write-Output '- claude: 이 스크립트는 Claude Code를 설치하지 않습니다. INSTALL.md 첫머리의 방법으로 사람이 설치합니다. 데스크톱 앱만 있으면 CLI를 따로 설치해야 Orca가 세션을 띄울 수 있습니다.' }
        'orca' { Write-Output '- orca: setup.ps1 install orca winget' }
        'node' { Write-Output '- node: setup.ps1 install node winget  또는  setup.ps1 install node portable (사본 폴더에 넣기, 관리자 권한 불필요)' }
        'git' { Write-Output '- git: setup.ps1 install git winget' }
        'gh' { Write-Output '- gh: setup.ps1 install gh winget' }
        'gh-login' { Write-Output '- gh 로그인: 사람이 Claude Code 입력 칸에 ! gh auth login 을 입력합니다. 브라우저 로그인이 필요합니다.' }
      }
    }
  }
  Write-Output "MISSING: $($missing -join ' ')"
}

# ---- 단계: install ----
function Invoke-Install([string[]]$rest) {
  if ($rest.Count -lt 2) { Stop-Setup '사용법: install <node|git|gh|orca> <winget|portable>' }
  $tool = $rest[0]; $method = $rest[1]
  if (-not $Tools.ContainsKey($tool)) { Stop-Setup "모르는 도구입니다: $tool. 고를 수 있는 도구: node, git, gh, orca" }
  if (-not $Tools[$tool].ContainsKey($method)) { Stop-Setup "$tool 에는 $method 방법을 쓸 수 없습니다. 고를 수 있는 방법: $($Tools[$tool].Keys -join ', ')" }
  $f = Read-Flags ($rest | Select-Object -Skip 2) @('no-user-path')
  if ($method -eq 'winget') { Install-Winget $tool $Tools[$tool].winget }
  else { Install-PortableNode ([bool]$f.noUserPath) }
}

function Install-Winget([string]$tool, [string]$id) {
  $w = Find-Exe 'winget'
  if (-not $w) { Stop-Setup 'winget이 없습니다. Microsoft Store에서 "앱 설치 관리자"를 설치하거나, Node는 portable 방법을 고르세요.' }
  Write-Output "$tool 을(를) winget으로 설치합니다($id). 관리자 권한 확인 창이 뜨면 사람이 '예'를 누릅니다."
  $r = Invoke-Tool $w @('install', '--id', $id, '--exact', '--source', 'winget', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity') $InstallTimeoutSec
  if ($r.timeout) { Stop-Setup "설치가 끝나지 않았습니다($([int]($InstallTimeoutSec / 60))분). 관리자 권한 창이 열려 있는지 확인하세요." }
  $tail = ($r.out -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 5) -join "`n"
  Write-Output $tail
  if (-not $r.ok) { Stop-Setup "winget이 종료 코드 $($r.code)로 끝났습니다." }
  Update-SessionPath
  Write-Output "설치했습니다. 다시 check를 실행해 확인하세요. Orca와 열려 있는 셸은 다시 켜야 새 PATH를 읽습니다."
}

function Install-PortableNode([bool]$noUserPath) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }
  $name = "node-$NodeVersion-$arch"
  $url = "https://nodejs.org/dist/$NodeVersion/$name.zip"
  $runtime = Join-Path $Root 'runtime'
  New-Item -ItemType Directory -Force $runtime | Out-Null
  $zip = Join-Path $runtime "$name.zip"
  Write-Output "Node $NodeVersion($arch)를 내려받습니다: $url"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $ProgressPreference = 'SilentlyContinue' # 진행 표시를 끄면 PowerShell 5.1의 내려받기가 훨씬 빠르다.
  try { Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec $DownloadTimeoutSec }
  catch { Remove-Item $zip -Force -ErrorAction SilentlyContinue; Stop-Setup "내려받지 못했습니다: $($_.Exception.Message)" }
  $hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($hash -ne $NodeSha256[$arch]) { Remove-Item $zip -Force; Stop-Setup '내려받은 파일의 SHA-256이 스크립트에 적힌 값과 다릅니다. 파일을 지웠습니다. 설치하지 않습니다.' }
  Write-Output 'SHA-256이 맞습니다.'
  $tmp = Join-Path $runtime 'extract-tmp'
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
  Expand-Archive -Path $zip -DestinationPath $tmp
  if (Test-Path $RuntimeNode) { Remove-Item $RuntimeNode -Recurse -Force }
  Move-Item (Join-Path $tmp $name) $RuntimeNode
  Remove-Item $tmp -Recurse -Force; Remove-Item $zip -Force
  Write-Output "풀었습니다: $RuntimeNode"
  if ($noUserPath) { Write-Output '--no-user-path: 사용자 PATH를 바꾸지 않았습니다.'; return }
  # 사용자 PATH의 뒤에 더한다. 이미 다른 Node를 쓰고 있으면 그 Node가 먼저 쓰인다. 관리자 권한이 필요 없다.
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @(); if ($user) { $parts = $user -split ';' | Where-Object { $_ } }
  if ($parts -notcontains $RuntimeNode) {
    [Environment]::SetEnvironmentVariable('Path', (($parts + $RuntimeNode) -join ';'), 'User')
    Write-Output "사용자 PATH 뒤에 더했습니다: $RuntimeNode"
  } else { Write-Output '사용자 PATH에 이미 있습니다.' }
  Write-Output 'Orca, Claude Code 세션, 열려 있는 셸을 모두 다시 켜야 새 PATH가 적용됩니다.'
}

# ---- 단계: first-run ----
function Invoke-FirstRun([string[]]$rest) {
  $f = Read-Flags $rest @('apply')
  $src = Join-Path $Root 'setup'
  if (Test-Path (Join-Path $Root 'projects.md')) { Write-Output 'projects.md가 이미 있습니다. 처음 설치가 아니므로 옮기지 않습니다.'; return }
  if (-not (Test-Path $src)) { Stop-Setup 'setup 폴더가 없습니다. 저장소를 git clone으로 다시 받았는지 확인하세요(INSTALL.md 0단계).' }
  $files = Get-ChildItem $src -Recurse -File
  $todo = @()
  foreach ($x in $files) {
    $rel = $x.FullName.Substring($src.Length + 1)
    $dst = Join-Path $Root $rel
    if (Test-Path $dst) { Write-Output "- 건너뜀(이미 있음): $rel" } else { $todo += ,@($x.FullName, $dst, $rel) }
  }
  foreach ($t in $todo) { Write-Output "- 복사할 파일: $($t[2])" }
  if (-not $f.apply) { Write-Output '미리 보기입니다. 아직 복사하지 않았습니다. 맞으면 같은 명령에 --apply를 붙여 다시 실행하세요.'; return }
  foreach ($t in $todo) {
    New-Item -ItemType Directory -Force (Split-Path $t[1]) | Out-Null
    Copy-Item $t[0] $t[1]
  }
  Write-Output "복사했습니다: $($todo.Count)개"
}

# ---- 단계: integrations ----
function Invoke-Integrations([string[]]$rest) {
  Update-SessionPath
  $node = Find-Node
  if (-not $node) { Stop-Setup 'Node.js가 없습니다. 먼저 install node 단계를 끝내세요.' }
  $script = Join-Path $Root 'platform\setup-settings.js'
  $env:AI_TEAM_ROOT = $Root
  # 인자는 setup-settings.js가 정해진 옵션과 값만 받는다. 셸로 해석하지 않게 배열로 넘긴다.
  & $node $script @rest
  exit $LASTEXITCODE
}

if ($args.Count -lt 1) { Stop-Setup '단계 이름이 없습니다. check, install, first-run, integrations 중 하나를 주세요.' }
$step = $args[0]; $rest = @($args | Select-Object -Skip 1)
switch ($step) {
  'check' { Invoke-Check $rest }
  'install' { Invoke-Install $rest }
  'first-run' { Invoke-FirstRun $rest }
  'integrations' { Invoke-Integrations $rest }
  default { Stop-Setup "모르는 단계입니다: $step. check, install, first-run, integrations 중 하나를 주세요." }
}
