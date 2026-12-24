// 결정 답 기록 (AP-68, D262). 페이지 서버의 answer()와 채팅 답 명령(answer-decision.js)이 이 모듈로 결정 파일에 답을 쓴다.
// 외부 패키지 없이 동작한다. 서버를 띄우지 않고 시험할 수 있도록 파일 읽기·쓰기와 문구 만들기만 둔다.
'use strict';
const fs = require('fs');

// Hold the descriptor through rename so a replaced entry cannot reuse its inode.
function publish(file, text, out, current) {
  const tmp = file + '.' + process.pid + '.tmp';
  const conflict = { ok: false, code: 409, error: '결정 저장 상태가 바뀌었습니다. 다시 확인해 주세요.' };
  let fd, created, published = false;
  function owned() {
    if (!created) return false;
    const entry = fs.lstatSync(tmp, { bigint: true });
    return entry.isFile() && entry.nlink === 1n && entry.dev === created.dev && entry.ino === created.ino;
  }
  function valid() {
    if (current && !current()) return false;
    const st = fs.lstatSync(file);
    return st.isFile() && st.nlink === 1 && fs.readFileSync(file, 'utf8') === text;
  }
  try {
    if (!valid()) return conflict;
    fd = fs.openSync(tmp, 'wx', 0o600);
    created = fs.fstatSync(fd, { bigint: true });
    if (!owned()) return conflict;
    fs.writeFileSync(fd, out, 'utf8');
    if (!valid() || !owned()) return conflict;
    fs.renameSync(tmp, file);
    published = true;
  } catch (e) {
    if (e.code === 'EEXIST' || e.code === 'ENOENT') return conflict;
    throw e;
  } finally {
    if (fd !== undefined) {
      try { if (!published && owned()) fs.unlinkSync(tmp); }
      catch { /* Leave uncertain entries alone. */ }
      finally { fs.closeSync(fd); }
    }
  }
}

// question(AP-69): PM이 질문에 답하고 선택지를 고치는 중이라 답을 받지 않는다. 질문 쓰기는 서버 answer()가 따로 하고 write()를 부르지 않는다.
const OPEN = new Set(['open']);
const QUESTION_LOCK = 'PM이 질문에 답하는 중이라 답을 잠갔습니다. PM 답이 오면 다시 보내 주세요.';
const WHO = { orchestrator: '오케스트레이터가', pm: 'PM이' };
const VIA = { chat: '채팅', page: '페이지' };

// 같은 제목(예: `## 답` 두 개)이 다시 나오면 앞 내용을 버리지 않고 뒤에 붙인다. D247·D261 같은 파일도 답을 읽는다.
// last: 제목마다 내용이 있는 마지막 절만 둔다(AP-70). write()는 마지막 `## 답`에 쓰므로, 앞 `## 답`에 남은 글을 기록된 답으로 읽지 않는다.
function parseDecision(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).replace(/\s+#.*$/, '').trim();
  }
  const sections = {}, last = {};
  let name = null, block = null;
  const close = () => { if (name && block.join('\n').trim()) last[name] = block.join('\n').trim(); };
  for (const line of m[2].split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { close(); name = h[1]; block = []; sections[name] ||= []; } else if (name) { sections[name].push(line); block.push(line); }
  }
  close();
  for (const k of Object.keys(sections)) sections[k] = sections[k].join('\n').trim();
  return { ...meta, sections, last };
}

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 사람이 쓴 글이 절 제목이나 frontmatter 경계를 만들지 못하게 한다.
const clean = (s, max = 4000) => String(s || '').slice(0, max).replace(/^\s*#+\s*/gm, '').replace(/^---\s*$/gm, '').trim();
const oneLine = s => s.replace(/\s*\r?\n\s*/g, ' ');

function choiceLine(d, choice) {
  if (choice == null || choice === '') return '';
  const n = Number(choice);
  const opt = (d.sections['선택지'] || '').split(/\r?\n/).map(l => l.match(/^(\d+)\.\s+(.*)$/)).find(m => m && Number(m[1]) === n);
  return opt ? `선택지 ${n}. ${opt[2]}` : null;
}

// 먼저 기록된 답. 내용이 있는 마지막 `## 답` 절을 읽는다(AP-70).
// answered_via가 없는 파일(AP-68 전)은 경로를 모른다. via는 null이다(AP-70: D247·D261은 채팅 답인데 페이지로 읽혔다).
function recorded(d) {
  const body = (d.last && d.last['답']) || d.sections['답'] || '';
  const first = body.split(/\r?\n/).find(l => l.trim()) || '';
  const n = first.match(/^선택지\s+(\d+)/);
  return { status: d.status, via: d.answered_via || null, at: d.answered_at || '', choice: n ? Number(n[1]) : null, first: first.trim() };
}

// 두 번째 답을 거부할 때 보여 주는 문구. 페이지(409 오류)와 명령 출력이 같은 문구를 쓴다. 경로를 모르면 경로를 적지 않는다.
function refusal(d) {
  if (d.status === 'draft') return '아직 열리지 않은 결정입니다(draft). 답을 기록하지 않았습니다.';
  if (d.status === 'question') return QUESTION_LOCK;
  const r = recorded(d);
  if (!r.at && !r.first) return `이미 ${d.status} 상태입니다.`;
  const what = r.choice != null ? `선택지 ${r.choice}` : r.first.slice(0, 60) || '답 있음';
  const where = r.via ? `${VIA[r.via] || r.via}에서 ` : '';
  return `이미 ${where}답했습니다(${[r.at, what].filter(Boolean).join(', ')}). 바꾸려면 PM에게 말해 주세요.`;
}

// 거부할 때 함께 돌려줄 먼저 기록된 답. question 상태에는 기록된 답이 없으므로 돌려주지 않는다("via page"로 잘못 읽히지 않게).
const refused = d => (d.status === 'question' ? undefined : recorded(d));

function setMeta(front, key, value, after) {
  const re = new RegExp(`^${key}:.*$`, 'm');
  if (re.test(front)) return front.replace(re, `${key}: ${value}`);
  const at = after && front.match(new RegExp(`^${after}:.*$`, 'm'));
  if (at) { const i = at.index + at[0].length; return `${front.slice(0, i)}\n${key}: ${value}${front.slice(i)}`; }
  return `${front}\n${key}: ${value}`;
}

// 결정 파일에 답을 쓴다. via: 'page' | 'chat'. 채팅 답은 by(orchestrator|pm)와 quote(사용자 원문)가 있어야 한다.
// 반환: { ok: true, choice, answerText } 또는 { ok: false, code, error }. code는 페이지 서버의 HTTP 상태 코드로 쓴다.
function write(file, { current, choice, memo, via = 'page', by, quote, now = stamp() } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, code: 404, error: '결정 파일이 없습니다.' }; }
  const d = parseDecision(text);
  if (!d) return { ok: false, code: 422, error: '결정 파일 형식을 읽지 못했습니다.' };
  if (!OPEN.has(d.status)) return { ok: false, code: 409, error: refusal(d), recorded: refused(d) };
  if (via !== 'page' && via !== 'chat') return { ok: false, code: 400, error: '답 경로는 page나 chat이어야 합니다.' };
  if (via === 'chat' && !WHO[by]) return { ok: false, code: 400, error: '채팅 답은 --by orchestrator 또는 --by pm이 있어야 합니다.' };
  const q = oneLine(clean(quote, 1000)).replace(/"/g, '\u201d');
  if (via === 'chat' && !q) return { ok: false, code: 400, error: '채팅 답은 사용자 원문(--quote)이 있어야 합니다.' };

  const line = choiceLine(d, choice);
  if (line === null) return { ok: false, code: 400, error: '없는 선택지입니다.' };
  const m = clean(memo);
  if (!line && !m) return { ok: false, code: 400, error: '선택지를 고르거나 답을 적어 주세요.' };

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const parts = [line, m];
  if (via === 'chat') parts.push(`(채팅 답. ${WHO[by]} ${now}에 옮겨 적음. 사용자 원문: "${q}")`);
  const answerText = parts.filter(Boolean).join('\n\n');

  // 마지막 `## 답` 절의 본문만 바꾼다. 새 `## 답` 제목을 만들지 않고, 뒤에 다른 절이 있으면 그대로 둔다.
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const heads = [...text.matchAll(/^##\s+답[ \t]*\r?$/gm)].filter(h => h.index >= fm[0].length);
  if (!heads.length) return { ok: false, code: 422, error: '결정 파일에 "## 답" 절이 없습니다.' };
  const head = heads[heads.length - 1];
  const bodyStart = head.index + head[0].length;
  const nextHead = text.slice(bodyStart).search(/^##\s/m);
  const rest = nextHead < 0 ? '' : text.slice(bodyStart + nextHead);
  let front = fm[1].replace(/\r\n/g, '\n');
  front = setMeta(front, 'status', 'answered');
  front = setMeta(front, 'answered_by', 'human');
  front = setMeta(front, 'answered_at', now);
  front = setMeta(front, 'answered_via', via, 'answered_at');
  const out = `---${eol}${front.replace(/\n/g, eol)}${eol}---` + text.slice(fm[0].length, head.index) +
    `## 답${eol}${answerText.replace(/\r?\n/g, eol)}${eol}` + (rest ? eol + rest : '');

  // 쓰기 직전에 파일을 다시 읽는다. 그 사이 다른 경로가 답을 썼으면 덮어쓰지 않는다. 잠금 파일은 쓰지 않는다(계획의 위험 항목).
  let again;
  try { again = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, code: 404, error: '결정 파일이 없습니다.' }; }
  if (again !== text) {
    const d2 = parseDecision(again);
    if (d2 && !OPEN.has(d2.status)) return { ok: false, code: 409, error: refusal(d2), recorded: refused(d2) };
    return { ok: false, code: 409, error: '결정 파일이 방금 바뀌었습니다. 다시 시도해 주세요.' };
  }
  const failure = publish(file, text, out, current);
  if (failure) return failure;
  return { ok: true, choice: line ? Number(choice) : null, answerText };
}

// 오케스트레이터에게 보내는 페이지 답 알림. 사용자가 쓴 메모는 넣지 않는다. 결정 번호와 선택지 번호만 넣는다.
function pageNotice(entries) {
  const list = entries.map(e => `${e.id} (${e.choice != null ? `choice ${Number(e.choice)}` : 'memo'})`).join(', ');
  return `Decisions answered on the page: ${list}. Say it in chat in one line; do not relay or act.`;
}

// delayMs 동안 들어온 페이지 답을 모아 한 번 보낸다. 시계와 타이머는 시험에서 바꿔 넣을 수 있다.
// send가 { sent: false, reason }을 반환하거나 오류를 내면 onDrop(reason, entries)을 부른다(AP-70). 잃은 알림을 서버 로그에서 찾을 수 있게 한다.
const dropLog = (reason, entries) => console.error(`페이지 답 알림을 보내지 못했습니다(${entries.map(e => e.id).join(', ')}): ${reason}`);
function createBatcher({ send, onDrop = dropLog, delayMs = 60000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let pending = [], timer = null;
  function flush() {
    if (timer) { clearTimer(timer); timer = null; }
    if (!pending.length) return null;
    const entries = pending; pending = [];
    const text = pageNotice(entries);
    const drop = reason => { try { onDrop(reason, entries); } catch { /* 로그 실패는 무시한다. */ } };
    Promise.resolve().then(() => send(text, entries))
      .then(r => { if (r && r.sent === false) drop(r.reason || '이유 모름'); }, e => drop((e && e.message) || String(e)));
    return text;
  }
  function add(entry) {
    pending = pending.filter(e => e.id !== entry.id).concat({ id: entry.id, choice: entry.choice ?? null });
    if (!timer) { timer = setTimer(flush, delayMs); timer?.unref?.(); }
  }
  return { add, flush, pending: () => pending.slice() };
}

// 페이지 질문(질문하기)을 `## 대화`에 한 줄 더하고 상태를 question으로 둔다(AP-69 서버 코드를 AP-70에서 옮김).
// - `## 대화`가 있으면 그 절 끝에 더한다. `## 답` 뒤에 있어도 새 `## 대화`를 만들지 않는다(AP-70).
// - `## 대화`가 없으면 `## 답` 앞에 만든다. frontmatter의 status 줄만 바꾼다.
// - 쓰기 직전에 파일을 다시 읽어, 그 사이 PM이 고쳤으면 덮어쓰지 않는다(AP-70).
// 반환: { ok: true, project } 또는 { ok: false, code, error }.
function writeQuestion(file, { current, memo, now = stamp() } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, code: 404, error: '결정 파일이 없습니다.' }; }
  const d = parseDecision(text);
  if (!d) return { ok: false, code: 422, error: '결정 파일 형식을 읽지 못했습니다.' };
  if (d.status !== 'open' && d.status !== 'question') return { ok: false, code: 409, error: refusal(d) };
  const m = clean(memo);
  if (!m) return { ok: false, code: 400, error: '질문을 적어 주세요.' };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `- 사용자 (${now}): ${oneLine(m)}`;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const after = re => [...text.matchAll(re)].filter(h => h.index >= fm[0].length);
  const answers = after(/^##\s+답[ \t]*\r?$/gm);
  if (!answers.length) return { ok: false, code: 422, error: '결정 파일에 "## 답" 절이 없습니다.' };
  const talks = after(/^##\s+대화[ \t]*\r?$/gm);
  let body;
  if (talks.length) {
    const t = talks[talks.length - 1];
    const start = t.index + t[0].length;
    const next = text.slice(start).search(/^##\s/m);
    const end = next < 0 ? text.length : start + next;
    body = text.slice(fm[0].length, end).replace(/\s*$/, '') + eol + line + eol + (end < text.length ? eol + text.slice(end) : '');
  } else {
    const ai = answers[0].index;
    body = text.slice(fm[0].length, ai) + `## 대화${eol}${line}${eol}${eol}` + text.slice(ai);
  }
  const front = setMeta(fm[1].replace(/\r\n/g, '\n'), 'status', 'question');
  const out = `---${eol}${front.replace(/\n/g, eol)}${eol}---` + body;

  let again;
  try { again = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, code: 404, error: '결정 파일이 없습니다.' }; }
  if (again !== text) return { ok: false, code: 409, error: '결정 파일이 방금 바뀌었습니다. 화면을 새로 고친 뒤 다시 보내 주세요.' };
  const failure = publish(file, text, out, current);
  if (failure) return failure;
  return { ok: true, project: d.project };
}

// question 상태가 오래 이어지는 결정(AP-70). PM이 답한 뒤 status를 open으로 돌리지 않으면 사용자는 답할 수 없다.
// 기준 시각은 `## 대화`의 마지막 `- 사용자 (YYYY-MM-DD HH:MM):` 줄이다. 그 줄이 없으면 판단하지 않는다(false).
const STALE_QUESTION_MS = 30 * 60000; // 30분. stale draft(STALE_DRAFT_MS)와 같은 간격이다.
function staleQuestion(d, now = Date.now(), ms = STALE_QUESTION_MS) {
  if (!d || d.status !== 'question') return false;
  const asks = [...(d.sections['대화'] || '').matchAll(/^-\s*사용자\s*\((\d{4}-\d{2}-\d{2} \d{2}:\d{2})\)/gm)];
  if (!asks.length) return false;
  const at = new Date(asks[asks.length - 1][1].replace(' ', 'T')).getTime();
  return Number.isFinite(at) && now - at > ms;
}

module.exports = { parseDecision, stamp, choiceLine, recorded, refusal, write, writeQuestion, staleQuestion, STALE_QUESTION_MS, pageNotice, createBatcher };
