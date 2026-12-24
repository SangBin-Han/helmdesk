// 지금 페이지 서버를 다시 시작해도 되는가 (AP-67). 페이지의 한 줄과 자동 재시작(AP-66)이 같은 함수를 쓴다.
// 이 모듈은 파일이나 Orca를 읽지 않는다. 서버가 값을 모아 snapshot으로 넘긴다.
//
// snapshot:
//   workers  실행 중인 워커 수. null이면 Orca 상태를 모르는 것이다.
//   leads    실행 중인 팀장 수. null이면 모름.
//   drafts   작성 중인 결정(status: draft) 수. null이면 모름.
//   jobs     서버가 지금 하는 일. JOB_LABELS의 키 가운데 참인 것.
// AP-66(D263)이 더한 값. 키가 없으면 그 조건은 보지 않는다. null이면 모름으로 보고 "안전하지 않음"이라고 답한다.
//   taskWrite      장부(ledger/*.md)나 보고서(runs/*/report.md)가 최근 2분 안에 바뀌었는가.
//   decisionWrite  decisions/*.md가 최근 2분 안에 바뀌었는가.
//   editing        페이지가 최근 60초 안에 "저장하지 않은 입력 있음"을 알렸는가.
//   recentRequest  페이지의 쓰기 요청이 최근 60초 안에 있었는가.
//   syncPaused     다른 기기가 동기화 잠금을 가졌는가.
// workers, leads, drafts는 값이 없거나 숫자가 아니면 모름으로 보고 "안전하지 않음"이라고 답한다.
// 답을 기다리는 결정과 워커 없는 진행 중 작업은 재시작 뒤에도 그대로 남으므로 막지 않는다.
'use strict';

const JOB_LABELS = { sync: '동기화 중', shutdown: '종료 점검 중', team: '팀 변경 중',
  digest: '하루 정리 요청 중', tidy: '하루 정리 실행 중', collect: '수집 중', prs: 'PR 점검 중' };
const FLAG_LABELS = { taskWrite: '작업 기록 쓰는 중', decisionWrite: '결정 파일 쓰는 중', editing: '페이지에서 입력 중',
  recentRequest: '방금 저장함', syncPaused: '다른 기기가 동기화 잠금을 가짐' };
const FLAG_UNKNOWN = { taskWrite: '작업 기록 상태 모름', decisionWrite: '결정 파일 상태 모름', editing: '페이지 입력 상태 모름',
  recentRequest: '저장 요청 상태 모름', syncPaused: '동기화 잠금 상태 모름' };
// 만든 지 30분이 지나도 draft인 결정은 버려진 것으로 본다. server.js의 staleDraft와 같은 기준이다.
const STALE_DRAFT_MS = 30 * 60000;

function restartSafety(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const count = v => (Number.isInteger(v) && v >= 0 ? v : null);
  const workers = count(s.workers), leads = count(s.leads), drafts = count(s.drafts);
  const reasons = [];
  if (workers === null || leads === null) reasons.push('워커 상태 모름');
  if (workers) reasons.push(`워커 ${workers}명 실행 중`);
  if (leads) reasons.push(`팀장 ${leads}명 실행 중`);
  if (drafts === null) reasons.push('결정 상태 모름');
  else if (drafts) reasons.push(`결정 작성 중 ${drafts}건`);
  const jobs = s.jobs && typeof s.jobs === 'object' ? s.jobs : {};
  if ('collect' in jobs && jobs.collect == null) reasons.push('수집 상태 모름');
  for (const [key, label] of Object.entries(JOB_LABELS)) if (jobs[key]) reasons.push(label);
  for (const [key, label] of Object.entries(FLAG_LABELS)) {
    if (!(key in s)) continue;
    if (typeof s[key] !== 'boolean') reasons.push(FLAG_UNKNOWN[key]);
    else if (s[key]) reasons.push(label);
  }
  return { safe: reasons.length === 0, reasons };
}

// 결정 목록에서 작성 중인 결정 수를 센다. 시각이 없는 draft도 센다.
function countDrafts(decisions, now = Date.now()) {
  if (!Array.isArray(decisions)) return null;
  return decisions.filter(d => d && d.status === 'draft' && !(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(d.asked_at || '')
    && now - new Date(d.asked_at.replace(' ', 'T')).getTime() > STALE_DRAFT_MS)).length;
}

module.exports = { restartSafety, countDrafts, JOB_LABELS, FLAG_LABELS };
