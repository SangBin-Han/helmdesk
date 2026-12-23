#!/usr/bin/env bash
# Mission Control 설치 스크립트 (맥) (AP-42, D168)
# Claude Code가 INSTALL.md 순서대로 단계 이름을 주어 실행한다. 이 스크립트는 입력을 받지 않는다.
#   bash setup.sh check [--code github|none]
#   bash setup.sh install <node|git|gh> <brew|portable> [--no-user-path]
#   bash setup.sh first-run [--apply]
#   bash setup.sh integrations --code .. --mail .. --chat .. --docs .. [--apply]
# 외부 명령은 변수를 큰따옴표로 감싸 실행하고 eval을 쓰지 않는다. 도구 이름과 방법은 아래 고정 목록에 있는 값만 받는다.
set -u

# ---- 상수 ----
# 사본 폴더에 넣는 Node. 같은 서버의 SHASUMS256.txt와 비교하지 않고 해시를 여기에 고정한다.
# 서버나 주소가 바뀌어도 다른 파일을 받아 쓰지 않게 하기 위해서다.
# 값의 출처: https://nodejs.org/dist/v26.15.0/SHASUMS256.txt.asc (Node.js 릴리스 키 서명을 gpg로 확인함, 2026-12-11).
# 새 버전으로 바꿀 때는 버전과 해시를 함께 고치고 setup.ps1도 같은 버전으로 맞춘다.
NODE_VERSION="v26.15.0"
NODE_SHA_DARWIN_ARM64="6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406"
NODE_SHA_DARWIN_X64="4cb7bb2d4757f21159359588d340a77df31c6055af4948e0891de910474f7f06"
NODE_MIN_MAJOR=20           # 상황판 서버가 쓰는 fetch, AbortSignal.timeout이 이 버전부터 있다.
VERSION_TIMEOUT=15          # 버전 확인, gh 로그인 확인
DOWNLOAD_TIMEOUT=300        # Node 내려받기
INSTALL_TIMEOUT=540         # brew 설치. Claude Code의 명령 시간 제한(최대 10분)보다 짧게 둔다.
# 도구마다 쓸 수 있는 설치 방법과 brew 이름. Orca는 brew 패키지를 확인하지 못해 내려받기 주소만 안내한다.
brew_name() { case "$1" in node) echo node ;; git) echo git ;; gh) echo gh ;; *) echo "" ;; esac; }

ROOT="${AI_TEAM_ROOT:-$(cd "$(dirname "$0")" && pwd)}"
RUNTIME_NODE="$ROOT/runtime/node"

stop_setup() { echo "멈춤: $1"; exit 1; }

# 명령을 시간 제한 안에서 실행한다. 맥에는 timeout 명령이 없어 직접 감시한다.
# 사용: run_limited <초> <명령> [인자...]  (출력은 그대로 내보낸다) 반환: 명령의 종료 코드, 시간 초과면 124
run_limited() {
  local sec="$1"; shift
  "$@" &
  local pid=$!
  # 감시 셸의 출력을 버린다. 그러지 않으면 $(...) 안에서 남은 sleep이 출력을 붙잡아 명령이 끝나도 $sec초를 기다린다.
  ( sleep "$sec"; kill "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  local watcher=$!
  wait "$pid"; local code=$?
  if kill -0 "$watcher" 2>/dev/null; then kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; else code=124; fi
  # 감시 셸이 명령을 끝낸 직후에는 아직 살아 있을 수 있다. SIGTERM으로 끝난 명령(143)도 시간 초과로 본다.
  [ "$code" -eq 143 ] && code=124
  return "$code"
}

find_node() {
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  if [ -x "$RUNTIME_NODE/bin/node" ]; then echo "$RUNTIME_NODE/bin/node"; fi
}
find_orca() {
  if [ -n "${ORCA_EXE:-}" ] && [ -x "$ORCA_EXE" ]; then echo "$ORCA_EXE"; return; fi
  if command -v orca >/dev/null 2>&1; then command -v orca; return; fi
  if [ -d "/Applications/Orca.app" ]; then echo "/Applications/Orca.app"; fi
}
# 버전 한 줄. 없으면 빈 줄, 시간 초과면 TIMEOUT
version_of() {
  local exe="$1"; shift
  [ -z "$exe" ] && return 0
  local out
  out="$(run_limited "$VERSION_TIMEOUT" "$exe" "$@" 2>&1)"; local code=$?
  if [ "$code" -eq 124 ]; then echo "TIMEOUT"; elif [ "$code" -ne 0 ]; then echo "ERROR $code"; else echo "$out" | sed -n '/./{p;q;}'; fi
}

MISSING=()
ROWS=()
row() { ROWS+=("| $1 | $2 | $3 |"); }
state_of() { case "$1" in "") echo "없음" ;; TIMEOUT) echo "확인 못 함" ;; ERROR*) echo "확인 못 함" ;; *) echo "있음" ;; esac; }

do_check() {
  local code="github"
  while [ $# -gt 0 ]; do
    case "$1" in
      --code) [ $# -ge 2 ] || stop_setup "--code 뒤에 값이 없습니다."; code="$2"; shift 2 ;;
      *) stop_setup "모르는 인자입니다: $1" ;;
    esac
  done
  case "$code" in github|none) ;; *) stop_setup "--code는 github 또는 none입니다." ;; esac
  echo "설치 폴더: $ROOT"
  echo "코드 저장소: $code"
  echo

  local v
  v="$(version_of "$(command -v claude 2>/dev/null)" --version)"
  row "Claude Code CLI" "$(state_of "$v")" "$v"; [ "$(state_of "$v")" = "있음" ] || MISSING+=(claude)

  local orca; orca="$(find_orca)"
  if [ -n "$orca" ]; then row "Orca" "있음" ""; else row "Orca" "없음" ""; MISSING+=(orca); fi

  local node; node="$(find_node)"
  v="$(version_of "$node" --version)"
  local st; st="$(state_of "$v")"
  if [ "$st" = "있음" ]; then
    local major; major="$(echo "$v" | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p')"
    if [ -z "$major" ] || [ "$major" -lt "$NODE_MIN_MAJOR" ]; then st="낮은 버전(${NODE_MIN_MAJOR} 이상 필요, brew로 업데이트)"; MISSING+=(node); fi
    case "$node" in "$RUNTIME_NODE"*) v="$v (사본 폴더의 Node)" ;; esac
  else MISSING+=(node); fi
  row "Node.js" "$st" "$v"

  # 맥은 Git Bash가 필요 없다. 코드 저장소가 없으면 git과 gh를 건너뛴다.
  if [ "$code" = "github" ]; then
    v="$(version_of "$(command -v git 2>/dev/null)" --version)"
    row "git" "$(state_of "$v")" "$v"; [ "$(state_of "$v")" = "있음" ] || MISSING+=(git)
    local gh; gh="$(command -v gh 2>/dev/null)"
    v="$(version_of "$gh" --version)"
    row "GitHub CLI (gh)" "$(state_of "$v")" "$v"
    if [ "$(state_of "$v")" != "있음" ]; then MISSING+=(gh)
    else
      # 로그인 여부는 종료 코드로만 본다. 출력(계정 이름, 가린 토큰)은 버리고 옮기지 않는다.
      run_limited "$VERSION_TIMEOUT" "$gh" auth status >/dev/null 2>&1; local c=$?
      local login="안 됨"; [ "$c" -eq 0 ] && login="로그인됨"; [ "$c" -eq 124 ] && login="확인 못 함"
      row "gh 로그인" "$login" ""; [ "$login" = "로그인됨" ] || MISSING+=(gh-login)
    fi
  else
    row "git" "건너뜀" "코드 저장소 없음"; row "GitHub CLI (gh)" "건너뜀" "코드 저장소 없음"
  fi

  echo "| 도구 | 상태 | 버전 |"
  echo "| --- | --- | --- |"
  printf '%s\n' "${ROWS[@]}"
  echo
  if [ ${#MISSING[@]} -eq 0 ]; then echo "결과: 빠진 도구가 없습니다."
  else
    echo "결과: 빠진 도구 ${MISSING[*]}"
    local m
    for m in "${MISSING[@]}"; do
      case "$m" in
        claude) echo "- claude: 이 스크립트는 Claude Code를 설치하지 않습니다. INSTALL.md 첫머리의 방법으로 사람이 설치합니다." ;;
        orca) echo "- orca: https://github.com/stablyai/orca/releases 에서 맥용 파일을 내려받아 사람이 설치합니다." ;;
        node) echo "- node: bash setup.sh install node brew  또는  bash setup.sh install node portable (사본 폴더에 넣기)" ;;
        git) echo "- git: bash setup.sh install git brew" ;;
        gh) echo "- gh: bash setup.sh install gh brew" ;;
        gh-login) echo "- gh 로그인: 사람이 Claude Code 입력 칸에 ! gh auth login 을 입력합니다. 브라우저 로그인이 필요합니다." ;;
      esac
    done
  fi
  echo "MISSING: ${MISSING[*]:-}"
}

do_install() {
  [ $# -ge 2 ] || stop_setup "사용법: install <node|git|gh> <brew|portable>"
  local tool="$1" method="$2"; shift 2
  local no_user_path=0
  while [ $# -gt 0 ]; do
    case "$1" in --no-user-path) no_user_path=1; shift ;; *) stop_setup "모르는 인자입니다: $1" ;; esac
  done
  case "$tool" in node|git|gh) ;; orca) stop_setup "Orca는 이 스크립트가 설치하지 않습니다. https://github.com/stablyai/orca/releases 에서 내려받아 설치하세요." ;; *) stop_setup "모르는 도구입니다: $tool. 고를 수 있는 도구: node, git, gh" ;; esac
  case "$method" in
    brew) install_brew "$tool" ;;
    portable) [ "$tool" = "node" ] || stop_setup "$tool 에는 portable 방법을 쓸 수 없습니다. 고를 수 있는 방법: brew"; install_portable_node "$no_user_path" ;;
    *) stop_setup "모르는 방법입니다: $method. 고를 수 있는 방법: brew, portable(node만)" ;;
  esac
}

install_brew() {
  local name; name="$(brew_name "$1")"
  [ -n "$name" ] || stop_setup "모르는 도구입니다: $1"
  command -v brew >/dev/null 2>&1 || stop_setup "Homebrew가 없습니다. https://brew.sh 의 설치 명령을 사람이 터미널에서 실행합니다(맥 비밀번호를 한 번 묻습니다). Node는 portable 방법도 고를 수 있습니다."
  echo "$1 을(를) Homebrew로 설치합니다($name)."
  run_limited "$INSTALL_TIMEOUT" brew install "$name"; local c=$?
  [ "$c" -eq 124 ] && stop_setup "설치가 끝나지 않았습니다($((INSTALL_TIMEOUT / 60))분)."
  [ "$c" -eq 0 ] || stop_setup "brew가 종료 코드 $c로 끝났습니다."
  echo "설치했습니다. 다시 check를 실행해 확인하세요."
}

install_portable_node() {
  local no_user_path="$1" arch sha
  case "$(uname -m)" in arm64) arch="darwin-arm64"; sha="$NODE_SHA_DARWIN_ARM64" ;; x86_64) arch="darwin-x64"; sha="$NODE_SHA_DARWIN_X64" ;; *) stop_setup "이 CPU($(uname -m))용 Node는 목록에 없습니다. brew 방법을 고르세요." ;; esac
  [ "$(uname -s)" = "Darwin" ] || stop_setup "portable 방법은 맥에서만 씁니다. Windows는 setup.ps1을 쓰세요."
  local name="node-$NODE_VERSION-$arch"
  local url="https://nodejs.org/dist/$NODE_VERSION/$name.tar.gz"
  mkdir -p "$ROOT/runtime"
  local tgz="$ROOT/runtime/$name.tar.gz"
  echo "Node $NODE_VERSION($arch)를 내려받습니다: $url"
  if ! curl -fsSL --max-time "$DOWNLOAD_TIMEOUT" -o "$tgz" "$url"; then rm -f "$tgz"; stop_setup "내려받지 못했습니다."; fi
  local got; got="$(shasum -a 256 "$tgz" | cut -d' ' -f1)"
  if [ "$got" != "$sha" ]; then rm -f "$tgz"; stop_setup "내려받은 파일의 SHA-256이 스크립트에 적힌 값과 다릅니다. 파일을 지웠습니다. 설치하지 않습니다."; fi
  echo "SHA-256이 맞습니다."
  local tmp="$ROOT/runtime/extract-tmp"
  rm -rf "$tmp" && mkdir -p "$tmp"
  tar -xzf "$tgz" -C "$tmp" || stop_setup "압축을 풀지 못했습니다."
  rm -rf "$RUNTIME_NODE"
  mv "$tmp/$name" "$RUNTIME_NODE"
  rm -rf "$tmp" "$tgz"
  echo "풀었습니다: $RUNTIME_NODE"
  if [ "$no_user_path" = "1" ]; then echo "--no-user-path: ~/.zprofile을 바꾸지 않았습니다."; return; fi
  # PATH의 뒤에 더한다. 이미 다른 Node를 쓰고 있으면 그 Node가 먼저 쓰인다.
  # 경로는 작은따옴표로 감싼다. 폴더 이름의 $나 `가 로그인할 때마다 해석되지 않게 하기 위해서다.
  case "$RUNTIME_NODE" in *\'*) stop_setup "설치 폴더 경로에 작은따옴표(')가 있어 PATH 줄을 쓸 수 없습니다. 다른 폴더에 푸세요." ;; esac
  local line="export PATH=\"\$PATH\":'$RUNTIME_NODE/bin' # Mission Control Node (setup.sh)"
  if ! grep -qF "$RUNTIME_NODE/bin" "$HOME/.zprofile" 2>/dev/null; then
    printf '\n%s\n' "$line" >> "$HOME/.zprofile"
    echo "~/.zprofile에 PATH 줄을 더했습니다."
  else echo "~/.zprofile에 이미 있습니다."; fi
  echo "Orca, Claude Code 세션, 열려 있는 터미널을 모두 다시 켜야 새 PATH가 적용됩니다."
}

do_first_run() {
  local apply=0
  while [ $# -gt 0 ]; do case "$1" in --apply) apply=1; shift ;; *) stop_setup "모르는 인자입니다: $1" ;; esac; done
  local src="$ROOT/setup"
  if [ -e "$ROOT/projects.md" ]; then echo "projects.md가 이미 있습니다. 처음 설치가 아니므로 옮기지 않습니다."; return; fi
  [ -d "$src" ] || stop_setup "setup 폴더가 없습니다. 저장소를 git clone으로 다시 받았는지 확인하세요(INSTALL.md 0단계)."
  local todo=() rel f
  while IFS= read -r f; do
    rel="${f#"$src"/}"
    if [ -e "$ROOT/$rel" ]; then echo "- 건너뜀(이미 있음): $rel"; else todo+=("$rel"); echo "- 복사할 파일: $rel"; fi
  done < <(find "$src" -type f | sort)
  if [ "$apply" != "1" ]; then echo "미리 보기입니다. 아직 복사하지 않았습니다. 맞으면 같은 명령에 --apply를 붙여 다시 실행하세요."; return; fi
  for rel in "${todo[@]+"${todo[@]}"}"; do
    mkdir -p "$(dirname "$ROOT/$rel")"
    cp "$src/$rel" "$ROOT/$rel"
  done
  echo "복사했습니다: ${#todo[@]}개"
}

do_integrations() {
  local node; node="$(find_node)"
  [ -n "$node" ] || stop_setup "Node.js가 없습니다. 먼저 install node 단계를 끝내세요."
  # 인자는 setup-settings.js가 정해진 옵션과 값만 받는다. 셸로 해석하지 않게 그대로 넘긴다.
  AI_TEAM_ROOT="$ROOT" "$node" "$ROOT/platform/setup-settings.js" "$@"
}

[ $# -ge 1 ] || stop_setup "단계 이름이 없습니다. check, install, first-run, integrations 중 하나를 주세요."
step="$1"; shift
case "$step" in
  check) do_check "$@" ;;
  install) do_install "$@" ;;
  first-run) do_first_run "$@" ;;
  integrations) do_integrations "$@" ;;
  *) stop_setup "모르는 단계입니다: $step. check, install, first-run, integrations 중 하나를 주세요." ;;
esac
