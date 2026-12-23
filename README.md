# HelmDesk

HelmDesk는 여러 AI 에이전트(오케스트레이터·PM·워커)에게 프로젝트 작업을 나눠 맡기고, 브라우저 한 화면에서 작업 현황·결정·리포트를 관리하는 로컬 운영 도구입니다.

- **오케스트레이터(CoS)**는 사람의 요청을 프로젝트별 작업으로 나누고 PM을 조율합니다.
- **PM**은 프로젝트 하나를 맡아 계획·워커 배정·검증·리뷰를 관리합니다.
- **워커**는 작업 하나를 맡아 코드를 수정하고 검증 보고서를 남깁니다.
- **페이지 서버**는 `http://127.0.0.1:4517`에서 작업 현황, 판단 대기 카드, 리포트, 설정(3종 테마·작업 공간 전환)을 제공합니다.

## 필요한 것

- macOS 또는 Windows 10/11
- AI CLI 중 하나 이상: Claude Code CLI (<https://claude.com/claude-code>) 또는 Codex CLI (`platform/config.json`에서 역할별 모델 설정 가능)
- Orca (AI 작업자 터미널을 관리하는 앱: <https://github.com/stablyai/orca/releases>)
- Node.js 24+, git, GitHub CLI(`gh`): 설치 단계에서 스크립트가 확인하고 안내합니다.
- GitHub 계정: 코드 저장소를 연동하거나 비공개 저장소를 사용할 때 필요합니다.

## 설치

1. 저장소를 내려받으세요. *(Windows에서는 CoS가 상위 폴더에서 실행되므로 빈 전용 폴더 안에 클론하세요.)*

   ```sh
   mkdir helmdesk-home && cd helmdesk-home
   git clone https://github.com/SangBin-Han/helmdesk.git helmdesk
   cd helmdesk
   ```

2. 내려받은 폴더에서 AI CLI(Claude Code 또는 Codex)를 여세요.
3. `"INSTALL.md대로 설치해 줘"`라고 지시하세요.

AI가 `INSTALL.md`의 단계를 순서대로 실행합니다. 파일을 바꾸는 단계는 미리 보기를 보여 주고 사람이 확인한 뒤에 적용합니다.

## 주요 기능

- **3종 테마 및 라이트/다크 모드**: `더보기 → 운영·설정`에서 `미니멀`·`스튜디오`·`에어` 테마와 밝기를 선택할 수 있습니다.
- **작업 공간 전환**: 여러 로컬 작업 공간을 등록하고 같은 탭에서 전환해 조회·관리할 수 있습니다.
- **새 버전 확인 및 업데이트**: `INSTALL.md` 6단계의 `updateRemote`를 설정하면 새 버전 알림과 변경 내역 확인 후 안전한 fast-forward 업데이트를 지원합니다.

## 데이터와 보안

- 작업 목록(`ledger/`), 결정(`decisions/`), 작업 기록(`runs/`), 보고서(`reports/`)는 `.gitignore` allowlist 정책으로 Git에 올라가지 않습니다.
- 개인·기기별 설정(`settings/`, `platform/config.json`)도 Git에 올라가지 않습니다.
- 작업 중인 폴더를 통째로 다른 사람에게 복사하지 마세요. 개인 기록과 저장소별 규칙(`harness/repos/`, `harness/servers/`)이 함께 복사될 수 있습니다.

## 알려진 한계

- macOS에서는 Orca를 사람이 직접 내려받아 설치해야 합니다.
- Windows에서는 작업 리포트의 절전(수면) 시간 차감이 아직 지원되지 않습니다(macOS `pmset` 전용).

## 문제가 생기면

`INSTALL.md`의 "오류별 대처" 절을 참고하세요.

## 라이선스

[MIT License](LICENSE)
