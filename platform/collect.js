// 알림 수집. 다른 사람이 Slack, Gmail, Notion에서 사용자에게 요청한 일을 "지시 초안"으로 만든다.
//   node platform/collect.js start          수집 세션을 켠다 (페이지 서버가 실행한다)
//   node platform/collect.js seen           수집 세션이 실행: 검색 시작 시각과 이미 초안이 있는 메시지 목록
//   node platform/collect.js draft <json>   수집 세션이 실행: 초안 하나를 requests/에 만든다
//   node platform/collect.js brief <json>   수집 세션이 실행: Slack 알림 채널 브리핑 한 건을 reports/alerts/날짜.jsonl에 덧붙인다
//   node platform/collect.js result <출처> <ok|auth|error> <읽은 건수> ["오류 요약"]  수집 세션이 실행: 출처 하나의 결과를 기록한다(AP-36)
//   node platform/collect.js done <n> [출처] 수집 세션이 실행: 이번 수집이 끝났음을 기록한다(실패한 출처는 시각을 옮기지 않는다)
//   node platform/collect.js prompt         수집 세션에 줄 시작 프롬프트를 출력만 한다(시험용, AP-37)
// 어떤 출처를 읽을지는 연동 설정(platform/integrations, settings/integrations.json)이 정한다(AP-37). 꺼진 출처는 읽지도 기록하지도 않는다.
// 초안은 status: draft이다. 사용자가 상황판에서 "지시로 보내기"를 눌러야 CoS에 전달된다.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = process.env.AI_TEAM_ROOT || path.resolve(__dirname, '..');
const { ORCA, launchArgs } = require('./config');
const integ = require('./integrations');
const REQ_DIR = path.join(ROOT, 'requests');
const STATE = path.join(REQ_DIR, 'collect-state.json');
const TERM_RE = /term_[0-9a-f-]{32,36}/;
// 출처별 source id와 링크 형식. source 칸이 없는 초안은 slack으로 본다.
const SOURCES = {
  slack: { id: /^[A-Z0-9]{6,}:\d{6,}\.\d+$/, idHint: '<채널 id>:<메시지 ts>', link: /^https:\/\/[a-z0-9-]+\.slack\.com\//, linkHint: 'Slack 주소' },
  gmail: { id: /^gmail:[0-9a-f]{10,24}$/, idHint: 'gmail:<메시지 id>', link: /^https:\/\/mail\.google\.com\//, linkHint: 'mail.google.com 주소' },
  notion: { id: /^notion:(comment|assign|mention):[0-9a-f-]{32,36}$/, idHint: 'notion:comment:<댓글 id>, notion:assign:<페이지 id>, notion:mention:<페이지 id>', link: /^https:\/\/((www\.|app\.)?notion\.(so|com))\//, linkHint: 'notion.so 또는 notion.com 주소' },
};

// 검색 구간을 따로 두는 것: 초안 출처 셋과 알림 브리핑(alerts). alerts는 초안 출처가 아니다.
const WINDOWS = [...Object.keys(SOURCES), 'alerts'];
// 이번 실행에서 켜진 출처(연동 설정). 순서는 Slack, Gmail, Notion, 알림 요약.
const ACTIVE = integ.sourcesOn(ROOT);
const SOURCE_NAMES = { slack: 'Slack', gmail: 'Gmail', notion: 'Notion', alerts: 'the Slack alert briefing' };
function startPrompt() {
  const names = ACTIVE.map(s => SOURCE_NAMES[s]);
  const off = WINDOWS.filter(s => !ACTIVE.includes(s)).map(s => SOURCE_NAMES[s]);
  return `You are the inbox collector. Read ${path.join(ROOT, 'harness', 'collector.md')} and follow it exactly. Sources that are on: ${names.join(', ')}.`
    + (off.length ? ` Sources that are off (do not read them, do not run result for them): ${off.join(', ')}.` : '') + ' Start now.';
}
const ALERTS_DIR = path.join(ROOT, 'reports', 'alerts');
const ALERT_CHANNELS = ['health-check', 'aws-alerts'];
// AP-92: 위 두 값은 브리핑의 묶음 키다. 실제로 읽는 Slack 채널 이름은 PC마다 다르므로 settings/alert-channels.json
// ({ "health-check": "#채널", "aws-alerts": "#채널" }, git에 올리지 않는다)에서 읽고, 없으면 키와 같은 이름을 쓴다.
function alertSettings() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'settings', 'alert-channels.json'), 'utf8')) || {}; } catch { /* 없으면 기본 이름 */ }
  return raw && typeof raw === 'object' ? raw : {};
}
// 알림 주소가 개발·시험 주소인지 판정하는 표지. 기본 표지 말고 PC마다 다른 개발 서버 이름은
// settings/alert-channels.json의 "devMarkers"(문자열 배열, 10개까지)에 둔다. 글자, 숫자, . _ - 만 받는다.
const DEV_MARKERS = ['-dev', 'dev.', 'stg'];
function devMarkers() {
  const set = alertSettings().devMarkers;
  const extra = Array.isArray(set) ? set : [];
  const ok = extra.filter(v => typeof v === 'string' && /^[A-Za-z0-9._-]{2,40}$/.test(v)).slice(0, 10);
  return [...new Set([...DEV_MARKERS, ...ok])];
}
function alertChannelNames() {
  const raw = alertSettings();
  return ALERT_CHANNELS.map(k => {
    const v = typeof raw[k] === 'string' ? raw[k].trim().replace(/^#/, '') : '';
    // Slack 채널 이름: 소문자, 숫자, 한글 같은 글자와 . _ - 만, 80자까지. 공백과 기호가 있으면 기본 이름을 쓴다.
    return `${k}=#${/^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}._-]{0,79}$/u.test(v) ? v : k}`;
  });
}
const ALERT_STATUS = ['ongoing', 'recovered', 'repeated', 'unclear', 'normal'];
const TASK_ID = /^[A-Z]{1,6}-\d{1,4}$/;
// 출처별 결과(AP-36). auth는 로그인이 끊긴 것이라 화면에 "재연동 필요"를 보인다.
const RESULT = ['ok', 'auth', 'error'];
// 오류 요약: 줄바꿈과 제어·양방향 문자를 지우고 120자로 자른다. 메일 주소, ARN, 12자리 숫자, 긴 토큰 모양은 받지 않는다.
function cleanReason(v) {
  const t = String(v || '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim().slice(0, 120);
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(t)) fail('오류 요약에 메일 주소가 있습니다. 짧은 이유만 쓰세요.');
  if (/arn:/i.test(t) || /(^|\D)\d{12}(\D|$)/.test(t) || /[A-Za-z0-9_\-]{32,}/.test(t)) fail('오류 요약에 id나 비밀 값으로 보이는 글이 있습니다. 짧은 이유만 쓰세요.');
  return t;
}
// 이번 수집(startedAt 뒤)에 출처별로 만든 초안 수. asked_by: collector (<출처>)인 requests/ 파일을 센다.
function draftCounts(startedAt) {
  const out = {};
  if (!startedAt) return out;
  const from = stamp(new Date(startedAt));
  let names = [];
  try { names = fs.readdirSync(REQ_DIR).filter(n => /^R-.*\.md$/.test(n)); } catch { return out; }
  for (const n of names) {
    let t = '';
    try { t = fs.readFileSync(path.join(REQ_DIR, n), 'utf8'); } catch { continue; }
    const src = (t.match(/^asked_by:\s*collector \((\w+)\)/m) || [])[1];
    const at = (t.match(/^asked_at:\s*(.+?)\s*$/m) || [])[1];
    if (src && at && at >= from) out[src] = (out[src] || 0) + 1;
  }
  return out;
}

function fail(msg) { console.log(msg); process.exit(1); }
function orca(args) {
  const r = spawnSync(ORCA, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` };
}
function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } }
function writeState(patch) { fs.mkdirSync(REQ_DIR, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify({ ...readState(), ...patch }, null, 2), 'utf8'); }
const two = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
function lastBrief() {
  // 가장 최근의 읽을 수 있는 줄. 깨진 줄과 빈 파일은 건너뛰고 앞으로 물러난다.
  let files = [];
  try { files = fs.readdirSync(ALERTS_DIR).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse(); } catch { return null; }
  for (const f of files) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(ALERTS_DIR, f), 'utf8').split('\n').filter(Boolean); } catch { continue; }
    for (let i = lines.length - 1; i >= 0; i--) { try { const b = JSON.parse(lines[i]); if (b && b.at) return b; } catch { /* 깨진 줄 */ } }
  }
  return null;
}
function seenIds() {
  let names = [];
  try { names = fs.readdirSync(REQ_DIR).filter(n => /^R-.*\.md$/.test(n)); } catch { return []; }
  return names.map(n => (fs.readFileSync(path.join(REQ_DIR, n), 'utf8').match(/^source_id:\s*(\S+)/m) || [])[1]).filter(Boolean);
}

const cmd = process.argv[2];

if (cmd === 'prompt') {
  if (!ACTIVE.length) fail('켜진 인박스 출처가 없습니다.');
  console.log(startPrompt());
} else if (cmd === 'start') {
  if (!ACTIVE.length) fail('켜진 인박스 출처가 없습니다. 연동 설정에서 출처를 켜세요.');
  const agentArgs = launchArgs('collector');
  const st = readState();
  let live = new Set();
  try { live = new Set(JSON.parse(orca(['terminal', 'list', '--json']).out).result.terminals.filter(t => t.connected !== false).map(t => t.handle)); } catch { fail('Orca에 연결하지 못했습니다.'); }
  if (st.terminal && live.has(st.terminal)) {
    // 30분 넘게 켜져 있으면 멈춘 것으로 보고 닫는다.
    if (Date.now() - new Date(st.startedAt || 0).getTime() < 30 * 60000) fail(`인박스 세션이 이미 실행 중입니다: ${st.terminal}`);
    orca(['terminal', 'close', '--terminal', st.terminal, '--json']);
  }
  const dir = path.join(ROOT, 'workspaces', 'inbox');
  fs.mkdirSync(dir, { recursive: true });
  const add = orca(['repo', 'add', '--path', dir, '--kind', 'folder', '--json']);
  if (!add.ok) fail(`워크스페이스를 등록하지 못했습니다.\n${add.out.slice(0, 300)}`);
  const prompt = startPrompt();
  const r = orca(['agent', 'launch', ...agentArgs, '--surface', 'terminal', '--worktree', `path:${dir}`, '--prompt', prompt, '--json']);
  const handle = (r.out.match(TERM_RE) || [])[0];
  if (!r.ok || !handle) fail(`인박스 세션을 시작하지 못했습니다.\n${r.out.slice(0, 300)}`);
  writeState({ terminal: handle, startedAt: new Date().toISOString(), running: true, note: '', results: {} });
  orca(['terminal', 'rename', '--terminal', handle, '--title', '인박스', '--json']);
  console.log(`인박스 세션 시작: ${handle}`);
} else if (cmd === 'seen') {
  const st = readState();
  // 처음에는 이틀 전부터, 그 뒤로는 그 출처의 마지막 성공 수집 10분 전부터 읽는다(겹치는 부분은 source id로 걸러낸다).
  // 실패가 이어져도 이틀보다 오래 전부터 읽지는 않는다.
  const floor = Date.now() - 2 * 86400000;
  console.log(`sources: ${ACTIVE.join(' ') || '-'} (off: ${WINDOWS.filter(s => !ACTIVE.includes(s)).join(' ') || '-'})`);
  for (const src of ACTIVE) {
    const last = (st.sourceAt || {})[src] || st.lastAt;
    const since = new Date(Math.max(floor, last ? new Date(last).getTime() - 10 * 60000 : floor));
    console.log(`since ${src}: ${stamp(since)} (unix ${Math.floor(since.getTime() / 1000)}, date ${stamp(since).slice(0, 10).replace(/-/g, '/')})`);
  }
  const ids = seenIds();
  console.log(`seen (${ids.length}): ${ids.slice(-400).join(' ') || '-'}`);
  if (ACTIVE.includes('alerts')) {
    console.log(`alert channels: ${alertChannelNames().join(' ')}`);
    console.log(`dev markers: ${devMarkers().join(' ')}`);
  }
  // 직전 브리핑의 묶음. "두 번 연달아 나온 노란색 트래픽"을 판정할 때 쓴다.
  const prev = lastBrief();
  console.log(`previous brief: ${prev ? `${prev.at} ${(prev.groups || []).map(g => `${g.channel}|${g.key}|${g.status}`).join('; ') || '-'}` : '-'}`);
} else if (cmd === 'draft') {
  let d;
  try { d = JSON.parse(fs.readFileSync(process.argv[3] || '', 'utf8').replace(/^﻿/, '')); } catch { fail('JSON 파일을 읽지 못했습니다. 경로와 형식을 확인하세요.'); }
  const need = ['sourceId', 'link', 'from', 'where', 'at', 'summary', 'instruction'];
  for (const k of need) if (typeof d[k] !== 'string' || !d[k].trim()) fail(`${k} 칸이 비어 있습니다. 필요한 칸: ${need.join(', ')}`);
  for (const k of ['from', 'where', 'summary', 'instruction']) if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(d[k])) fail(`${k} 칸에 메일 주소가 있습니다. 이름이나 요약으로 바꾸세요.`);
  const source = d.source == null ? 'slack' : String(d.source).trim();
  const rule = SOURCES[source];
  if (!rule) fail(`source는 ${Object.keys(SOURCES).join(', ')} 중 하나입니다.`);
  // 알림 요약에서 나온 초안도 source가 slack이다. 그래서 slack 초안은 알림 요약만 켜져 있어도 받는다.
  if (!ACTIVE.includes(source) && !(source === 'slack' && ACTIVE.includes('alerts'))) fail(`${source}는 꺼진 출처입니다. 꺼진 출처의 초안은 만들지 않습니다.`);
  if (!rule.id.test(d.sourceId)) fail(`${source}의 sourceId는 ${rule.idHint} 형식입니다.`);
  if (!rule.link.test(d.link)) fail(`${source}의 link는 ${rule.linkHint}여야 합니다.`);
  if (d.instruction.length > 1000 || d.summary.length > 300) fail('summary는 300자, instruction은 1000자까지입니다. 원문을 옮기지 말고 요약하세요.');
  if (seenIds().includes(d.sourceId)) { console.log(`이미 초안이 있는 메시지입니다: ${d.sourceId}`); process.exit(0); }
  const one = v => String(v).replace(/[\r\n\u2028\u2029]+/g, ' ').trim().slice(0, 200);
  const body = v => String(v).replace(/\r\n/g, '\n').split('\n').map(l => (/^(## |---\s*$)/.test(l) ? ' ' + l : l)).join('\n').trim();
  fs.mkdirSync(REQ_DIR, { recursive: true });
  const now = new Date();
  const base = `R-${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  let id = base;
  for (let i = 2; fs.existsSync(path.join(REQ_DIR, `${id}.md`)); i++) id = `${base}-${i}`;
  fs.writeFileSync(path.join(REQ_DIR, `${id}.md`), [
    '---', `id: ${id}`, `asked_at: ${stamp(now)}`, `asked_by: collector (${source})`, 'status: draft', `source: ${source}`, `source_id: ${d.sourceId}`,
    `link: ${one(d.link)}`, `from: ${one(d.from)}`, `where: ${one(d.where)}`, `sent_at: ${one(d.at)}`, '---', '',
    '## 출처 요약', body(d.summary), '', '## 지시', body(d.instruction), '', '## 처리', ''].join('\n'), { encoding: 'utf8', flag: 'wx' });
  console.log(`초안을 만들었습니다: ${id}`);
} else if (cmd === 'brief') {
  let d;
  try { d = JSON.parse(fs.readFileSync(process.argv[3] || '', 'utf8').replace(/^\uFEFF/, '')); } catch { fail('JSON 파일을 읽지 못했습니다. 경로와 형식을 확인하세요.'); }
  if (!d || typeof d !== 'object' || Array.isArray(d)) fail('JSON은 객체여야 합니다.');
  // 글자 칸에는 메일 주소, ARN, AWS 계정 번호(12자리)를 넣지 않는다. 링크 칸은 Slack 주소만 받는다(링크의 긴 숫자는 메시지 ts라서 검사하지 않는다).
  const text = (v, name, max) => {
    if (v == null || v === '') return '';
    if (typeof v !== 'string') fail(`${name} 칸은 글자여야 합니다.`);
    // 줄바꿈, 제어 문자(터미널 이스케이프), 양방향·제로폭 문자를 지운다. 봇 메시지에서 온 글이라 seen 출력과 화면에 그대로 나가지 않게 한다.
    const t = v.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim();
    if (t.length > max) fail(`${name} 칸은 ${max}자까지입니다. 원문을 옮기지 말고 요약하세요.`);
    if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(t)) fail(`${name} 칸에 메일 주소가 있습니다.`);
    if (/arn:/i.test(t)) fail(`${name} 칸에 ARN이 있습니다. 서비스나 경보 이름만 쓰세요.`);
    if (/(^|\D)\d{12}(\D|$)/.test(t)) fail(`${name} 칸에 계정 번호로 보이는 12자리 숫자가 있습니다.`);
    return t;
  };
  const link = (v, name) => {
    if (v == null || v === '') return '';
    if (typeof v !== 'string' || !SOURCES.slack.link.test(v) || /[\s"<>]/.test(v) || v.length > 300) fail(`${name} 칸은 Slack 주소여야 합니다.`);
    return v;
  };
  const tasks = (v, name) => {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > 5 || v.some(x => typeof x !== 'string' || !TASK_ID.test(x))) fail(`${name} 칸은 AB-01 같은 과업 번호 목록(5개까지)입니다.`);
    return [...new Set(v)];
  };
  const list = (v, name, max) => {
    if (v == null) return [];
    if (!Array.isArray(v)) fail(`${name} 칸은 목록이어야 합니다.`);
    if (v.length > max) fail(`${name} 칸은 ${max}개까지입니다.`);
    return v;
  };
  // env: 알림 대상 주소가 운영인지 개발인지(AP-29). 없으면 unknown으로 둔다.
  const env = (v, name) => {
    if (v == null || v === '') return 'unknown';
    if (!['prod', 'dev', 'unknown'].includes(v)) fail(`${name}은 prod, dev, unknown 중 하나입니다.`);
    return v;
  };
  const since = text(d.since, 'since', 40);
  if (!since) fail('since 칸이 비어 있습니다. seen이 출력한 since alerts 값을 쓰세요.');
  const groups = list(d.groups, 'groups', 60).map((g, i) => {
    const n = `groups[${i}]`;
    if (!g || typeof g !== 'object') fail(`${n}는 객체여야 합니다.`);
    if (!ALERT_CHANNELS.includes(g.channel)) fail(`${n}.channel은 ${ALERT_CHANNELS.join(', ')} 중 하나입니다.`);
    if (!ALERT_STATUS.includes(g.status)) fail(`${n}.status는 ${ALERT_STATUS.join(', ')} 중 하나입니다.`);
    const key = text(g.key, `${n}.key`, 120);
    if (!key) fail(`${n}.key가 비어 있습니다.`);
    const count = Number(g.count);
    if (!Number.isInteger(count) || count < 0 || count > 10000) fail(`${n}.count는 0 이상의 정수입니다.`);
    return { channel: g.channel, key, status: g.status, count, duration: text(g.duration, `${n}.duration`, 40), first: text(g.first, `${n}.first`, 20),
      last: text(g.last, `${n}.last`, 20), tasks: tasks(g.tasks, `${n}.tasks`), summary: text(g.summary, `${n}.summary`, 300), link: link(g.link, `${n}.link`), env: env(g.env, `${n}.env`) };
  });
  const check = list(d.check, 'check', 20).map((c, i) => {
    const n = `check[${i}]`;
    if (!c || typeof c !== 'object') fail(`${n}는 객체여야 합니다.`);
    const t = text(c.text, `${n}.text`, 300);
    if (!t) fail(`${n}.text가 비어 있습니다.`);
    // keys: 이 항목과 같은 대상인 groups의 key 목록(AP-29). 없어도 받는다(옛 형식). 있으면 이번 groups에 있는 key여야 한다.
    const keys = [...new Set(list(c.keys, `${n}.keys`, 10).map((k, j) => text(k, `${n}.keys[${j}]`, 120)).filter(Boolean))];
    const miss = keys.find(k => !groups.some(g => g.key === k));
    if (miss) fail(`${n}.keys의 "${miss}"가 groups의 key에 없습니다.`);
    return { text: t, keys, howto: text(c.howto, `${n}.howto`, 120), tasks: tasks(c.tasks, `${n}.tasks`), link: link(c.link, `${n}.link`) };
  });
  const normal = list(d.normal, 'normal', 20).map((x, i) => text(x, `normal[${i}]`, 200)).filter(Boolean);
  const failed = list(d.failed, 'failed', 2).map(x => { if (!ALERT_CHANNELS.includes(x)) fail(`failed는 ${ALERT_CHANNELS.join(', ')} 중에서 고릅니다.`); return x; });
  const more = text(d.more, 'more', 200);
  const now = new Date();
  const line = JSON.stringify({ at: stamp(now), since, check, groups, normal, failed, more });
  if (line.length > 60000) fail('브리핑이 너무 깁니다. 묶음을 줄이고 요약을 짧게 쓰세요.');
  fs.mkdirSync(ALERTS_DIR, { recursive: true });
  fs.appendFileSync(path.join(ALERTS_DIR, `${stamp(now).slice(0, 10)}.jsonl`), line + '\n', 'utf8');
  console.log(`브리핑을 기록했습니다: 확인할 것 ${check.length}건, 묶음 ${groups.length}개`);
} else if (cmd === 'result') {
  // result <출처> <ok|auth|error> <읽은 건수> ["오류 요약"]: 출처 하나를 끝낼 때마다 한 번 실행한다.
  const [src, status, count, ...rest] = process.argv.slice(3);
  if (!WINDOWS.includes(String(src).toLowerCase())) fail(`출처는 ${WINDOWS.join(', ')} 중 하나입니다.`);
  if (!ACTIVE.includes(String(src).toLowerCase())) fail(`${src}는 꺼진 출처입니다. 꺼진 출처는 읽지 않고 기록하지 않습니다.`);
  if (!RESULT.includes(String(status).toLowerCase())) fail(`결과는 ${RESULT.join(', ')} 중 하나입니다.`);
  const read = Number(count);
  if (!Number.isInteger(read) || read < 0 || read > 100000) fail('읽은 건수는 0 이상의 정수입니다.');
  const st = readState();
  const s = String(status).toLowerCase();
  const results = { ...(st.results || {}), [String(src).toLowerCase()]: { status: s, read, error: s === 'ok' ? '' : cleanReason(rest.join(' ')), at: new Date().toISOString() } };
  writeState({ results });
  console.log(`기록했습니다: ${src} ${s} ${read}건`);
} else if (cmd === 'done') {
  // done <n> [실패한 출처 ...]: 실패한 출처는 마지막 성공 시각을 옮기지 않아 다음 수집에서 같은 구간을 다시 읽는다.
  const n = Number(process.argv[3]);
  const failed = process.argv.slice(4).map(x => x.toLowerCase());
  const bad = failed.filter(x => !WINDOWS.includes(x));
  if (bad.length) fail(`알 수 없는 출처: ${bad.join(', ')}. 출처는 ${WINDOWS.join(', ')}입니다.`);
  const st = readState(), now = new Date().toISOString();
  // 이번 수집에서 brief를 기록하지 않았으면 알림 구간을 옮기지 않는다. 다음 수집이 같은 구간을 다시 읽는다.
  const lb = lastBrief();
  // 한 채널이라도 읽지 못했으면 옮기지 않는다(읽은 채널은 다음 브리핑에 다시 나올 수 있다).
  if (!ACTIVE.includes('alerts')) { /* 알림 요약이 꺼져 있다. */ } else if (!failed.includes('alerts') && st.startedAt && !(lb && lb.at >= stamp(new Date(st.startedAt)))) {
    failed.push('alerts');
    console.log('이번 수집의 알림 브리핑 기록이 없어 alerts 구간을 옮기지 않습니다.');
  } else if (!failed.includes('alerts') && lb && Array.isArray(lb.failed) && lb.failed.length) {
    failed.push('alerts');
    console.log(`읽지 못한 알림 채널(${lb.failed.join(', ')})이 있어 alerts 구간을 옮기지 않습니다.`);
  }
  // result에서 auth나 error로 기록한 출처도 실패로 본다.
  const results = st.results || {};
  for (const src of WINDOWS) if (results[src] && results[src].status !== 'ok' && !failed.includes(src)) failed.push(src);
  // 꺼진 출처는 시각도 결과도 옮기지 않는다. 다시 켜면 그 출처의 마지막 성공 시각부터(이틀 상한) 읽는다.
  const sourceAt = { ...(st.sourceAt || {}) };
  for (const src of WINDOWS) {
    if (!sourceAt[src] && st.lastAt) sourceAt[src] = st.lastAt;
    if (ACTIVE.includes(src) && !failed.includes(src)) sourceAt[src] = now;
  }
  // 출처별 마지막 수집 결과(AP-36). result를 부르지 않은 옛 규칙의 세션은 failed 목록만으로 채운다.
  const drafts = draftCounts(st.startedAt);
  const briefNow = lb && st.startedAt && lb.at >= stamp(new Date(st.startedAt)) ? lb : null;
  const sources = { ...(st.sources && typeof st.sources === 'object' ? st.sources : {}) };
  for (const src of ACTIVE) {
    const r = results[src];
    const bad = failed.includes(src);
    const status = r && r.status !== 'ok' ? r.status : bad ? 'error' : 'ok';
    let error = r && r.error ? r.error : '';
    if (status !== 'ok' && !error) error = src === 'alerts' && !briefNow ? '이번 수집에 알림 브리핑 기록이 없음'
      : src === 'alerts' && briefNow && (briefNow.failed || []).length ? `읽지 못한 채널: ${briefNow.failed.join(', ')}`
      : r ? (r.status === 'auth' ? '로그인이 필요함(수집 세션이 이유를 적지 않음)' : '수집 세션이 이유를 적지 않음') : '수집 세션이 실패만 알림(이유 없음)';
    sources[src] = { status, at: sourceAt[src] || null, runAt: now, read: r ? r.read : null, drafts: src === 'alerts' ? null : drafts[src] || 0, error: status === 'ok' ? '' : error };
    if (src === 'alerts' && briefNow) Object.assign(sources[src], { check: (briefNow.check || []).length, groups: (briefNow.groups || []).length });
  }
  writeState({ lastAt: now, lastCount: Number.isFinite(n) ? n : 0, running: false, sourceAt, failed, sources });
  console.log('기록했습니다. 한 줄로 결과를 말한 뒤 자기 터미널을 닫으세요.');
} else {
  fail('사용법: node platform/collect.js start | prompt | seen | draft <json> | brief <json> | result <출처> <ok|auth|error> <읽은 건수> ["오류 요약"] | done <n> [실패한 출처 ...]');
}
