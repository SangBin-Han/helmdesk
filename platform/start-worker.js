// PM이 새 워커와 팀장을 현재 프로젝트에 배정할 때만 사용한다.
'use strict';
const { spawnSync } = require('child_process');
const { ORCA, WORKER_ROLES, launchArgs } = require('./config');

const [role, fromFlag, sender, specFlag, spec, ...extra] = process.argv.slice(2);
if (!WORKER_ROLES.includes(role) || fromFlag !== '--from' || !/^term_[0-9a-f-]{32,36}$/.test(sender) ||
    specFlag !== '--spec-file' || !spec || spec.startsWith('-') || extra.length) {
  console.error(`사용법: node platform/start-worker.js <${WORKER_ROLES.join('|')}> --from <PM 터미널> --spec-file <파일 경로>`);
  process.exit(1);
}

// 실행 정책을 바꾸는 추가 옵션이나 터미널 재사용을 허용하지 않는다.
const args = ['orchestration', 'worker-start', '--environment', 'local', '--worktree', 'current',
  ...launchArgs(role), '--from', sender, '--spec-file', spec, '--json'];
const result = spawnSync(ORCA, args, { stdio: 'inherit', windowsHide: true });
if (result.error) console.error(`Orca 실행 실패: ${result.error.code}`);
process.exitCode = result.status ?? 1;
