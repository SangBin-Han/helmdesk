// 설치 때 연동 설정을 저장한다 (AP-42, D168). 설치 스크립트(setup.ps1, setup.sh)의 integrations 단계가 부른다.
//   node platform/setup-settings.js --code github|none --mail gmail|none --chat slack|none --docs notion|none [--apply]
// --apply가 없으면 저장할 내용만 출력한다(개발 기준 4절 1번). 있으면 platform/integrations의 save()로 저장한다.
// 데이터 폴더: AI_TEAM_ROOT, 없으면 이 파일의 위 폴더(개발 기준 4절 3번).
// 값 검사는 레지스트리(CONNECTORS, KINDS)로 한다. 미리 보기에서도 같은 검사를 해서 틀린 값이면 --apply 없이도 멈춘다.
'use strict';
const path = require('path');
const integrations = require('./integrations');

const ROOT = path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'));
const OPTS = integrations.KINDS.map(k => k.id); // code, mail, chat, docs

function fail(msg) { console.error(`멈춤: ${msg}`); process.exit(1); }

const args = process.argv.slice(2);
const body = {};
let apply = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--apply') { apply = true; continue; }
  const m = /^--([a-z]+)$/.exec(a);
  if (!m || !OPTS.includes(m[1])) fail(`모르는 옵션입니다: ${a.slice(0, 40)}. 쓸 수 있는 옵션: ${OPTS.map(o => `--${o}`).join(' ')} --apply`);
  if (i + 1 >= args.length) fail(`--${m[1]} 뒤에 값이 없습니다.`);
  body[m[1]] = args[++i];
}
if (!Object.keys(body).length) fail(`고를 값이 없습니다. 예: --code github --mail none --chat slack --docs none`);

// 미리 보기와 저장이 같은 검사를 쓰게, save()와 같은 규칙으로 먼저 확인한다.
for (const k of integrations.KINDS) {
  const v = body[k.id];
  if (v === undefined) continue;
  const ok = v === 'none' || integrations.CONNECTORS.some(c => c.id === v && c.kind === k.id);
  if (!ok) {
    const choices = integrations.CONNECTORS.filter(c => c.kind === k.id).map(c => c.id).concat('none');
    fail(`${k.name}(--${k.id}) 값이 틀립니다. 고를 수 있는 값: ${choices.join(', ')}`);
  }
}

const cur = integrations.load(ROOT);
const names = id => (integrations.CONNECTORS.find(c => c.id === id) || { name: '없음' }).name;
console.log(`데이터 폴더: ${ROOT}`);
for (const k of integrations.KINDS) {
  const v = body[k.id] === undefined ? cur[k.id] : body[k.id];
  console.log(`- ${k.name}: ${names(v)}${body[k.id] === undefined ? ' (지금 값 그대로)' : ''}`);
}
if (!apply) {
  console.log('미리 보기입니다. 아직 저장하지 않았습니다. 맞으면 같은 명령에 --apply를 붙여 다시 실행하세요.');
  process.exit(0);
}
const [code, res] = integrations.save(ROOT, body);
if (code !== 200) fail(res.error || '저장하지 못했습니다.');
console.log(`저장했습니다: ${path.relative(ROOT, integrations.file(ROOT))}`);
