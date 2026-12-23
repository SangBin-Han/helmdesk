# 설치 절차

이 문서는 Claude Code가 실행하는 설치 절차입니다. 사람은 Claude Code에게 "INSTALL.md대로 설치해 줘"라고 말하면 됩니다.

## Claude Code가 지킬 규칙

1. 단계를 순서대로 실행하세요. 앞 단계가 실패하면 다음 단계로 넘어가지 마세요.
2. 각 단계의 출력을 사람에게 그대로 보여 주세요.
3. `--apply`는 미리 보기를 사람이 확인한 뒤에만 붙이세요.
4. 비밀번호와 토큰은 사람이 직접 입력하게 하세요. 그 값을 묻거나, 출력하거나, 파일에 적지 마세요.
5. 명령은 이 폴더(저장소의 맨 위 폴더)에서 실행하세요.

명령은 OS마다 다릅니다.

- Windows: `powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 <단계>`
- macOS: `bash setup.sh <단계>`

아래에서는 `setup <단계>`로 줄여 씁니다.

## 0단계: 준비 (사람)

1. Claude Code CLI(또는 Codex CLI)를 설치하세요.
2. 저장소를 `git clone`으로 내려받으세요. 압축 파일로 받으면 업데이트할 수 없습니다.
   - **Windows (보안 주의)**: Windows에서는 오케스트레이터(CoS)가 **저장소의 상위 폴더**에서 실행되고 그 폴더가 작업 범위가 됩니다. 다른 프로젝트나 키 파일(`.pem`, `.ovpn` 등)이 있는 기존 작업 폴더에 바로 클론하지 말고, **빈 전용 상위 폴더**를 먼저 만들어 그 안에 클론하세요.
     ```sh
     mkdir helmdesk-home && cd helmdesk-home
     git clone https://github.com/SangBin-Han/helmdesk.git helmdesk
     cd helmdesk
     ```
   - **macOS**: macOS에서는 저장소 폴더 자체에서 실행됩니다. 원하는 위치에 `git clone https://github.com/SangBin-Han/helmdesk.git helmdesk`로 내려받으세요.
3. 저장소가 비공개이면 `gh auth login`을 실행하고 브라우저에서 로그인하세요.
4. 저장소가 비공개이면 `gh auth setup-git`을 실행하세요. 이후 `git fetch`와 `git pull`이 이 로그인을 씁니다.
5. Windows이면 `git config --global core.longpaths true`를 실행하세요. worktree 안의 긴 경로가 260자를 넘어도 파일을 만들 수 있습니다.

## 1단계: check

1. `setup check`를 실행하세요. 코드 저장소를 쓰지 않으면 `setup check --code none`을 실행하세요.
2. 출력 표에서 "없음"인 도구를 확인하세요.

## 2단계: install

1. 1단계 출력이 알려 준 설치 명령을 도구마다 하나씩 실행하세요.
2. 설치가 끝나면 `setup check`를 다시 실행해 "없음"이 없는지 확인하세요.

참고:

- Windows는 winget으로 설치합니다. 관리자 권한 창이 뜨면 사람이 허용해야 합니다.
- Node.js는 `install node portable`로 이 폴더 안(`runtime/node`)에 설치할 수도 있습니다. 관리자 권한이 필요 없습니다.
- `install node portable`은 이 폴더 밖에도 한 곳에 씁니다. Node 경로를 PATH 뒤에 더하기 위해서입니다.
  - Windows: 사용자 환경 변수 `Path`에 `<이 폴더>\runtime\node`를 더합니다.
  - macOS: `~/.zprofile` 끝에 `# Mission Control Node (setup.sh)`로 끝나는 `export PATH=...` 줄 하나를 더합니다.
  - 이 변경을 원하지 않으면 명령 끝에 `--no-user-path`를 붙이세요. 그러면 Node 경로를 사람이 직접 PATH에 더해야 합니다.
  - 되돌리려면 Windows에서는 시작 메뉴에서 "계정의 환경 변수 편집"을 열고, 사용자 변수 `Path`에서 그 항목을 지우세요. macOS에서는 `~/.zprofile`에서 그 줄을 지우세요. 그다음 Orca, Claude Code, 열린 터미널을 다시 켜세요.
- macOS에서 Orca는 스크립트가 설치하지 않습니다. 사람이 <https://github.com/stablyai/orca/releases>에서 내려받아 설치하세요.

## 3단계: first-run

1. `setup first-run`을 실행하세요. 복사할 파일 목록이 나옵니다.
2. 사람에게 목록을 보여 주고 확인을 받으세요.
3. `setup first-run --apply`를 실행하세요.

이 단계는 `setup/` 폴더의 초기 파일(`projects.md`, `ledger/`, `handover/`, `platform/config.json`)을 맨 위 폴더로 복사합니다. 이미 `projects.md`가 있으면 아무것도 복사하지 않습니다.

- 기본 `platform/config.json`은 모든 역할(`orchestrator`, `pm`, `worker`, `collector`)을 `claude`로, `updateRemote`를 공식 `helmdesk` 저장소로 설정합니다.
- Claude Code 대신 Codex CLI를 쓰려면 복사된 `platform/config.json`에서 역할별 `agents` 값을 `"codex"`로 바꾸고 `codex` 항목에 모델·추론 강도를 지정하세요.

## 4단계: integrations

1. 사람에게 쓸 연동을 물으세요.
   - 코드 저장소: `github` 또는 `none`
   - 메일: `gmail` 또는 `none`
   - 메신저: `slack` 또는 `none`
   - 문서: `notion` 또는 `none`
2. `setup integrations --code <값> --mail <값> --chat <값> --docs <값>`을 실행하세요. 저장할 내용이 나옵니다.
3. 사람이 확인하면 같은 명령에 `--apply`를 붙여 실행하세요.

선택 설정(`platform/config.json`, `settings/`은 git에 올라가지 않습니다):

- 장부에 `저장소#번호`로만 적힌 PR의 GitHub 소유자를 정하려면 `platform/config.json`에 `"githubOwner": "<조직이나 계정 이름>"`을 넣으세요.
- Slack 알림 브리핑을 쓰면 `settings/alert-channels.json`에 채널 이름을 적으세요. 예: `{ "health-check": "#서버-상태", "aws-alerts": "#aws-알림" }`. 없으면 `#health-check`와 `#aws-alerts`를 읽습니다.
- 알림 주소를 개발 주소로 판정하는 표지는 `-dev`, `dev.`, `stg`입니다. 다른 개발 서버 이름이 있으면 같은 파일에 `"devMarkers": ["<개발 서버 이름>"]`을 더하세요.

## 5단계: start

1. `bash start.sh`를 실행하세요. Windows에서는 Git Bash에서 실행하거나 PowerShell에서 `node platform/start.js`를 실행할 수 있습니다.
   - `start.js`는 실행 시 Orca에 작업 폴더(Windows는 상위 폴더, macOS는 저장소 폴더)를 자동으로 등록합니다. 자동 등록에 실패해 `selector_not_found` 오류가 나면 안내된 `orca repo add --path "<폴더>" --kind folder` 명령을 한 번 실행한 뒤 다시 시작하세요.
2. 브라우저에서 `http://127.0.0.1:4517`을 여세요.
3. 페이지가 열리면 설치가 끝났습니다.

## 6단계: update

페이지 서버가 원본 저장소에서 새 버전을 확인하게 설정합니다. 사람은 업데이트를 페이지의 새 버전 창에서 실행합니다.

> `3단계(first-run)`에서 생성된 기본 `platform/config.json`에는 이미 공식 `helmdesk` 저장소 주소가 `updateRemote`로 들어 있습니다. 포크 저장소나 다른 원격을 쓸 때만 아래 절차로 주소를 맞추세요.

### 설정

1. `node platform/update.js origin`을 실행하세요. 첫 줄이 원본 저장소의 주소입니다. 이 명령은 주소에 든 사용자 이름과 토큰을 지우고 보입니다. 토큰이 대화 기록에 남지 않도록 `git remote get-url origin`을 직접 실행하지 마세요.
2. 출력에 "주소에 사용자 이름이나 토큰이 들어 있어 지웠습니다"가 있으면(종료 코드 2) 멈추고 사람에게 알리세요. 서버는 이런 주소를 거절합니다. 지우기 전의 주소를 다시 확인하거나 적지 마세요.
3. 사람에게 1번의 주소를 보여 주고, `platform/config.json`에 적을 내용을 확인받으세요.

   ```json
   "updateRemote": "<1번의 주소>"
   ```

4. 사람이 확인하면 `platform/config.json`에 이 값을 더하세요. 다른 값은 바꾸지 마세요.
5. 원본 저장소가 비공개이면 사람에게 `gh auth login`과 `gh auth setup-git`을 실행하게 하세요. 서버는 토큰을 읽지 않고 git 자격 증명 도우미를 씁니다.
6. 관제실 > 설정 > 버전과 재시작에서 "지금 확인"을 누르세요. "새 버전 확인" 줄에 오류가 없으면 설정이 끝났습니다.

참고:

- `updateRemote`는 `origin` 주소와 같아야 합니다. 두 주소가 다르면 서버는 "원격 주소가 바뀌어 확인하지 않습니다"를 보이고 확인하지 않습니다.
- `updateRemote`가 없으면 서버는 "원격 주소가 설정되지 않아 확인하지 않습니다"를 보이고 확인하지 않습니다.
- 확인을 끄려면 설정 화면에서 끄거나 `platform/config.json`에 `"updateCheck": "off"`를 적으세요.

### 업데이트를 막는 경우

아래 경우에 서버는 업데이트 버튼을 끄고 이유를 창에 보입니다. 이유를 해결한 뒤 다시 누르세요.

| 이유 | 할 일 |
| --- | --- |
| 바뀐 파일이 있다 | 변경을 커밋하거나 되돌리세요. |
| `main`이 아닌 브랜치에 있다 | `git switch main`을 실행하세요. |
| 진행 중인 merge나 rebase가 있다, `.git/index.lock`이 있다 | 진행 중인 git 명령을 끝내세요. |
| 이 사본에 원격에 없는 커밋이 있다 | 사람에게 알리세요. 자동으로 합칠 수 없습니다. |
| 새 버전이 git에 없는 파일을 덮어쓴다 | 창에 보인 파일을 다른 곳으로 옮기세요. |
| 원격 주소가 `updateRemote`와 다르다 | `origin` 주소를 확인하세요. 토큰이 든 주소도 다른 주소로 봅니다. |
| 워커나 팀장이 실행 중이다 | 작업이 끝난 뒤 누르세요. |
| 이 버전이 이 PC에서 켜지지 않았다 | 고친 버전을 기다리세요. |

### 새 버전이 켜지지 않을 때

자동 재시작이 켜져 있으면, 새 서버가 켜지지 않을 때 이전 서버가 다시 켜집니다. 페이지 배너에 이전 커밋과 되돌리는 명령(`git reset --keep <이전 커밋>`)이 보입니다. 사람이 확인한 뒤 그 명령을 실행하세요.

자동 재시작이 꺼져 있으면 페이지가 열리지 않아 배너도 보이지 않습니다. 이때는 아래 절차로 되돌리세요.

1. `reports/.update-last.json`을 여세요. `from` 값이 업데이트 전 커밋입니다.
2. 사람에게 `from` 값을 보여 주고 되돌릴지 확인받으세요.
3. `git reset --keep <from 값>`을 실행하세요. 실패하면 멈추고 출력을 사람에게 보여 주세요.
4. `bash start.sh`를 실행하세요.

### 수동 업데이트

업데이트 버튼을 쓸 수 없을 때(서버가 켜지지 않거나 `updateRemote`를 설정하지 않았을 때) 아래 절차를 쓰세요.

1. `git status`를 실행해 바뀐 파일이 없는지 확인하세요. 바뀐 파일이 있으면 멈추고 사람에게 알리세요.
2. `git branch --show-current`가 `main`인지 확인하세요. 아니면 멈추고 사람에게 알리세요.
3. 실행 중인 워커나 PM이 없는지 사람에게 확인받으세요.
4. `git pull --ff-only`를 실행하세요. 실패하면 멈추고 출력을 사람에게 보여 주세요.
5. 페이지 서버를 껐다 켜세요(`bash stop.sh`, 그다음 `bash start.sh`).

## 오류별 대처

### Windows

| 오류 | 대처 |
| --- | --- |
| "이 시스템에서 스크립트를 실행할 수 없으므로" (실행 정책) | 명령에 `-ExecutionPolicy Bypass`를 붙이세요. 이 옵션은 그 실행에만 적용되고 PC 설정을 바꾸지 않습니다. |
| `winget`을 찾을 수 없음 | Microsoft Store에서 "앱 설치 관리자"를 설치하거나 업데이트하세요. Node.js는 `install node portable`을 쓸 수 있습니다. |
| 설치가 끝나지 않고 멈춤 | 작업 표시줄에 관리자 권한 창이 떠 있는지 확인하고 허용하세요. |
| `bash`를 찾을 수 없음 | Git for Windows를 설치하세요. Git Bash가 함께 설치됩니다. `start.sh`와 규칙 파일의 셸 명령은 Git Bash가 필요합니다. |
| 4517 포트를 이미 사용 중 | 이미 켜진 페이지 서버가 있는지 확인하세요. 다른 프로그램이 쓰면 `settings/device.json`에 `{ "port": 4527 }`처럼 다른 포트를 적으세요. |
| 한글이 깨져 보임 | Windows Terminal이나 PowerShell 7에서 실행하세요. 파일 내용은 바뀌지 않습니다. |
| 파일 이름이 너무 길다는 오류 | `git config --global core.longpaths true`를 실행하세요. |
| 시험에서 심볼릭 링크 `EPERM` | 개발자 모드를 켜지 않으면 링크를 만들 수 없습니다. 시험은 그 사례를 건너뜁니다. 설치에는 필요 없습니다. |
| `selector_not_found` (Orca 폴더 미등록) | `orca repo add --path "<저장소 상위 폴더>" --kind folder`를 실행한 뒤 `bash start.sh`를 다시 실행하세요. |

### macOS

| 오류 | 대처 |
| --- | --- |
| Homebrew가 없음 | <https://brew.sh>의 설치 명령을 사람이 터미널에서 실행하세요. 맥 비밀번호를 한 번 묻습니다. |
| Xcode 명령줄 도구 설치 창이 뜸 | 창에서 "설치"를 누르고 끝날 때까지 기다린 뒤 같은 단계를 다시 실행하세요. |
| Orca를 열 때 "확인되지 않은 개발자" 경고 | Finder에서 Orca를 Control-클릭하고 "열기"를 고르세요. |
| `start.sh`의 권한 거부 | `bash start.sh`로 실행하세요. |
| 4517 포트를 이미 사용 중 | 이미 켜진 페이지 서버가 있는지 확인하세요. 다른 프로그램이 쓰면 `settings/device.json`에 다른 포트를 적으세요. |
