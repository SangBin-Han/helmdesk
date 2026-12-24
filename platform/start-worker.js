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
let copy;
try {
  if (['worker','complex'].includes(role) && require('path').isAbsolute(spec))
    copy=require('./work-instructions').snapshot(role,spec);
} catch {
  console.error('지시 사본을 준비하지 못해 배정을 중단했습니다.');
  process.exit(1);
}
if (copy) args[args.indexOf('--spec-file')+1]=copy.file;
let result;
try { result=spawnSync(ORCA,args,{stdio:'inherit',windowsHide:true}); }
catch (error) { result={error}; }
if (result.error) console.error('Orca 실행 실패',result.error.code);
if (copy) {
  if (result.error && !result.pid && ['ENOENT','EACCES','ENOTDIR','ENOEXEC','EINVAL','E2BIG'].includes(result.error.code))
    copy.release();
  else
    console.error('지시 사본 보존',JSON.stringify(copy.file),
      '배정 ID가 없거나 결과가 불명확하면 재시도 없이 Orca 복구 기록을 확인하세요. 읽기와 복구 종료 또는 미시작 확인 후 이 사본과 빈 전용 폴더만 삭제하세요.');
}
process.exitCode=result.status ?? 1;
