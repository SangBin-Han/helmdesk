// 결정 파일을 새 번호로 만든다. 번호가 겹치지 않게 이 명령으로만 만든다.
// 사용: node platform/new-decision.js <project> <task-id> "<asked_by>" <kind>
// kind: plan(계획 승인) merge(머지·배포·서버 변경) choice(방법·범위 선택) push(푸시·PR) access(접속·실행 허용) contact(사람에게 연락) other
// 출력: 만든 파일의 경로 한 줄. 그 파일을 고쳐서 나머지 칸을 채운 뒤 status: draft를 status: open으로 바꾼다.
// draft인 동안은 페이지와 sweep이 답할 결정으로 세지 않는다.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'));
const DIR = path.join(ROOT, 'decisions');
const [project, task, askedBy, kind] = process.argv.slice(2);
const KINDS = ['plan', 'merge', 'choice', 'push', 'access', 'contact', 'other'];
const fail = msg => { console.error(msg); process.exit(1); };

if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(project || '')) fail('usage: node platform/new-decision.js <project> <task-id> "<asked_by>" <kind>');
if (!fs.existsSync(path.join(ROOT, 'ledger', `${project}.md`))) fail(`no ledger for project "${project}"`);
if (!/^[A-Za-z0-9_-]{1,40}$/.test(task || '')) fail('task id is missing or has characters other than letters, digits, - and _');
const by = String(askedBy || '').replace(/[\r\n]/g, ' ').slice(0, 80);
if (!by) fail('asked_by is missing: "pm" or "worker (<task-id>)"');

if (!KINDS.includes(kind)) fail(`kind is missing or unknown. Use one of: ${KINDS.join(', ')}`);

const d = new Date();
const p2 = n => String(n).padStart(2, '0');
const at = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
const template = fs.readFileSync(path.join(DIR, '_template.md'), 'utf8');

// 번호는 decision-id.js가 정한다(AP-43에서 꺼냄). decisions/archive/(30일이 지나 tidy.js가 옮긴 결정)의 번호도 센다.
const made = require('./decision-id').createDecision(DIR, [path.join(DIR, 'archive')], id => template
  .replace(/^id:.*$/m, `id: ${id}`)
  .replace(/^project:.*$/m, `project: ${project}`)
  .replace(/^task:.*$/m, `task: ${task}`)
  .replace(/^kind:.*$/m, `kind: ${kind}`)
  // 빈 결정이 페이지에 뜨지 않게 draft로 만든다. 서버는 # 뒤를 주석으로 읽고 버린다.
  .replace(/^status:.*$/m, 'status: draft  # 내용을 다 채운 뒤 이 줄을 status: open 으로 바꾼다. 바꾸기 전에는 페이지에 보이지 않는다.')
  .replace(/^asked_by:.*$/m, `asked_by: ${by}`)
  .replace(/^asked_at:.*$/m, `asked_at: ${at}`));
if (made) { console.log(made.file); process.exit(0); }
fail('could not find a free decision number');
