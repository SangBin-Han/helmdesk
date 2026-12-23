// 역할 지침 (AP-40, D160): 관제실 "역할 지침" 섹션이 보이는 규칙 파일과 팀장 기준 문서를 읽고, 기준 문서를 직접 고치고, 수정 요청을 남긴다.
// 허용 범위는 보안 기준(standards/<프로젝트>/security.md) 7절 2번을 따른다.
//   읽기: harness/(pm|worker|worker-code|design-lead|dev-lead|security-lead).md, standards/<프로젝트>의 역할별 기준과 기록
//   직접 수정: standards/<프로젝트>/(design|dev|security).md만. harness/ 파일은 수정 요청으로만 바꾼다.
//   저장: 파일 수정 시각(mtimeMs)이 화면을 연 때와 같아야 한다. 저장하면 <역할>-log.md에 "사용자 직접 수정" 줄을 더한다.
// 수정 요청은 standards/<프로젝트>/requests/<id>.md(status: new)로 남긴다. server.js의 sweep이 "standards request"로 CoS에 알린다.
// CoS 메모(harness/orchestrator-notes.md, AP-46 2차, D170)는 읽기만 한다. 수정 요청은 페이지가 "CoS에 지시"(/api/request)로 보낸다. 여기서는 받지 않는다.
'use strict';
const fs = require('fs');
const path = require('path');
const { readGit } = require('./run-child');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const RULE_RE = /^harness\/(pm|worker|worker-code|design-lead|dev-lead|security-lead)\.md$/;
const STD_RE = /^standards\/([a-z0-9][a-z0-9-]{0,40})\/(design|dev|security)(-log)?\.md$/;
const NOTES_RE = /^harness\/orchestrator-notes\.md$/; // CoS 메모. RULE_RE를 넓히지 않고 이 경로 하나만 받는다(보안 기준 7절 2번).
const EDIT_RE = /^standards\/([a-z0-9][a-z0-9-]{0,40})\/(design|dev|security)\.md$/;
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|-|$)/i; // Windows 장치 이름
const DOC_MAX = 200000;  // 읽을 문서 크기 상한(글자)
const EDIT_MAX = 18000;  // 직접 수정으로 저장할 문서 상한(글자). 요청 본문 상한 20,000자(보안 기준 2절 4번) 안에 들어가게 한다.
const NOTE_MAX = 2000;   // 수정 요청의 인용과 의견, 직접 수정 메모의 상한(글자)
const LEAD = { design: '디자인', dev: '개발', security: '보안' };

// harness/ 규칙 파일에 대한 요청을 받는 프로젝트 (AP-54, pm.md Leads 절): projects.md 표에서 "다루는 범위" 칸에 `harness/`가 있는
// 모호한 표에서 다음 담당으로 건너뛰지 않는다. 팀 조회와 같은 등록표를 사용한다.
function platformProject(root) {
  try { return require('./project-team').registry(root).owner; } catch { return ''; }
}

// 역할마다 보일 문서. upper: 상위 규칙(직접 수정 대상이 아님을 화면에 따로 적는다).
// project가 ''이면(AP-54, 맡는 프로젝트 없음) 팀장 역할에는 팀장 규칙 파일만 둔다.
function roles(project) {
  const std = r => !project ? [] : [
    { path: `standards/${project}/${r}.md`, kind: 'standard', label: `${LEAD[r]} 기준 문서` },
    { path: `standards/${project}/${r}-log.md`, kind: 'log', label: '점검 기록' },
  ];
  return [
    { id: 'pm', name: 'PM', docs: [{ path: 'harness/pm.md', kind: 'rule', label: 'PM 규칙', upper: true }] },
    { id: 'design', name: '디자인 팀장', lead: '디자인', docs: [{ path: 'harness/design-lead.md', kind: 'rule', label: '팀장 규칙' }, ...std('design')] },
    { id: 'dev', name: '개발 팀장', lead: '개발', docs: [{ path: 'harness/dev-lead.md', kind: 'rule', label: '팀장 규칙' }, ...std('dev')] },
    { id: 'security', name: '보안 팀장', lead: '보안', docs: [{ path: 'harness/security-lead.md', kind: 'rule', label: '팀장 규칙' }, ...std('security')] },
    { id: 'worker', name: '워커', docs: [{ path: 'harness/worker.md', kind: 'rule', label: '워커 규칙' }, { path: 'harness/worker-code.md', kind: 'rule', label: '코드 작업 규칙' }] },
    { id: 'cos', name: 'CoS', docs: [{ path: 'harness/orchestrator-notes.md', kind: 'notes', label: 'CoS 메모' }] },
  ];
}

// Shared path policy for reads, previews and publication. Never resolve a link as a document.
function fail(status, message) { throw Object.assign(new Error(message), {status}); }
function safe(root, rel, directory=false) {
  if (!path.isAbsolute(root) || rel.split('/').some(x => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(x) || DEVICE_RE.test(x))) fail(400,'경로 형식을 확인하세요.');
  let file=root;
  const parts=rel.split('/');
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root)!==path.join(fs.realpathSync(path.dirname(root)),path.basename(root))) fail(403,'루트 경로를 확인하세요.');
  for (let i=0;i<parts.length;i++) {
    file=path.join(file,parts[i]);
    const s=fs.lstatSync(file,{throwIfNoEntry:false});
    if (s && (directory || i<parts.length-1 ? !s.isDirectory() : !s.isFile() || s.nlink!==1)) fail(400,'링크나 일반 파일이 아닌 경로는 허용하지 않습니다.');
  }
  return file;
}
function snapshot(root,rel) {
  const file=safe(root,rel);
  let fd;
  try { fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0) | (fs.constants.O_NONBLOCK||0)); }
  catch(e){ if(e.code==='ENOENT') return {rel,text:null,key:null}; throw e; }
  try {
    const s=fs.fstatSync(fd);
    if (!s.isFile() || s.nlink!==1 || s.size>4*1024*1024) fail(403,'파일 종류나 크기를 확인하세요.');
    const bytes=fs.readFileSync(fd);
    const text=bytes.toString('utf8');
    const after=fs.lstatSync(safe(root,rel));
    if (!Buffer.from(text).equals(bytes) || s.dev!==after.dev || s.ino!==after.ino || s.mtimeMs!==after.mtimeMs) fail(409,'파일을 다시 확인하세요.');
    const hash=require('crypto').createHash('sha256').update(bytes).digest('hex');
    return {rel,text,hash,mtime:s.mtimeMs,key:[s.dev,s.ino,s.mtimeMs,hash].join('/')};
  } finally { fs.closeSync(fd); }
}
function received(root) {
  safe(root,'settings/sync-received.json');
  const result=require('./sync').create(root).receivedList();
  if(result.error) fail(503,'수신 목록 조회 실패');
  return new Set(result.items.map(i=>i.path.toLowerCase()));
}
// 경로 형식을 보고, 실제 위치(realpath)가 허용 폴더 안인지 확인한다. 통과하면 { file, project, editable }, 아니면 { error, code }.
// platform: 규칙 파일의 project 값(AP-54). ask만 platformProject()로 넘기고, 넘기지 않으면 ''이다.
function check(root, rel, platform = '') {
  rel = String(rel || '');
  const rule = RULE_RE.exec(rel) || NOTES_RE.exec(rel), std = STD_RE.exec(rel);
  if ((!rule && !std) || rel.includes('..') || rel.includes('\\') || DEVICE_RE.test(path.basename(rel))) {
    return { code: 400, error: 'harness/의 역할 규칙 파일과 CoS 메모, 프로젝트별 팀장 기준과 기록만 볼 수 있습니다.' };
  }
  try {
    const file=safe(root,rel);
    if(received(root).has(rel.toLowerCase())) fail(403,'수신 확인 대기');
    if(!fs.existsSync(file)) fail(404,'문서가 없습니다.');
    return {file, project:rule?platform:std[1],editable:EDIT_RE.test(rel)};
  } catch(e){ return {code:e.status||503,error:e.status?e.message:'문서를 확인하지 못했습니다.'}; }
}

// git log로 최근 변경 10개. 하루 자동 커밋(AP-25, tidy.js)과 작업 커밋이 이력이 된다. git이 없거나 실패하면 빈 목록이다.
// AP-135: 요청은 git을 기다리지 않는다. 마지막으로 읽은 목록을 바로 주고, HISTORY_MS가 지났으면 뒤에서 새로 읽는다.
// 아직 읽지 못했거나 git이 답하지 않으면 그 사실을 목록 맨 앞 한 줄로 알린다.
const HISTORY_MS = 10000;
const histories = new Map(); // 문서 경로 → { at: 읽은 시각, tried: 마지막 시도, list, timedOut, busy }
const historyNote = subject => ({ hash: '-', at: '', subject });
function history(root, rel) {
  const key = path.join(root, rel);
  let h = histories.get(key);
  if (!h) histories.set(key, h = { at: 0, tried: 0, list: [], timedOut: false, busy: null });
  if (!h.busy && Date.now() - h.tried >= HISTORY_MS) {
    h.busy = readHistory(root, rel).then(list => { h.list = list; h.at = Date.now(); h.timedOut = false; }, () => { h.timedOut = true; })
      .then(() => { h.tried = Date.now(); h.busy = null; });
  }
  if (h.timedOut) return [historyNote(`git이 답하지 않아 변경 이력을 새로 읽지 못했습니다. 마지막 확인: ${h.at ? new Date(h.at).toLocaleString('ko-KR') : '없음'}`), ...h.list];
  if (!h.at) return [historyNote('변경 이력을 읽는 중입니다. 잠시 뒤 다시 여세요.')];
  return h.list;
}
async function readHistory(root, rel) {
  const r = await readGit(root, ['log', '-n', '10', '--format=%h%x09%ad%x09%s', '--date=format-local:%Y-%m-%d %H:%M', '--', rel],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' } });
  if (!r.ok || !r.out) return [];
  return r.out.trim().split('\n').filter(Boolean).map(l => { const [hash, at, ...s] = l.split('\t'); return { hash, at, subject: s.join('\t').slice(0, 200) }; });
}

// 역할 목록과 문서마다 수정 시각, 변경 이력. 문서 본문은 보내지 않는다(read로 따로 읽는다).
// project가 ''이면 규칙 파일만 보인다(AP-54). 비어 있지 않은데 형식이 틀리면 400이다.
function list(root, project) {
  project = project || '';
  if (project && !NAME_RE.test(project)) return [400, { error: '프로젝트 이름 형식이 틀립니다.' }];
  return [200, { project, roles: roles(project).map(r => ({ ...r, docs: r.docs.map(d => {
    const c = check(root, d.path);
    if (c.error) return { ...d, exists: false, editable: false };
    const st = fs.statSync(c.file);
    return { ...d, exists: true, editable: c.editable, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs, history: d.kind === 'notes' ? [] : history(root, d.path) }; // CoS 메모는 자동 커밋 대상이 아니라 이력을 보이지 않는다.
  }) })) }];
}

function read(root, rel) {
  const c = check(root, rel);
  if (c.error) return [c.code, { error: c.error }];
  const st = fs.statSync(c.file);
  if (!st.isFile()) return [404, { error: '문서가 없습니다.' }];
  if (st.size > DOC_MAX * 3) return [413, { error: '문서가 너무 커서 페이지에서 보여 주지 않습니다.' }];
  const doc=snapshot(root,rel);
  return [200, { path: rel, text: doc.text, hash: doc.hash, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs, editable: c.editable }];
}

const clean = (s, max) => String(s || '').slice(0, max).replace(/[\r\n|]+/g, ' ').trim();
// 바뀐 줄 수(더한 줄, 지운 줄). 화면이 보인 것과 같은 방식(앞뒤 같은 줄을 뺀 가운데)이다.
function lineDiff(a, b) {
  const x = a.split(/\r?\n/), y = b.split(/\r?\n/);
  let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0; while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  return { removed: x.length - i - j, added: y.length - i - j };
}

// 직접 수정. body: { path, text, baseMtimeMs, memo }
function save(root, body, now) {
  const rel = String((body || {}).path || '');
  if (!EDIT_RE.test(rel)) {
    if (NOTES_RE.test(rel)) return [403, { error: 'CoS 메모는 페이지에서 고칠 수 없습니다. CoS에 지시로 보내 주세요.' }];
    return [403, { error: RULE_RE.test(rel) ? '규칙 파일(harness/)은 페이지에서 직접 고칠 수 없습니다. 수정 요청을 남겨 주세요.' : '팀장 기준 문서(standards/<프로젝트>/design·dev·security.md)만 직접 고칠 수 있습니다.' }];
  }
  const c = check(root, rel);
  if (c.error) return [c.code, { error: c.error }];
  const text = body.text;
  if (typeof text !== 'string' || !text.trim()) return [400, { error: '내용이 비었습니다.' }];
  if (text.length > EDIT_MAX) return [413, { error: '문서가 커서 페이지에서 직접 고칠 수 없습니다. 수정 요청을 남겨 주세요.' }];
  const st = fs.statSync(c.file);
  if (Number(body.baseMtimeMs) !== st.mtimeMs) return [409, { error: '화면을 연 뒤 다른 곳에서 이 문서가 바뀌었습니다. 다시 읽은 뒤 고쳐 주세요.' }];
  const old = fs.readFileSync(c.file, 'utf8');
  // 원래 파일의 줄바꿈(CRLF/LF)을 따른다.
  const out = old.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n');
  if (out === old) return [400, { error: '바뀐 내용이 없습니다.' }];
  const d = lineDiff(old, out);
  const log = `standards/${c.project}/${EDIT_RE.exec(rel)[2]}-log.md`;
  safe(root,log);
  if (received(root).has(log)) return [403,{error:'수신 확인 대기'}];
  const tmp = `${c.file}.${require('crypto').randomUUID()}.tmp`;
  fs.writeFileSync(tmp, out, {flag:'wx'});
  fs.renameSync(tmp, c.file);
  // 팀장은 상주하지 않는다. 다음 점검을 시작할 때 이 기록을 읽고 바뀐 기준을 적용한다(harness/*-lead.md).
  const role = EDIT_RE.exec(rel)[2];
  const memo = clean(body.memo, NOTE_MAX);
  fs.appendFileSync(path.join(path.dirname(c.file), `${role}-log.md`), `- ${now} 사용자 직접 수정: ${rel} (+${d.added} -${d.removed}줄)${memo ? ` ${memo}` : ''}\n`, 'utf8');
  return [200, { ok: true, mtimeMs: fs.statSync(c.file).mtimeMs, added: d.added, removed: d.removed }];
}

// 수정 요청. body: { path, quote, opinion }. id는 S<YYYYMMDD>-<HHMMSS>-<3글자>이다(server.js의 STD_REQ_ID).
function ask(root, body, now) {
  const rel = String((body || {}).path || '');
  if (NOTES_RE.test(rel)) return [400, { error: 'CoS 메모는 CoS에 지시로 보내 주세요.' }]; // 요청 파일을 쓰기 전에 거절한다.
  const c = check(root, rel, platformProject(root));
  if (c.error) return [c.code, { error: c.error }];
  // 규칙 파일을 맡는 프로젝트가 없으면 요청 폴더를 만들기 전에 거절한다(AP-54). standards/requests/ 같은 폴더가 생기지 않는다.
  if (!c.project) return [400, { error: 'projects.md에 harness/ 규칙 파일을 맡는 프로젝트가 없습니다.' }];
  const opinion = String(body.opinion || '').trim();
  if (!opinion) return [400, { error: '의견을 적어 주세요.' }];
  if (opinion.length > NOTE_MAX || String(body.quote || '').length > NOTE_MAX) return [413, { error: `인용과 의견은 각각 ${NOTE_MAX}자까지 받습니다.` }];
  const std = STD_RE.exec(rel);
  // 맡을 팀장: 기준 문서는 그 역할, 규칙 파일은 개발 팀장(pm.md Leads 절). 기록 파일(-log)은 앞 이름의 역할이다.
  const role = std ? LEAD[std[2].replace(/-log$/, '')] || '개발' : '개발';
  // 사용자 글은 인용 줄("> ")로 넣는다. 줄 앞 #, ---가 절이나 앞머리로 읽히지 않는다.
  const quoteLines = s => String(s || '').trim().split(/\r?\n/).map(l => `> ${l}`).join('\n') || '> (지정하지 않음)';
  const text = `---\nstatus: new\nrole: ${role}\ndoc: ${rel}\nasked_at: ${now}\ndecision: \n---\n\n## 문서 부분\n${quoteLines(body.quote)}\n\n## 의견\n${quoteLines(opinion)}\n`;
  const dir = safe(root, 'standards/'+c.project+'/requests',true);
  fs.mkdirSync(dir, { recursive: true });
  // id: S<YYYYMMDD>-<HHMMSS>-<3글자>. 같은 이름이 있으면 끝 3글자를 바꿔 다시 만든다. 경로가 든 오류 문구는 화면에 보내지 않는다.
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  for (let k = 0; k < 5; k++) {
    const id = `S${stamp}-${Math.random().toString(36).slice(2, 5).padEnd(3, '0')}`;
    try { fs.writeFileSync(path.join(dir, `${id}.md`), text, { encoding: 'utf8', flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') continue; return [500, { error: '요청 파일을 쓰지 못했습니다.' }]; }
    return [200, { ok: true, id, project: c.project, role }];
  }
  return [500, { error: '요청 번호를 만들지 못했습니다. 잠시 뒤 다시 보내 주세요.' }];
}

module.exports = { safe, snapshot, received, fail, list, read, save, ask, check, platformProject, lineDiff, EDIT_RE, RULE_RE, NOTES_RE };
