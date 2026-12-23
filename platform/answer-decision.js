#!/usr/bin/env node
// 채팅 답 기록 명령 (AP-68, D262). 오케스트레이터나 PM이 사람의 채팅 답을 결정 파일에 옮겨 적을 때 쓴다. 손으로 Edit 하지 않는다.
//   node platform/answer-decision.js <id> --choice <n> [--memo "<글>"] --quote "<사용자 원문>" --by orchestrator|pm
// 이미 답한 결정, draft 결정에는 쓰지 않고 먼저 기록된 답을 출력한 뒤 종료 코드 1로 끝난다. 파일이 없거나 형식이 틀려도 종료 코드 1, 사용법 오류는 종료 코드 2다.
// PM에게 알리지 않는다. 알림은 규칙 파일대로 부르는 쪽이 보낸다.
'use strict';
const path = require('path');
const { write } = require('./decision-answer');

const ROOT = path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'));
const USAGE = 'usage: node platform/answer-decision.js <id> --choice <n> [--memo "<text>"] --quote "<the human\'s words>" --by orchestrator|pm';

function parseArgs(argv) {
  const out = { id: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const key = { '--choice': 'choice', '--memo': 'memo', '--quote': 'quote', '--by': 'by' }[a];
    if (key) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      out[key] = argv[++i];
    } else if (!out.id && /^D\d{3,}$/.test(a)) out.id = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.id) throw new Error('decision id (D123) is required');
  if (out.choice != null && !/^[1-9]\d*$/.test(out.choice)) throw new Error('--choice must be an option number');
  if (out.choice == null && !out.memo) throw new Error('--choice or --memo is required');
  if (!['orchestrator', 'pm'].includes(out.by)) throw new Error('--by must be orchestrator or pm');
  if (!String(out.quote || '').trim()) throw new Error('--quote is required');
  return out;
}

function main(argv) {
  let a;
  try { a = parseArgs(argv); } catch (e) { console.error(`${e.message}\n${USAGE}`); return 2; }
  const file = path.join(ROOT, 'decisions', `${a.id}.md`);
  const r = write(file, { choice: a.choice, memo: a.memo, quote: a.quote, by: a.by, via: 'chat' });
  if (!r.ok) {
    console.error(`Decision ${a.id} not recorded: ${r.error}`);
    if (r.recorded) console.error(`Recorded answer: via ${r.recorded.via || '-'}, at ${r.recorded.at || '-'}, status ${r.recorded.status}, first line: ${r.recorded.first || '-'}`);
    return 1;
  }
  console.log(`Decision ${a.id} answered (via chat, recorded by ${a.by}).`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { parseArgs, main };
