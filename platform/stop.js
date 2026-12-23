// 종료 점검 스크립트. PC를 끄기 전에 실행한다: node platform/stop.js
// 워커를 멈추고, PM과 CoS가 남은 일을 파일에 적었는지 확인한다. PC를 끄지는 않는다.
'use strict';
const fs = require('fs');
const path = require('path');
// 포트: PORT → settings/device.json의 port(AP-43) → 4517. server.js와 같은 순서다.
const devicePort = () => { try { const p = JSON.parse(fs.readFileSync(path.join(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'), 'settings', 'device.json'), 'utf8')).port; return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 0; } catch { return 0; } };
const URL_BASE = `http://127.0.0.1:${process.env.PORT || devicePort() || 4517}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method) {
  try {
    const r = await fetch(`${URL_BASE}/api/shutdown`, { method, headers: { 'Content-Type': 'application/json', 'X-Decision-Page': '1' }, body: method === 'POST' ? '{}' : undefined, signal: AbortSignal.timeout(8000) });
    return await r.json();
  } catch { return null; }
}
const line = s => {
  const pm = s.pms.map(p => `${p.project} ${p.done ? '완료' : '기다리는 중'}`).join(', ') || '실행 중인 PM 없음';
  const orch = !s.orchestrator ? (s.running ? 'PM을 기다린 뒤 요청' : '요청하지 않음') : s.orchestrator.done ? '완료' : '기다리는 중';
  return `PM: ${pm} | CoS: ${orch}`;
};

(async () => {
  const first = await call('POST');
  if (!first) { console.log('페이지 서버가 꺼져 있어 점검하지 못했습니다. 실행 중인 에이전트가 없다면 꺼도 됩니다.'); process.exit(1); }
  if (first.started === false) { console.log(`점검을 시작하지 못했습니다. ${first.reason || ''}`); process.exit(1); }
  console.log('종료 점검을 시작했습니다. 워커가 멈추고 PM이 보고를 쓸 때까지 기다립니다. (최대 15분)');
  let last = '';
  let s = null;
  for (let i = 0; i < 100; i++) {
    await sleep(10000);
    s = await call('GET');
    if (!s) { console.log('페이지 서버가 응답하지 않습니다.'); process.exit(1); }
    const now = line(s);
    if (now !== last) { console.log(now); last = now; }
    if (s.done) break;
  }
  const late = [...s.pms.filter(p => !p.done).map(p => `${p.project} PM`), ...(s.orchestrator && !s.orchestrator.done ? ['CoS'] : [])];
  console.log('');
  if (s.note) console.log(`전달 실패: ${s.note}`);
  if (s.inProgress.length) console.log(`장부에 진행 중으로 남은 작업: ${s.inProgress.map(t => `${t.id} (${t.project})`).join(', ')}. 다음에 시작하면 PM이 다시 배정합니다.`);
  if (late.length) console.log(`응답하지 않은 세션: ${late.join(', ')}. 그 터미널을 확인하세요. 권한 요청에서 멈춰 있을 수 있습니다.`);
  else console.log('꺼도 됩니다.');
})();
