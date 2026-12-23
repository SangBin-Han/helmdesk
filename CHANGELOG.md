# 변경 기록

이 파일은 Keep a Changelog 형식을 따르고, 버전은 SemVer를 따른다.
버전은 main에 PR을 병합할 때 한 번 올린다.

## [0.9.7] - 2026-12-23

### Changed
- 비동기 git과 접근 확인에 맞춰 가짜 실행기를 고치고 이름 저장을 시험한다 (AP-135, #1)

### Fixed
- git이나 접근 확인이 늦어도 페이지 서버가 멈추지 않는다 (AP-135, #1)
- 이미 끝난 자식의 PID에는 종료 명령을 보내지 않는다 (AP-135, #1)

## [0.9.6] - 2026-12-23

### Changed
- 저장소를 새 이력으로 다시 시작했다. 0.9.5 이하 설치본은 업데이트 버튼으로 이 버전을 받을 수 없다. 앱을 끄고 새 폴더에 저장소를 다시 clone한 뒤, 기존 폴더의 데이터와 설정을 옮긴다. 새 폴더에서 데이터를 확인하기 전에는 기존 폴더를 지우지 않는다.

## [0.9.5] - 2026-12-23

### Fixed
- 짧은 실패로 세션을 끝내지 않고 스스로 다시 연결한다
- 첫 조회가 15초를 넘겨도 본문을 보인다
- 보내지 않은 쓰기와 결과를 모르는 쓰기를 구분해 알린다

## [0.9.4] - 2026-12-23

### Fixed
- 본문의 외부 링크를 누르면 새 탭으로 연다 (AP-130)
- 누른 상태가 늦게 전달돼도 링크를 연다 (AP-130)

## [0.9.3] - 2026-12-23

### Changed
- 테스트의 예시 데이터를 새로 썼다

## [0.9.2] - 2026-12-23

### Fixed
- make popup buttons work inside the sandboxed frame (AP-131)

## [0.9.1] - 2026-12-23

### Fixed
- draw markdown in the decision card (AP-127)
- draw inbox source icons as inline SVG (AP-129)
- keep the last column of decision tables left-aligned (AP-127)

## [0.9.0] - 2026-12-23

### Added
- 버전과 병합 기록의 경고 4개를 bump-version.js와 tidy.js에 추가 (AP-121)

## [0.8.3] - 2026-12-23

### Changed
- apply D347 rule candidates C1, C5-C8, C10, C12 (AP-120)

## [0.8.2] - 2026-12-23

### Fixed
- Orca 앱 안 브라우저에서 화면이 "연결 중…"에 멈추는 문제 수정

## [0.8.1] - 2026-12-22

### Fixed
- Windows 비동기 ACL 단일 배치 전환 및 설치 절차·기본 config.json 보완

## [0.8.0] - 2026-12-22

### Added
- HelmDesk 공개 엔진 초기 배포판 (3종 테마·라이트/다크 모드·반응형 레이아웃)
- N개 로컬 작업 공간 동등 등록·관리 및 현재 탭 전환 (`workspace-session.js`, `workspace-shell.html`)
- 새 버전 확인 및 안전한 fast-forward 업데이트 모듈 (`update.js`)
- 하루 리포트 타임라인 최상단 배치 및 긴 섹션 접기/펼치기
- 홈 완료 수 집계 등록 프로젝트 기준 필터링
