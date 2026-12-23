// 환경마다 달라지는 값: 역할별 AI 서비스, Orca 실행 파일 위치.
// 새 세션은 platform/config.json에 지정한 서비스와 Codex 역할 설정을 확인하고 시작한다.
// agents는 서비스별 실행 대상을, codex는 각 역할의 model과 effort를 정한다.
// agents의 값은 `orca agent installed`가 보여 주는 id다. 비밀 값은 이 파일에 적지 않는다.
'use strict';
const fs = require('fs');
const path = require('path');

const ROLES = ['orchestrator', 'pm', 'worker', 'collector'];
const WORKER_ROLES = ['worker', 'complex', 'review', 'security', 'reassess', 'research'];
const local = process.env.AI_TEAM_LOCAL === '1';
const configFile = local ? path.join(process.env.AI_TEAM_ROOT, 'platform', 'config.json') : process.env.AI_TEAM_CONFIG || path.join(__dirname, 'config.json');
let cfg = {};
// AP-81: AI_TEAM_CONFIG: 테스트가 이 PC의 설정과 무관한 시험용 설정을 쓸 때만 지정한다.
try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')) || {}; } catch { /* 시작할 때 설정 오류를 알린다. */ }
if (local && !ROLES.every(role => typeof cfg.agents?.[role] === 'string' && /^[a-z0-9][a-z0-9-]{0,30}$/.test(cfg.agents[role]))) {
  throw Error('프로필의 platform/config.json에서 역할별 agents를 확인하세요.');
}
const AGENTS = {};
for (const r of ROLES) {
  const v = cfg.agents && cfg.agents[r];
  AGENTS[r] = typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,30}$/.test(v) ? v : 'claude';
}

function launchArgs(role, agent) {
  const service = WORKER_ROLES.includes(role) ? 'worker' : role;
  if (!ROLES.includes(service) || cfg.agents?.[service] !== AGENTS[service]) {
    throw new Error(`platform/config.json의 agents 설정을 확인하세요: ${service}`);
  }
  if (agent === undefined) agent = AGENTS[service];
  if (agent === 'antigravity' && role === 'orchestrator') {
    const { model, effort } = cfg.antigravity?.orchestrator || {};
    if (model !== 'gemini-4-neon' || !['low', 'medium', 'high', 'xhigh'].includes(effort)) {
      throw new Error('platform/config.json의 antigravity.orchestrator 설정을 확인하세요.');
    }
    return ['--agent', agent, '--model', model, '--effort', effort];
  }
  if (agent !== 'codex') return ['--agent', agent];
  const { model, effort } = cfg.codex?.[role] || {};
  if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(model) || !['low', 'medium', 'high'].includes(effort)) {
    throw new Error(`platform/config.json의 codex.${role}에 model과 effort가 필요합니다.`);
  }
  return ['--agent', agent, '--model', model, '--effort', effort];
}
const ORCA = process.env.ORCA_EXE || (typeof cfg.orca === 'string' && cfg.orca) ||
  (process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : 'orca');
// AP-92: 장부에 `저장소#번호`만 적힌 PR의 GitHub 소유자(조직이나 계정). 없으면 빈 값이고, 서버는 장부의 GitHub 주소에서 소유자를 찾는다.
const GITHUB_OWNER = typeof cfg.githubOwner === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(cfg.githubOwner) ? cfg.githubOwner : '';
// Claude Code가 세션 기록 폴더 이름을 만드는 방식: 경로에서 글자와 숫자가 아닌 것을 '-'로 바꾼다.
const claudeDirName = p => path.resolve(p).replace(/[^A-Za-z0-9]/g, '-');

module.exports = { configFile, AGENTS, ORCA, ROLES, WORKER_ROLES, GITHUB_OWNER, launchArgs, claudeDirName };
