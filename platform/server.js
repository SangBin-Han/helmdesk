// 판단 대기 페이지 서버. 외부 패키지 없이 실행한다: node platform/server.js
// decisions/*.md 와 ledger/*.md 를 읽어 보여 주고, 사용자의 답을 결정 파일에 적은 뒤 PM 터미널에 한 줄로 알린다.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const taskState = require('./task-state');
const { spawn } = require('child_process'); // 서버에서는 동기 실행(spawnSync)을 쓰지 않는다(AP-135). run-child.js를 쓴다.
const runChild = require('./run-child');

const LOCAL = process.env.AI_TEAM_LOCAL === '1';
const workspace = LOCAL ? require('./workspaces').current() : null;
const localPrefix = LOCAL ? '/local/' + require('crypto').randomUUID() : '';
const ROOT = path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..'));
const installation = !LOCAL && (ROOT === path.resolve(__dirname, '..') || !!process.env.AI_TEAM_CODE_ROOT);
// 포트: PORT → settings/device.json의 port(AP-43, 기기별 값) → 4517. start.js, stop.js도 같은 순서다.
const PORT = Number(process.env.PORT || (() => { try { const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'settings', 'device.json'), 'utf8')).port; return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 0; } catch { return 0; } })() || 4517);
const integ = require('./integrations'); // 연동 설정과 기능별 필요한 연동(AP-37)
const tabSettings = require('./tab-settings'); // 탭 설정(AP-37 추가 범위)
const restartMod = require('./restart-safety'); // 지금 재시작해도 되는가 (AP-67, AP-66과 같이 씀)
const guides = require('./guides'); // 관제실 역할 지침: 규칙 파일과 팀장 기준 문서 보기·직접 수정·수정 요청 (AP-40)
const NOTIFY = !LOCAL && process.env.NOTIFY !== 'off';
const SWEEP_MS = Number(process.env.SWEEP_MS || 300000); // 자동 점검 주기. 0이면 끈다.
const { AGENTS, ORCA, configFile, GITHUB_OWNER } = require('./config');
// 실행 설정과 같은 시점에 읽고 공개 가능한 기본값만 남긴다.
// Claude 역할은 --model, --effort 없이 실행하므로 Claude Code 사용자 설정(~/.claude/settings.json)의 model, effortLevel이 실행 시 기본값이다.
function claudeDefaults(settings) {
  const out = {};
  const model = settings?.model;
  if (typeof model === 'string' && (/^(?:opus|sonnet|haiku|fable|opusplan|default)(?:\[1m\])?$/.test(model) ||
    /^claude-[a-z0-9-]{1,60}(?:\[1m\])?$/.test(model))) out.model = model;
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(settings?.effortLevel)) out.effort = settings.effortLevel;
  return out;
}
function configuredRoles(cfg, claudeSettings) {
  const result = {};
  for (const role of ['orchestrator', 'pm', 'worker']) {
    const service = cfg?.agents?.[role];
    if (!['claude', 'codex', 'antigravity'].includes(service)) continue;
    const entry = result[role] = { service };
    if (service === 'claude') {
      Object.assign(entry, claudeDefaults(claudeSettings), { source: 'claude-settings' });
      continue;
    }
    const gemini = service === 'antigravity' && role === 'orchestrator';
    if (!gemini && service !== 'codex') continue;
    const settings = cfg[service]?.[role];
    const models = gemini ? ['gemini-4-neon'] : ['gpt-6.3-astra', 'gpt-6-luna'];
    if (models.includes(settings?.model)) entry.model = settings.model;
    if (['low', 'medium', 'high'].includes(settings?.effort) || (gemini && settings?.effort === 'xhigh')) {
      entry.effort = settings.effort;
    }
  }
  return result;
}
const roleDefaults = (() => {
  let claudeSettings = null;
  if (!LOCAL) try { claudeSettings = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')); } catch { /* 없으면 미확인으로 보인다. */ }
  try { return configuredRoles(JSON.parse(fs.readFileSync(configFile, 'utf8')), claudeSettings); }
  catch { return {}; }
})();

const versionMod = require('./version');
// 서버가 시작할 때의 버전. 페이지와 자동 재시작(AP-66)이 지금 디스크의 값과 비교해 재시작이 필요한지 판단한다.
// 비교하는 파일은 서버가 실제로 불러온 platform/ 아래 파일(require.cache)이다. 목록은 판정할 때마다 다시 만든다.
const RUNNING = versionMod.runningInfo();
// AP-135: git은 뒤에서 한 번에 하나씩 읽는다. 요청은 기다리지 않고 마지막 값을 받는다(diskNow).
// 재시작처럼 행동을 정하는 확인은 diskFresh()로 부른 뒤에 시작한 읽기를 기다리고, 읽지 못하면 행동하지 않는다.
const DISK_MS = 10000;
const DISK_SLOW_MS = 20000; // 읽기가 이보다 오래 걸리면 화면에 알린다
const diskState = { at: 0, info: null, tried: 0, failed: false, reading: null, startedAt: 0, next: null };
function readDisk() {
  diskState.startedAt = Date.now();
  diskState.reading = (async () => {
    const info = await versionMod.diskInfo(RUNNING, versionMod.loadedFiles());
    // AP-97: 메인 checkout의 브랜치, origin/main보다 뒤인지, 오래된 index.lock. 읽기만 한다.
    if (!LOCAL && RUNNING.git) info.checkout = await checkoutMod.inspect(versionMod.watchRoot());
    diskState.at = Date.now(); diskState.info = info; diskState.failed = false;
    return info;
  })();
  const end = () => { diskState.tried = Date.now(); diskState.reading = null; };
  diskState.reading.then(end, () => { diskState.failed = true; end(); });
  return diskState.reading;
}
// 진행 중인 읽기는 부르기 전에 시작했으므로 쓰지 않는다. 그 읽기가 끝난 뒤 새로 읽는다. 기다리는 곳이 여럿이면 새 읽기 하나를 함께 쓴다.
function diskFresh() {
  diskState.next ??= (async () => {
    await null; // next를 넣은 뒤에 이어 간다. 바로 이어 가면 아래의 next = null이 먼저 실행돼 끝난 읽기가 계속 남는다.
    while (diskState.reading) await diskState.reading.catch(() => {});
    diskState.next = null;
    return readDisk();
  })();
  return diskState.next;
}
function diskNow() {
  if (!diskState.reading && !diskState.next && Date.now() - diskState.tried > DISK_MS) readDisk().catch(() => {});
  return versionMod.withConfig(diskState.info || { version: '', commit: '', head: '', git: RUNNING.git, runningCommit: '', dirty: null, gitOp: null, codeUnknown: true, codeChanged: false }, RUNNING);
}
// 마지막 읽기가 실패했거나 오래 걸리면 화면에 보일 문구. PM·CoS 알림(checkoutWarnings)에는 넣지 않는다.
function diskProblem(now = Date.now()) {
  if (!diskState.failed && !(diskState.reading && now - diskState.startedAt > DISK_SLOW_MS)) return [];
  return [`git이 답하지 않아 디스크 버전과 메인 checkout 상태를 새로 확인하지 못했습니다. 마지막 확인: ${diskState.at ? new Date(diskState.at).toLocaleTimeString('ko-KR', { hour12: false }) : '없음'}`];
}
const checkoutMod = require('./checkout');
// AP-94: 업데이트 확인이 켜져 있고 원격 주소가 고정돼 있으면 "origin/main보다 뒤" 경고는 업데이트 알림이 맡는다.
// 받는 사람 PC에서 서버의 fetch가 origin/main을 앞으로 옮길 때마다 재시작 대기 이유와 PM·CoS 알림이 생기지 않게 한다.
const checkoutWarnings = disk => ((disk && disk.checkout && disk.checkout.warnings) || []).filter(w => !(w.key === 'behind' && updateOwnsBehind()));
function updateOwnsBehind() {
  if (!installation || !RUNNING.git) return false;
  const s = require('./update').readSettings(versionMod.watchRoot());
  return s.mode === 'on' && !!s.remote;
}
function versionState() {
  const now = diskNow(), known = !!diskState.info;
  // 아직 한 번도 읽지 못했으면 디스크 값은 비우고 known: false로 알린다. 버전 칸은 실행 중인 버전으로 두어 페이지가 다른 버전으로 보이지 않게 한다.
  return { running: { version: RUNNING.version, commit: now.runningCommit, head: RUNNING.head }, disk: { version: known ? now.version : RUNNING.version, commit: now.commit, head: now.head, known },
    checkedAt: diskState.at ? new Date(diskState.at).toISOString() : null,
    restart: now.restart, auto: LOCAL ? null : autoRestartView(now), checkout: [...diskProblem(), ...checkoutWarnings(now).map(w => w.text)] };
}
const localUsage = require('./local-usage');
// Claude 세션별 모델 ID (AP-74). 대화 기록 끝부분의 model 값만 읽고, 읽지 못하면 null이다.
const claudeModelOf = require('./claude-model').createModelReader();
const { tokenMetrics } = require('./token-metrics');
// 이 서버가 Orca 터미널 안에서 실행되면 Orca가 이 값을 넣어 준다. 에이전트에게 메시지를 보낼 때 보내는 쪽으로 쓴다.
const SELF = (process.env.ORCA_TERMINAL_HANDLE || '').match(/^term_[0-9a-f-]{36}$/) ? process.env.ORCA_TERMINAL_HANDLE : null;
const ID_RE = /^D\d{3,}$/;
const TERM_RE = /term_[0-9a-f-]{36}/;

function readDir(dir, onError) {
  try { return fs.readdirSync(path.join(ROOT, dir)); } catch (err) { onError?.(err); return []; }
}

// 결정 파일 읽기와 답 쓰기는 decision-answer.js에 있다(AP-68). 채팅 답 명령(answer-decision.js)도 같은 함수를 쓴다.
const stateAPI = require('./state-collector');
const decisionAnswer = require('./decision-answer');
const { parseDecision } = decisionAnswer;

// D076: accept whole tokens only. A bare number needs one repo on this line.
const PR_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/;
function publicPrLine(line) {
  const field = line.match(/^- PR:[ \t]+(?:\((?:개발|디자인|보안)\)[ \t]+)?(.+?)\s*$/);
  if (!field) return [];
  const refs = [], repos = new Set();
  for (const token of field[1].split(/[ \t]+/)) {
    const url = token.match(PR_RE);
    const short = token.match(/^([\w.-]+)?#([1-9]\d*)$/);
    if (!url && !short) return [];
    const repo = (url ? url[2] : short[1] || '').toLowerCase();
    if (/^\.{1,2}$/.test(repo) || (url && /^\.{1,2}$/.test(url[1]))) return [];
    if (repo) repos.add(repo);
    refs.push({repo, number: url ? url[3] : short[2], url: url && token, owner: url && url[1].toLowerCase()});
  }
  if (repos.size === 1) for (const ref of refs) ref.repo ||= [...repos][0];
  return refs.filter(ref => ref.repo);
}
// Assignment classification remains independent of PR eligibility.
const assignmentLine = line => /^[^\p{L}\p{N}]*(?:워\s*커|팀\s*장)(?=$|[^\p{L}\p{N}]|배정|담당|디자인|개발|보안|ctx_)/u.test(line);
// 필드 첫머리에서 역할과 배정 표지를 차례로 읽는다. 공개 필드 값은 검색하지 않는다.
function ledgerLineKind(line) {
  if (assignmentLine(line)) return 'assignment';
  const bare = line.replace(/^[^\p{L}\p{N}]+/u, '');
  const role = bare.match(/^(?:팀(?:\s+(?:디자인|개발|보안))?|디자인|개발|보안)/);
  if (role) {
    // 역할과 배정 표지에 붙은 강조·괄호도 필드 구분자 앞에서만 허용한다.
    const tail = bare.slice(role[0].length).trimStart()
      .replace(/^[*_(\s-]*(?:배정|담당)[*_)\s-]*(?=[:：]|$)/, '')
      .replace(/^(?:배정|담당)/, '').trimStart();
    // 구분자 뒤의 값은 다음 줄에 올 수 있다. 구분자가 없으면 배정 번호와 저장소 표기를 구별한다.
    if (!tail || /^[:：]/.test(tail) || /^[^\p{L}\p{N}]*ctx_(?![\w.-]+#\d)/u.test(tail)) return 'assignment';
  }
  if (!line.trim() || /^(?:\s|[·,>]|ctx_)/.test(line)) return 'continuation';
  return 'public';
}
function* ledgerLines(text) {
  let block = false;
  for (const line of text.split(/\r?\n/)) {
    const kind = ledgerLineKind(line);
    if (kind !== 'continuation') block = kind === 'assignment';
    yield {line, assignment: block};
  }
}
// Keep the original task parser intact for non-PR consumers. A repeated ID
// invalidates both sources, including arrays already returned for earlier books.
// 사용자 할 일 줄 끝의 표시 (AP-71 기한, AP-76 기다림). 기다림 값에는 괄호를 넣지 않는다.
const TODO_DUE_RE = /\s*\(기한:\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?\)\s*$/;
const TODO_WAIT_RE = /\s*\(기다림:\s*([^()]{1,200})\)\s*$/;
function parseLedger(text, sources = new Map(), owners, deps) {
  let source = null, fence = '', commentDepth = 0;
  const tasks = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^##\s+(\S+)\s+(.+?)\s*$/);
    if (h) {
      cur = { id: h[1], title: h[2], display: deps ? {} : null, fields: {}, prs: [], todos: [] };
      tasks.push(cur);
      // Count even headings inside examples before state filters archived tasks.
      source = sources.get(cur.id);
      if (source) {
        source.disputedKeys ??= new Set();
        source.prs.length = 0;
        for (const ref of source.refs) source.disputedKeys.add(ref.repo + '#' + ref.number);
        source.refs.length = 0;
      } else {
        source = {prs: cur.prs, refs: [], disputedKeys: null};
        sources.set(cur.id, source);
      }
      if (fence || commentDepth || line.includes('<!--') || line.includes('-->') ||
          !/^[A-Z]{1,6}-\d{1,4}$/.test(cur.id) || !cur.title.trim()) source = null;
    } else if (!fence && !commentDepth && /^\s*#(?!\d+(?:\s|$))/.test(line)) {
      source = null;
    }
    // Count visible keys before comment handling or value validation.
    if (source && !fence && !commentDepth && /^-\s+배정 확인\s*:/.test(line)) {
      cur.assignment = cur.assignment === undefined && line.length <= 512 ? line : null;
    }
    // Closed examples suspend field reading. Never restore a superseded task.
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0], '')) fence = '';
    } else if (!commentDepth && /^\s*(?:`{3}|~{3})/.test(line)) {
      fence = line.match(/^\s*(`{3,}|~{3,})/)[1];
    } else if (commentDepth || line.includes('<!--') || line.includes('-->')) {
      for (const [marker] of line.matchAll(/<!--|-->/g)) {
        if (marker === '<!--') {
          if (commentDepth) source = null;
          commentDepth++;
        } else if (commentDepth) commentDepth--;
        else source = null;
      }
    } else if (source && line.startsWith('- PR:')) {
      for (const ref of publicPrLine(line)) {
        // Record owner ambiguity before duplicate suppression, without retaining disputed URLs.
        if (owners && ref.owner) {
          const {repo, owner} = ref;
          owners.set(repo, owners.has(repo) && owners.get(repo) !== owner ? null : owner);
        }
        if (source.disputedKeys) {
          source.disputedKeys.add(ref.repo + '#' + ref.number);
          continue;
        }
        source.refs.push(ref);
        if (ref.url && !source.prs.includes(ref.url)) source.prs.push(ref.url);
      }
    }
    if (h || deps?.displayLine(line,cur?.display)) continue;
    const f = cur && line.match(/^- ([^:]+):\s*(.*)$/);
    const todoKey = f && f[1].trim().match(/^사용자 할 일(\s*\(보류\))?$/);
    if (todoKey) {
      // 형식: - 사용자 할 일: <내용> (기다림: <작업 번호나 대상> <조건>) (기한: YYYY-MM-DD HH:MM). 기다림과 기한은 없어도 된다.
      // PM이 의견을 받아 추가 작업을 하는 동안은 `- 사용자 할 일(보류): <같은 글>`로 적는다(AP-19, D131). 페이지는 "PM 처리 중" 묶음에 둔다.
      // 기다림(AP-76, D269): 다른 작업이나 워커가 끝나야 할 수 있는 일이다. 페이지는 "기다리는 중" 묶음에 둔다.
      // 두 표시는 줄 끝에서 어느 순서로 와도 읽는다. text에서는 둘 다 뺀다. text는 완료·의견·처음 본 시각을 맞추는 열쇠라서,
      // PM이 조건이 풀려 기다림 표시를 지워도 같은 할 일로 남는다.
      let rest = f[2], due = null, wait = '';
      for (let i = 0; i < 2; i++) {
        const d = !due && rest.match(TODO_DUE_RE);
        if (d) { due = d; rest = rest.slice(0, d.index); continue; }
        const w = !wait && rest.match(TODO_WAIT_RE);
        if (w && w[1].trim()) { wait = w[1].trim(); rest = rest.slice(0, w.index); continue; }
        break;
      }
      const text = rest.trim();
      if (text) cur.todos.push({ text, due: due ? `${due[1]} ${due[2] || '23:59'}` : '', held: !!todoKey[1], wait });
      continue;
    }
    if (f && f[1].trim() === '회고' && !fence && !commentDepth && !/<!--|-->/.test(line)) {
      cur.retroResolved = /^(?:대상 아님|끝남)(?:\s*\(.+\)|\s+[—–-]\s+.+)?$/.test(f[2].trim());
    }
    if (f) cur.fields[f[1].trim()] = f[2].trim();
  }
  return tasks.map(t => {
    const task = {
    id: t.id, title: t.title, ...taskState.parse(t.fields['상태'] || ''),
    next: t.fields['다음 행동'] || '', waiting: t.fields['기다리는 대상'] || '', worker: t.fields['워커'] || '', prs: t.prs, todos: t.todos,
    lead: t.fields['팀장'] || '', checks: parseChecks(t.fields['점검']),
    };
    if (task.status === '끝남' && t.assignment && !sources.get(t.id)?.disputedKeys) {
      const ai = assignmentAI(t.assignment);
      if (ai) task.recordedAI = ai;
    }
    if (t.retroResolved) Object.defineProperty(task, 'retroResolved', { value: true });
    return deps ? deps.attach(task,t.display,t.fields['회고']) : task;
  });
}

// Only a bounded, complete assignment record can supply a service badge.
function assignmentAI(line) {
  if (line.length > 512) return null;
  const value = line.slice(line.indexOf(':')+1).trim()
    .replace(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\s*·\s*/, '');
  const partial = /^(?:worker|complex)\s+(Astra)\s+(low|medium|high|xhigh|max)$/.exec(value);
  if (partial) return {model:partial[1], effort:partial[2]};
  const fields = {};
  const tokens = value
    .replace(/^(?:워커\s+)?ctx_[a-f0-9]{12}(?:\s+|,\s*)/i,'')
    .replace(/(?:^|\s)--(agent|model|effort)\s+/g,' $1=').trim()
    .replace(/추론 강도/g,'effort').replace(/AI 서비스/g,'service')
    .replace(/\s*[:=]\s*/g,'=').split(/[\s,·]+/);
  for (const token of tokens) {
    const match = /^(?:(agent|service|서비스|AI|model|모델|effort|강도)=)?([a-z0-9.-]{1,48})$/i.exec(token);
    if (!match) return null;
    const key = /^(model|모델)$/i.test(match[1]) ? 'model' : /^(effort|강도)$/i.test(match[1]) ? 'effort' : 'service';
    if (fields[key]) return null;
    fields[key] = match[2].toLowerCase();
  }
  if (fields.service === 'gemini') fields.service = 'antigravity';
  const models = {
    codex: /^gpt-\d+(?:\.\d+)?(?:-(?:astra|luna|codex|mini|pro))*$/,
    claude: /^(?:claude-)?(?:opus|haiku|sonnet)(?:-\d+)*$/,
    antigravity: /^gemini-\d+(?:\.\d+)?(?:-(?:neon|pro|flash))*$/
  };
  if (!Object.hasOwn(models,fields.service) || (fields.model && !models[fields.service].test(fields.model)) ||
      (fields.effort && !['low','medium','high','xhigh','max'].includes(fields.effort))) return null;
  return fields;
}

// ---- 팀장 (AP-40, D160) ----
// 장부 `- 점검: 계획 디자인 통과, 결과 보안 대기`: 항목마다 <계획|결과> <디자인|개발|보안> <대기|통과|수정 요청>이다. 형식이 맞지 않는 항목은 버린다.
const CHECK_RE = /^(계획|결과)\s+(디자인|개발|보안)\s+(대기|통과|수정 요청)$/;
function parseChecks(field) {
  return String(field || '').split(/[,·]/).map(x => x.trim().match(CHECK_RE)).filter(Boolean).map(m => ({ kind: m[1], role: m[2], state: m[3] }));
}
// 장부 `- 팀장: 디자인 ctx_… 끝남, 보안 ctx_…`: ctx 바로 앞의 역할 이름과 끝났는지를 읽는다. 끝났는지는 `- 워커:` 줄과 같은 규칙(workerCtxs)이다.
function leadCtxs(field) {
  const text = String(field || '');
  return workerCtxs(text).map(x => { const before = text.slice(0, text.indexOf(x.ctx)); const m = before.match(/(디자인|개발|보안)[^가-힣]*$/); return { ...x, role: m ? m[1] : '' }; });
}
// projects.md 표의 "팀장" 칸(6번째 칸). 값은 디자인·개발·보안을 ·로 이은 것이나 없음이다. 칸이 없으면 꺼진 것으로 본다.
function leadRoles(registry) {
  return Object.fromEntries([...registeredProjects(registry)].map(([project,row])=>[project,row.on]));
}
// 기준 문서 수정 요청: standards/<프로젝트>/requests/<id>.md. 페이지가 status: new로 만들고, 팀장이 결정을 올리면 proposed, PM이 처리하면 handled가 된다.
// 규칙 파일(harness/)에 대한 요청은 projects.md에서 다루는 범위에 `harness/`가 있는 첫 프로젝트(guides.platformProject)의
// standards/<프로젝트>/requests/에 둔다(AP-54).
const STD_REQ_ID = /^S\d{8}-\d{6}-[a-z0-9]{3}$/;
function registeredProjects(registry) {
  try {
    if (!teamModule.blocked(ROOT)) {
      const reg = teamModule.registry(ROOT);
      if (registry !== undefined && registry !== reg.table.text) return new Map();
      // Mirror the display's unique PM ownership requirement before routing.
      for (const row of reg.rows.values()) {
        const handle = row.terminal.match(/term_[0-9a-f-]{36}/)?.[0];
        if (handle && (row.terminal.replaceAll('`','') !== handle || reg.table.text.split(handle).length !== 2))
          return new Map();
      }
      return reg.rows;
    }
  } catch { /* 등록표를 확인할 수 없으면 배정하지 않는다. */ }
  return new Map();
}
function standardsRequests() {
  const out = [];
  let pending, projects, reg, claims;
  try {
    if(teamModule.blocked(ROOT))return [];
    pending=guides.received(ROOT);
    reg=teamModule.registry(ROOT); projects=registeredProjects(reg.table.text).keys();
    claims=teamModule.receiptClaims(ROOT);
  }catch{return [];}
  for (const project of projects) {
    try { guides.safe(ROOT,'standards/'+project+'/requests',true); } catch { continue; }
    for (const n of readDir(path.join('standards', project, 'requests')).filter(n => n.endsWith('.md') && STD_REQ_ID.test(n.slice(0, -3)))) {
      let text = '';
      try {
        const rel='standards/'+project+'/requests/'+n;
        if(pending.has(rel.toLowerCase()))continue;
        text=guides.snapshot(ROOT,rel).text.replace(/\r\n/g,'\n');
      }catch{continue;}
      try {
        const request=teamModule.routedRequest(ROOT,reg,project,n.slice(0,-3),text,claims);
        if(request) out.push(request);
      } catch { /* 확인할 수 없는 요청은 보존하고 배정에서 제외한다. */ }
    }
  }
  if(teamModule.blocked(ROOT) || guides.snapshot(ROOT,'projects.md').key!==reg.table.key)return [];
  return out;
}
// 작업 현황의 팀장 배지 (AP-40): 프로젝트마다 켠 역할과 지금 실행 중인 역할. Orca 상태는 기다리지 않고 마지막으로 읽은 값을 쓴다.
// live가 null이면 Orca 상태를 모르는 것이다. 페이지는 배지를 꺼진 색으로 그리고 설명에 "모름"을 적는다.
// 계산이 실패해도 /api/state 전체가 실패하지 않게 빈 값을 반환한다(개발 기준 1절 12번).
function leadView(projects, registry, ow) {
  try {
  if (teamModule.blocked(ROOT)) return null;
  const roles = leadRoles(registry), out = {};
  for (const p of projects) {
    if (!(roles[p.name] || []).length) continue;
    const l = liveCtxs(p.tasks.flatMap(t => leadCtxs(t.lead).map(x => ({ ...x, task: t.id }))), ow);
    out[p.name] = { roles: roles[p.name], live: l && l.map(x => ({ role: x.role, task: x.task })) };
  }
  return out;
  } catch { return null; }
}
// 장부에 끝남으로 적히지 않았고 Orca가 끝났다고 하지 않는 ctx가 실행 중이다. Orca 목록에 없는 ctx는 터미널이 닫힌 것이다.
// ow가 null(Orca 상태를 읽지 못함)이면 null(모름)을 반환한다.
function liveCtxs(list, ow) {
  const open = list.filter(x => !x.ended);
  if (!open.length) return [];
  if (!ow) return null;
  return open.filter(x => ow.has(x.ctx) && !ow.get(x.ctx).done);
}
// PM을 닫으면 안 되는가: 실행 중인 워커나 팀장이 있거나, 장부에 끝나지 않은 ctx가 있는데 Orca 상태를 모른다 (AP-40, AP-41 발견).
function pmBusy(tasks, ow) {
  const wl = liveCtxs(tasks.flatMap(t => workerCtxs(t.worker)), ow), ll = liveCtxs(tasks.flatMap(t => leadCtxs(t.lead)), ow);
  return wl === null || ll === null || wl.length > 0 || ll.length > 0;
}
// 재시작 판정(restart-safety.js, AP-67)에 넘길 값을 장부와 Orca 상태로 모은다. 파일을 읽지 않는다.
// 워커와 팀장 수는 pmBusy와 같은 방법(장부의 ctx 중 Orca가 끝나지 않았다고 하는 것)으로 센다. ow가 null이고 끝나지 않은 ctx가 있으면 null(모름)이다.
function restartSnapshot(projects, decisions, ow, jobs, now) {
  const tasks = (projects || []).flatMap(p => p.tasks || []);
  const wl = liveCtxs(tasks.flatMap(t => workerCtxs(t.worker)), ow), ll = liveCtxs(tasks.flatMap(t => leadCtxs(t.lead)), ow);
  return { workers: wl && wl.length, leads: ll && ll.length, drafts: restartMod.countDrafts(decisions, now), jobs };
}
// 이 서버의 지금 상태로 판정한다. 계산이 실패해도 /api/state가 실패하지 않게 null을 돌려준다.
function restartNow(s, ow) {
  if (!(ow instanceof Map) || ow.queueIncomplete) return { safe: false, reasons: ['워커 상태 모름'] };
  try { return restartMod.restartSafety(restartSnapshot(s.projects, s.decisions, ow, serverJobs(), Date.now())); }
  catch { return null; }
}

// Orca를 기다리는 동안 바뀐 작업과 결정도 반영한다.
async function manualSafety(fresh) {
  const unknown = { safe: false, reasons: ['작업 상태 모름'] };
  try {
    const age = Date.now() - orcaWorkerCache.at;
    const workers = fresh ? await freshOrcaWorkers(true)
      : orcaWorkerCache.at > 0 && age >= 0 && age < 20000 && orcaWorkerCache.restartVerified === true ? orcaWorkerCache.data : null;
    let incomplete = false;
    const s = state(null, () => { incomplete = true; });
    if (incomplete) return unknown;
    const result = restartNow(s, workers);
    if (!result?.safe) return result || unknown;
    // The ledger can lag Orca. Require all dispatches to be idle, as in autoSnapshot.
    const unfinished = [...workers.values()].filter(w => !w.done).length;
    return unfinished ? { safe: false, reasons: [`워커 ${unfinished}명 실행 중`] } : result;
  } catch { return unknown; }
}

// ---- 대기 순서 (AP-49, D165) ----
// 한 번에 실행하는 워커 수. pm.md Dispatch 절의 "At most 3 workers"와 같은 값이다. 팀장은 세지 않는다.
const WORKER_LIMIT = 3;
// 장부 머리말(첫 `##` 앞)의 `- 대기 순서: AP-44, AP-42` 줄. 줄이 없으면 null, `없음`이면 []다. 첫 `##` 뒤의 같은 꼴 줄은 읽지 않는다.
function parseQueue(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^##\s/.test(line)) return null;
    const m = line.match(/^- 대기 순서:\s*(.*)$/);
    if (m) return (m[1].match(/[A-Z]{1,6}-\d{1,4}/g) || []).filter((x, i, a) => a.indexOf(x) === i);
  }
  return null;
}
// runs/<작업>/user-queue.md 한 줄: - YYYY-MM-DD HH:MM first. PM이 그 아래에 "  - 처리 (PM, ...): ..." 줄을 적는다. 처리 안 된 요청 수를 센다.
function countQueueAsks(text) {
  let n = 0, last = false;
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} first\s*$/.test(line)) { n++; last = true; }
    else if (last && /^\s+- 처리/.test(line)) { n--; last = false; }
  }
  return n;
}
const queueAsks = taskId => countQueueAsks(readRun(taskId, 'user-queue.md', 40000));
// 작업 현황의 PM 줄과 할 수 있음 카드에 쓰는 값. live는 실행 중 워커 수(Orca 상태를 모르면 null), waiting은 할 수 있음 작업 수다.
// order는 대기 순서 줄에서 지금 할 수 있음인 작업만 남긴 순번(1부터)이다. 줄이 없으면 null, 줄에 없는 작업은 넣지 않는다.
function queueInfo(tasks, queue, ow, asksOf) {
  const can = tasks.filter(t => t.status === '할 수 있음');
  const wl = liveCtxs(tasks.flatMap(t => workerCtxs(t.worker)), ow);
  let order = null;
  if (queue) { order = {}; queue.filter(id => can.some(t => t.id === id)).forEach((id, i) => { order[id] = i + 1; }); }
  const asks = {};
  for (const t of can) { const n = asksOf(t.id); if (n > 0) asks[t.id] = n; }
  return { live: wl === null ? null : wl.length, max: WORKER_LIMIT, waiting: can.length, order, asks };
}
// /api/state의 queue 값. 프로젝트 하나가 실패해도 나머지는 보인다. 실패한 프로젝트는 null이고 페이지는 그 프로젝트의 표시를 그리지 않는다.
function queueView(projects, register, cache=orcaWorkerCache) {
  const out = Object.create(null);
  for (const p of projects) {
    try { out[p.name] = { ...queueInfo(p.tasks, p.queue, null, queueAsks), max: p.name === 'mission-control' ? 5 : WORKER_LIMIT, live: null }; }
    catch { out[p.name] = null; }
  }
  const view = cache.occupancy;
  if (!view?.lookup) {
    // 일반 캐시는 장부의 워커 배정과 Orca 상태를 대조한다. 부분 조회는 빈 목록으로 보지 않는다.
    const workers = cache.data;
    if (!(workers instanceof Map) || cache.complete === false || workers.queueIncomplete ||
        (cache.at != null && Date.now() - cache.at > 40000)) return out;
    for (const p of projects) {
      if (!out[p.name]) continue;
      const refs = p.tasks.flatMap(t => workerCtxs(t.worker));
      const active = liveCtxs(refs, workers);
      if (active.every(x => workers.get(x.ctx)?.done === false))
        out[p.name].live = new Set(active.map(x => x.ctx)).size;
    }
    return out;
  }
  if (!cache.complete || !cache.data || view?.id !== cache.readId || !view?.lookup) return out;
  const counts = view.lookup.page?.(projects.map(p => [p.name, p.ledgerText]));
  for (const p of projects) {
    const n = counts?.get(p.name);
    if (out[p.name] && Number.isSafeInteger(n) && n >= 0) out[p.name].live = n;
  }
  if (counts) register(() => {
    const current = cache.complete && cache.data && cache.occupancy === view && cache.readId === view.id;
    if (current) counts.recheck();
    let changed = false;
    for (const p of projects) {
      const row = out[p.name];
      if (row && row.live !== null && (!current || counts.get(p.name) !== row.live)) {
        row.live = null;
        changed = true;
      }
    }
    return changed;
  });
  return out;
}

// 다른 장부로 옮겨진 작업이면 받은 장부 이름을, 아니면 ''를 돌려준다. 옮겨진 작업의 회고는 받은 장부가 맡는다.
// (1) 다음 행동에 `ledger/<다른 장부>.md`와 "옮겼/옮김/이관"이 함께 적혀 있고 그 장부에 같은 id가 있다.
// (2) 같은 id가 다른 장부에도 있고, 이 행은 끝남인데 다른 장부의 행은 끝나지 않았다(그 행이 이 장부로 옮겼다고 적은 경우는 뺀다).
// 두 장부 모두 끝남이고 옮겼다는 말이 없으면 어느 쪽이 원래인지 알 수 없으므로 빼지 않는다.
function movedAway(p, t, projects) {
  const others = projects.filter(q => q.name !== p.name && q.tasks.some(x => x.id === t.id));
  if (!others.length) return '';
  if (/옮겼|옮김|이관/.test(t.next)) {
    for (const m of t.next.matchAll(/ledger\/([a-z0-9][a-z0-9-]{0,40})\.md/g)) {
      const q = others.find(o => o.name === m[1]);
      if (q) return q.name;
    }
  }
  if (t.status === '끝남') {
    const back = x => /옮겼|옮김|이관/.test(x.next) && x.next.includes(`ledger/${p.name}.md`); // 다른 장부 행이 이 장부로 옮겼다고 적었으면 이 장부가 맡는다.
    const q = others.find(o => o.tasks.some(x => x.id === t.id && x.status !== '끝남' && !back(x)));
    if (q) return q.name;
  }
  return '';
}

function pmTerminals(registry) {
  const map = {};
  for (const [name,row] of registeredProjects(registry)) {
    const t = row.terminal.match(TERM_RE);
    if (t) map[name] = t[0];
  }
  return map;
}

function pmStates(registry) {
  const map = {};
  for (const [name,row] of registeredProjects(registry)) {
    if (['실행 중','종료'].includes(row.pmState)) map[name] = row.pmState;
  }
  return map;
}

// ---- 보관 (AP-25, D149): platform/tidy.js가 끝난 지 2일(tidy.js의 LEDGER_DAYS)이 지난 장부 항목을 ledger/archive/<프로젝트>-<YYYY-MM>.md로,
// 30일이 지난 applied·dropped 결정을 decisions/archive/로 옮긴다.
// 보관된 작업은 p.archived에 따로 둔다. sweep, PM 시작 판정, 할 일, PR 감시는 장부 본문(p.tasks)만 본다.
// PR 목록, 세션 목록, 하루 리포트, 지표는 allTasks(p)로 보관된 작업도 찾는다. 보관된 결정은 s.decisions에 그대로 섞는다.
const ARCHIVE_RE = /^([a-z0-9][a-z0-9-]{0,40})-(\d{4}-\d{2})\.md$/;
function ledgerFiles(name) {
  const archived = readDir(path.join('ledger', 'archive')).filter(f => { const m = f.match(ARCHIVE_RE); return m && m[1] === name; }).sort()
    .map(f => path.join(ROOT, 'ledger', 'archive', f));
  return [path.join(ROOT, 'ledger', `${name}.md`), ...archived];
}
const allTasks = p => p.tasks.concat(p.archived || []);

// One immutable generation per process. Only cache parsed data, never authorization.
const decisionStore = require('./decision-view').store(ROOT,ID_RE,parseDecision,
  d=>UNANSWERED.includes(d.status) ? stateAPI.digest(d) : null);
// These callers use only project assignments. Keep decision-dependent paths on state().
function projectState(snapshot) {
  return state(snapshot, undefined, false, {rows:[]});
}
function state(snapshot, failed, strict=false, generation) {
  const deps = failed && require("./dependencies");
  const terms = pmTerminals(snapshot?.registry);
  const pmState = pmStates(snapshot?.registry);
  const current = snapshot && new Map(snapshot.ledgers);
  const names = new Set(current ? current.keys() : readDir('ledger',err=>failed?.(null,'ledger',err)).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)));
  const active = new Set(names);
  const archives = readDir('ledger/archive',err=>{ if(err.code!=='ENOENT') failed?.(null,'archive',err); });
  for (const f of archives) {
    const match = ARCHIVE_RE.exec(f);
    if (match) names.add(match[1]);
  }
  const projects = [...names].sort().map(name => {
    let text;
    try { text = active.has(name) ? current?.get(name) ?? fs.readFileSync(path.join(ROOT, 'ledger', name + '.md'), 'utf8') : '';
    } catch(err) { if(!failed) throw err; failed(name,'ledger',err); return null; }
    const prSources = new Map();
    const p = { name, hasPm: !!terms[name], pmState: pmState[name] || '', tasks: parseLedger(text, prSources, undefined, deps) };
    // 대기 순서 줄(AP-49). 응답에는 queue(queueView)로만 내보낸다.
    if (current) Object.defineProperty(p, 'ledgerText', { value: text });
    Object.defineProperty(p, 'queue', { value: parseQueue(text), enumerable: false });
    const archived = [], archiveGroups = new Map();
    // 같은 id가 여러 보관 파일에 있으면(장부로 되돌렸다가 다시 보관) 나중 달의 항목만 쓴다.
    for (const file of archives.filter(f=>ARCHIVE_RE.exec(f)?.[1]===name).sort().map(f=>path.join(ROOT,'ledger','archive',f))) {
      let list = [];
      try { list = parseLedger(fs.readFileSync(file, 'utf8'), prSources); } catch (err) { failed?.(name,'archive',err); }
      // Keep duplicate evidence from the newest month for the read view only.
      for (const id of new Set(list.map(t => t.id))) archiveGroups.set(id, []);
      for (const t of list) archiveGroups.get(t.id).push(t);
      for (const t of list) { const i = archived.findIndex(x => x.id === t.id); if (i >= 0) archived.splice(i, 1); archived.push(t); }
    }
    // 열거하지 않는 속성이라 /api/state 응답(JSON)에는 들어가지 않는다.
    Object.defineProperty(p, 'archiveGroups', { value: archiveGroups });
    Object.defineProperty(p, 'archived', { value: archived.filter(t => !p.tasks.some(x => x.id === t.id)), enumerable: false });
    return p;
  }).filter(Boolean);
  const readDecisions = (dir, archived) => stateAPI.list(ROOT,dir,archived || !strict).filter(f => ID_RE.test(f.slice(0, -3)) && f.endsWith('.md')).sort().map(f => {
    const d = parseDecision(fs.readFileSync(path.join(ROOT, dir, f), 'utf8'));
    return d && { ...d, id: f.slice(0, -3), ...(archived ? { archived: true } : {}) };
  }).filter(Boolean);
  const live = generation ? [] : readDecisions('decisions', false);
  const decisions = generation?.rows ?? live.concat(readDecisions(path.join('decisions', 'archive'), true).filter(d => !live.some(x => x.id === d.id)))
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  for (const p of projects) for (const t of allTasks(p)) {
    if (t.status !== '끝남' || !/옮겼|옮김|이관/.test(t.next)) continue;
    const dest = projects.find(q => q !== p && t.next.includes('ledger/' + q.name + '.md') && allTasks(q).some(x => x.id === t.id));
    if (dest) t.transfer = dest.name;
  }
  return { projects, decisions, generatedAt: new Date().toISOString() };
}

// ---- 작업 단계: 이미 있는 증거 파일과 결정으로 작업이 어디까지 왔는지 계산한다 ----
// 답이 아직 없는 결정. draft는 new-decision.js가 막 만든 빈 결정이라 답할 결정도, 답한 결정도 아니다.
const UNANSWERED = ['open', 'question', 'draft'];
const isAnswered = d => !UNANSWERED.includes(d.status);
// 만든 지 30분이 지나도 draft인 결정. 채우고 open으로 바꾸는 단계를 빠뜨린 세션이 있으면 페이지에 뜨지 않아 작업이 멈춘다.
const STALE_DRAFT_MS = 30 * 60000;
const staleDraft = (d, now) => d.status === 'draft' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(d.asked_at || '')
  && now - new Date(d.asked_at.replace(' ', 'T')).getTime() > STALE_DRAFT_MS;
const TASK_RE = /^[A-Z]{1,6}-\d{1,4}$/;
function taskProgress(t, decisions, project, runs=true, includePr=false) {
  const dir = path.join(ROOT, 'runs', t.id);
  const ok = TASK_RE.test(t.id);
  const has = f => runs && ok && fs.existsSync(path.join(dir, f));
  let last = 0;
  if (runs && ok) {
    try { for (const f of fs.readdirSync(dir)) { if (!includePr && /^(pr-request|skip-review|pr-review|team-share)\.md$/.test(f)) continue; const m = fs.statSync(path.join(dir, f)).mtimeMs; if (m > last) last = m; } } catch { /* 실행 기록이 없다. */ }
  }
  const mine = decisions.filter(d => d.task === t.id && d.project === project);
  // 결정 파일의 수정 시각은 정리 작업으로도 바뀌므로, 파일에 적힌 질문·답 시각을 쓴다.
  for (const d of mine) for (const v of [d.asked_at, d.answered_at]) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v || '')) continue;
    const m = new Date(v.replace(' ', 'T')).getTime();
    if (m > last) last = m;
  }
  const done = t.status === '끝남';
  const plans = mine.filter(d => decisionKind(d) === 'plan');
  const plan = plans.some(isAnswered);
  const verify = has('verify.md'), review = has('review.md'), pr = includePr && has('summary.md');
  let names, raw;
  if (includePr && (plans.length || verify || review || pr)) {
    names = ['계획', '구현', '검증', '리뷰', 'PR', '머지'];
    raw = [plan, verify, verify, review, pr, done];
  } else {
    names = ['시작', '보고', '마무리'];
    raw = [has('spec.md') || t.status === '진행 중', has('report.md'), done];
  }
  // 뒤 단계가 끝났으면 앞 단계도 끝난 것으로 본다.
  let later = done;
  const flags = [];
  for (let i = raw.length - 1; i >= 0; i--) { later = later || raw[i]; flags[i] = later; }
  const steps = names.map((name, i) => ({ name, done: flags[i] }));
  const cur = steps.find(x => !x.done);
  return { steps, cur: cur ? cur.name : null, lastAt: last ? new Date(last).toISOString() : null };
}

// ---- 사용자 할 일: 장부의 `- 사용자 할 일:` 줄과 runs/<작업>/user-todo.md, user-done.md ----
function readRun(taskId, name, max) {
  if (!TASK_RE.test(taskId)) return '';
  try { return fs.readFileSync(path.join(ROOT, 'runs', taskId, name), 'utf8').slice(0, max); } catch { return ''; }
}
// ---- 참조 문서 보기 (AP-16, AP-73, AP-84): 할 일 카드가 가리키는 ai-team 안의 파일과 폴더를 읽기 전용으로 내준다 ----
// AP-16은 runs/<작업>/<이름>.md 만 열었다. AP-73에서 하위 폴더, 다른 글 파일, 폴더 목록, runs 밖의 데이터·규칙 폴더로 넓혔다.
// 허용: DOC_DIRS 아래의 상대 경로. 조각마다 DOC_SEG_RE. 파일은 DOC_EXT_RE 확장자만. 폴더는 끝에 `/`를 붙여 묻는다.
//   harness/는 규칙 파일만 연다(AP-84): DOC_HARNESS_FILES와 harness/stages·harness/skills 아래 .md.
//   harness/repos·servers·orchestrator-notes.md는 데이터 경로(보안 기준 6절 3번, release.js DATA)라서 거절한다.
// 거절: `..`·점으로 시작하는 이름, 역슬래시, 드라이브·절대 경로, Windows 장치 이름, DOC_DENY_RE 이름(personal_token, env, 비밀 파일),
// realpath가 허용 폴더 밖이거나 실제 이름이 거절 대상인 링크·junction, NUL 바이트가 든 파일(UTF-16 포함), DOC_MAX보다 큰 파일,
// `.git`이 있는 폴더 아래(복사해 온 고객 저장소),
// runs/<작업>/scratch 아래의 복사한 소스 트리(AP-84): DOC_SRC_SEGS 이름의 폴더 아래, DOC_PROJECT_FILES가 있는 폴더 아래,
// 내용에 개인 키·토큰 형식(tidy.js SECRET_VALUE_RES)이나 서비스 계정 키가 있는 파일.
// 폴더 목록은 파일 경로가 거절하는 것을 모두 숨긴다(AP-73 보안 점검 1번, AP-84 Low). 확인하지 못한 항목은 이름도 보이지 않고 more로만 센다.
const { SECRET_VALUE_RES } = require('./tidy');
const DOC_DIRS = ['runs', 'decisions', 'ledger', 'standards', 'harness', 'requests'];
const DOC_SEG_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/; // 점으로 시작하는 이름(.env, ..)은 여기서 빠진다.
const DOC_EXT_RE = /\.(md|txt|sql|sh|json|tsv|csv|log|ya?ml)$/i;
const DOC_DENY_RE = /personal[_-]?token|secret|token|credential|passw|(^|[._-])env($|[._-])|\.(pem|key|pfx|p12|ppk)$|id_(rsa|dsa|ecdsa|ed25519)|adminsdk|service[_-]?account|tfvars|api[_-]?key|private[_-]?key|(^|[._-])auth\.json$/i;
const DOC_HARNESS_FILES = /^(collector|orchestrator|pm|worker|worker-code|design-lead|dev-lead|security-lead)\.md$/i; // harness/ 바로 아래에서 여는 규칙 파일(AP-84)
const DOC_HARNESS_DIRS = ['stages', 'skills']; // harness/ 아래에서 여는 폴더. 그 안의 .md만 연다(AP-84).
const DOC_SRC_SEGS = ['src', 'dist', 'build', 'node_modules', 'vendor']; // runs/<작업>/scratch 아래에서 이 이름의 폴더는 복사한 소스로 본다(AP-84)
// runs/<작업>/scratch 아래에서 이 파일이 있는 폴더는 복사한 프로젝트로 본다(AP-84). `.git`은 scratch 밖에서도 본다(isClone).
const DOC_PROJECT_FILES = ['package.json', 'composer.json', 'pom.xml', 'build.gradle', 'go.mod', 'pyproject.toml', 'Cargo.toml', 'nest-cli.json', 'tsconfig.json'];
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i; // Windows 장치 이름
const DOC_MAX = 200000; // 글자 수가 아니라 바이트. 페이지 한 칸에 보일 만한 크기.
const DOC_LIST_MAX = 200; // 폴더 목록에 보이는 항목 수
// 폴더 목록 한 번에 하는 일의 상한(AP-84). 요청 처리가 동기라서 큰 폴더가 서버를 멈추지 않게 한다. 상한에 걸리면 남은 항목은 more로 센다.
const DOC_LIST_READ_MAX = 2000; // 폴더에서 이름을 읽는 항목 수
const DOC_LIST_SCAN_MAX = 400; // 내용이나 하위 폴더를 확인하는 항목 수
const DOC_LIST_SCAN_BYTES = 4000000; // 내용 검사로 읽는 바이트 합계(약 4 MB)
const docNameOk = n => DOC_SEG_RE.test(n) && !DEVICE_RE.test(n) && !DOC_DENY_RE.test(n);
// 서비스 계정 키(JSON)의 "private_key" 칸. 설명 문서가 "type": "service_account"를 인용할 수 있어 그 형식은 .json 파일에서만 본다.
const docSecret = (text, name) => SECRET_VALUE_RES.some(re => re.test(text)) || /"private_key"\s*:/.test(text) || (/\.json$/i.test(name) && /"type"\s*:\s*"service_account"/.test(text));
const isClone = dir => { try { return fs.existsSync(path.join(dir, '.git')); } catch { return true; } };
// harness/ 아래 실제 경로 조각(innerSegs)이 규칙 파일인지 본다(AP-84).
const docHarnessOk = (s, dir) => s.length === 1 ? (dir ? DOC_HARNESS_DIRS.includes(s[0].toLowerCase()) : DOC_HARNESS_FILES.test(s[0]))
  : s.length === 2 && !dir && DOC_HARNESS_DIRS.includes(s[0].toLowerCase()) && /\.md$/i.test(s[1]);
// 폴더 하나를 보여 주면 안 되는지 본다: `.git`이 있거나, runs/<작업>/scratch 아래에서 소스 폴더 이름이거나 프로젝트 파일이 있다.
function docDirRefused(top, realTop, d) {
  if (isClone(d)) return true;
  const rs = path.relative(realTop, d).split(path.sep);
  if (top !== 'runs' || rs.length < 2 || rs[1].toLowerCase() !== 'scratch') return false;
  if (rs.length >= 3 && DOC_SRC_SEGS.includes(rs[rs.length - 1].toLowerCase())) return true;
  try { return DOC_PROJECT_FILES.some(f => fs.existsSync(path.join(d, f))); } catch { return true; }
}
// d와 그 위 폴더(허용 폴더 바로 아래까지) 가운데 하나라도 거절 대상이면 true.
function docTreeRefused(top, realTop, d) {
  for (; ; d = path.dirname(d)) {
    const r = path.relative(realTop, d);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return false;
    if (docDirRefused(top, realTop, d)) return true;
  }
}
// 파일 내용 확인. 파일 경로와 폴더 목록이 같이 쓴다. [200, 글] 또는 [거절 코드, 오류].
function docFileCheck(full, size) {
  if (size > DOC_MAX) return [413, { error: '파일이 너무 커서 페이지에서 보여 주지 않습니다.' }];
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) return [415, { error: '글 파일이 아니라서 페이지에서 보여 주지 않습니다.' }];
  const text = buf.toString('utf8');
  if (docSecret(text, full)) return [403, { error: '개인 키나 토큰 형식이 들어 있어서 페이지에서 보여 주지 않습니다. 값은 비밀 값 저장소로 옮겨야 합니다.' }];
  return [200, text];
}
function readDoc(rel) {
  rel = String(rel || '');
  const bad = [400, { error: 'ai-team 안의 runs/, decisions/, ledger/, standards/, harness/, requests/ 경로만 볼 수 있습니다.' }];
  if (rel.length > 300 || /[\\:]/.test(rel) || rel.includes('..')) return bad;
  const isDir = rel.endsWith('/');
  const segs = (isDir ? rel.slice(0, -1) : rel).split('/');
  if (segs.length < 2 || segs.length > 10 || !DOC_DIRS.includes(segs[0]) || !segs.slice(1).every(docNameOk)) return bad;
  if (!isDir && !DOC_EXT_RE.test(segs[segs.length - 1])) return [400, { error: `이 종류의 파일은 볼 수 없습니다. 볼 수 있는 확장자: md, txt, sql, sh, json, tsv, csv, log, yml.` }];
  const top = path.join(ROOT, segs[0]);
  let real, realTop;
  try { real = fs.realpathSync(path.join(top, ...segs.slice(1))); realTop = fs.realpathSync(top); } catch { return [404, { error: '파일이 없습니다.' }]; }
  // 링크·junction을 따라간 실제 위치도 같은 허용 폴더 안이어야 하고, 실제 이름도 다시 확인한다.
  const inner = path.relative(realTop, real);
  if (!inner || inner.startsWith('..') || path.isAbsolute(inner)) return [400, { error: 'ai-team 허용 폴더 밖의 파일은 볼 수 없습니다.' }];
  const innerSegs = inner.split(path.sep);
  if (!innerSegs.every(docNameOk)) return [400, { error: '이 파일은 볼 수 없습니다.' }];
  if (segs[0] === 'harness' && !docHarnessOk(innerSegs, isDir)) return [400, { error: 'harness/에서는 규칙 파일(pm.md, worker.md, *-lead.md 등)과 stages/, skills/만 볼 수 있습니다.' }];
  let st;
  try { st = fs.statSync(real); } catch { return [404, { error: '파일이 없습니다.' }]; }
  // 복사해 온 저장소(.git)와 scratch 아래의 복사한 소스 트리는 보여 주지 않는다. 고객 소스의 설정 파일에 비밀 값이 들어 있을 수 있다.
  if (docTreeRefused(segs[0], realTop, st.isDirectory() ? real : path.dirname(real))) return [403, { error: '복사해 온 저장소나 소스 폴더 안의 파일은 페이지에서 보여 주지 않습니다.' }];
  // 실제 경로가 허용 범위 안이라도 별칭과 하드링크는 문서로 열지 않는다.
  if (isClone(realTop) || realTop !== path.join(fs.realpathSync(ROOT), segs[0]) ||
      real !== path.join(realTop, ...segs.slice(1)) || (st.isFile() && st.nlink !== 1)) return bad;
  if (isDir) {
    if (!st.isDirectory()) return [404, { error: '폴더가 없습니다.' }];
    // 1) 이름만으로 고른다(읽는 항목 수 상한). 2) 정렬한다. 3) 앞에서부터 내용·폴더를 확인해 보일 항목을 채운다(확인 수·바이트 상한).
    const cands = [];
    let truncated = false, seen = 0, dh;
    try {
      dh = fs.opendirSync(real);
      for (let e; (e = dh.readSync());) {
        if (++seen > DOC_LIST_READ_MAX) { truncated = true; break; }
        if (!docNameOk(e.name) || !(e.isDirectory() || (e.isFile() && DOC_EXT_RE.test(e.name)))) continue;
        if (segs[0] === 'harness' && !docHarnessOk([...innerSegs, e.name], e.isDirectory())) continue;
        cands.push({ name: e.name, dir: e.isDirectory() });
      }
    } catch { return [404, { error: '폴더가 없습니다.' }]; } finally { try { if (dh) dh.closeSync(); } catch {} }
    cands.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    const entries = [];
    let k = 0, bytes = 0;
    for (; k < cands.length && entries.length < DOC_LIST_MAX && k < DOC_LIST_SCAN_MAX; k++) {
      const e = cands[k], full = path.join(real, e.name);
      if (e.dir) { if (!docDirRefused(segs[0], realTop, full)) entries.push(e); continue; }
      let size;
      try { const file = fs.lstatSync(full); if (!file.isFile() || file.nlink !== 1) continue; size = file.size; } catch { continue; }
      if (size > DOC_MAX) continue;
      if (bytes + size > DOC_LIST_SCAN_BYTES) break; // 이 항목부터는 확인하지 않은 것으로 센다.
      bytes += size;
      try { if (docFileCheck(full, size)[0] === 200) entries.push(e); } catch {}
    }
    return [200, { path: rel, dir: true, entries, more: cands.length - k, truncated, mtime: st.mtime.toISOString() }];
  }
  if (!st.isFile()) return [404, { error: '파일이 없습니다.' }];
  if (!DOC_EXT_RE.test(real)) return [400, { error: '이 종류의 파일은 볼 수 없습니다.' }];
  const [code, out] = docFileCheck(real, st.size);
  return code === 200 ? [200, { path: rel, text: out, mtime: st.mtime.toISOString() }] : [code, out];
}
// user-done.md 한 줄: - YYYY-MM-DD HH:MM | <할 일> | <사용자가 덧붙인 말>
function doneTexts(taskId) {
  return new Set(readRun(taskId, 'user-done.md', 20000).split(/\r?\n/).map(l => (l.match(/^- [^|]*\|\s*([^|]*?)\s*(?:\||$)/) || [])[1]).filter(Boolean));
}

async function todoDone(body) {
  const project = String(body.project || ''), taskId = String(body.task || ''), text = String(body.text || '').trim();
  if (!NAME_RE.test(project) || !TASK_RE.test(taskId)) return [400, { error: '프로젝트나 작업 번호 형식이 틀립니다.' }];
  let tasks;
  try { tasks = parseLedger(fs.readFileSync(path.join(ROOT, 'ledger', `${project}.md`), 'utf8')); } catch { return [404, { error: '장부가 없습니다.' }]; }
  const t = tasks.find(x => x.id === taskId);
  if (!t || !t.todos.some(x => x.text === text)) return [409, { error: '장부에 이 할 일이 없습니다. PM이 이미 고쳤을 수 있습니다.' }];
  if (doneTexts(taskId).has(text)) return [409, { error: '이미 완료로 알렸습니다.' }];
  const memo = String(body.memo || '').slice(0, 500).replace(/[\r\n|]+/g, ' ').trim();
  const dir = path.join(ROOT, 'runs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'user-done.md');
  fs.appendFileSync(file, `- ${now()} | ${text.replace(/\|/g, '/')}${memo ? ` | ${memo}` : ''}\n`, 'utf8');
  // 사용자가 쓴 글은 터미널로 보내지 않는다. 작업 번호와 파일 경로만 보낸다.
  const terminal = pmTerminals()[project];
  let notify;
  if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[project] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `User done for ${taskId}`, `User done for ${taskId}. Read ${file} and follow the User done rule in pm.md.`);
  return [200, { ok: true, notify }];
}

// ---- 사용자 할 일에 대한 의견: 사용자가 할 일이 틀렸다고 보거나 물어볼 것이 있을 때 PM에 보낸다 ----
// runs/<작업>/user-ask.md 한 줄: - YYYY-MM-DD HH:MM | <할 일> | <사용자의 글>. PM이 그 아래에 "  - 답 (PM, ...): ..." 줄을 적는다.
function todoAsks(taskId) {
  const out = [];
  for (const line of readRun(taskId, 'user-ask.md', 40000).replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \| (.*?) \| (.*)$/);
    if (m) out.push({ at: m[1], todo: m[2], text: m[3], answer: '' });
    else if (out.length && /^\s+- 답/.test(line)) out[out.length - 1].answer = line.replace(/^\s+- /, '').slice(0, 1500);
  }
  return out;
}
async function todoAsk(body) {
  const project = String(body.project || ''), taskId = String(body.task || ''), text = String(body.text || '').trim();
  if (!NAME_RE.test(project) || !TASK_RE.test(taskId)) return [400, { error: '프로젝트나 작업 번호 형식이 틀립니다.' }];
  const memo = String(body.memo || '').replace(/\s*[\r\n]+\s*/g, ' / ').replace(/\|/g, '/').trim();
  if (!memo) return [400, { error: '의견을 적어 주세요.' }];
  if (memo.length > 1000) return [400, { error: '의견은 1000자까지입니다.' }];
  let tasks;
  try { tasks = parseLedger(fs.readFileSync(path.join(ROOT, 'ledger', `${project}.md`), 'utf8')); } catch { return [404, { error: '장부가 없습니다.' }]; }
  const t = tasks.find(x => x.id === taskId);
  if (!t || !t.todos.some(x => x.text === text)) return [409, { error: '장부에 이 할 일이 없습니다. PM이 이미 고쳤을 수 있습니다.' }];
  const dir = path.join(ROOT, 'runs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'user-ask.md');
  fs.appendFileSync(file, `- ${now()} | ${text.replace(/\|/g, '/')} | ${memo}\n`, 'utf8');
  // 사용자가 쓴 글은 터미널로 보내지 않는다. 작업 번호와 파일 경로만 보낸다.
  const terminal = pmTerminals()[project];
  let notify;
  if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[project] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `User question for ${taskId}`, `User question for ${taskId}. Read ${file} and follow the User question rule in pm.md.`);
  return [200, { ok: true, notify }];
}

// ---- 멈춘 워커 알리기 (AP-34): 메인의 "PM에게 알리기" 버튼. 그 작업의 PM에게 한 줄을 보낸다 ----
// 작업이 속한 프로젝트와 멈춘 이유는 서버가 장부와 세션 목록에서 다시 구한다. 페이지가 보낸 값은 작업 번호만 쓴다.
async function workerStopped(body) {
  const taskId = String(body.task || '');
  if (!TASK_RE.test(taskId)) return [400, { error: '작업 번호 형식이 틀립니다.' }];
  const p = stateWithProgress().projects.find(x => x.tasks.some(t => t.id === taskId));
  if (!p) return [404, { error: '장부에 이 작업이 없습니다.' }];
  if (p.tasks.find(t => t.id === taskId).status !== '진행 중') return [409, { error: '진행 중인 작업이 아닙니다.' }];
  const mine = (await sessions()).filter(x => x.role === 'worker' && x.task === taskId);
  const w = mine.find(isStuck);
  if (!w || mine.some(x => x.state === 'working')) return [409, { error: '멈춘 워커가 없습니다. 워커가 다시 움직였을 수 있습니다.' }];
  const text = `Worker for ${taskId} is stopped: ${(w.stop || stopReason(w.said.slice(-200))).en}`;
  const terminal = pmTerminals()[p.name];
  let notify;
  if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[p.name] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `Worker for ${taskId} is stopped`, text);
  return [200, { ok: true, project: p.name, text, notify }];
}

// ---- 폴더 신뢰 점검 (AP-35, D157) ----
// 워커는 workspaces/<프로젝트>에서 시작한다. 그 폴더와 상위 폴더가 모두 신뢰되지 않았거나 .claude/settings.local.json이 있으면
// 시작 확인 창이 뜰 수 있다. 신뢰 기록은 ~/.claude.json의 projects다. 서버는 키 이름과 hasTrustDialogAccepted만 읽고 고치지 않는다.
let trustCache = { at: 0, data: { untrusted: [], localSettings: [] } };
function trustGaps() {
  if (Date.now() - trustCache.at < 60000) return trustCache.data;
  const data = { untrusted: [], localSettings: [] };
  try {
    let projects = {};
    // 못 읽거나 파싱하지 못하면(Claude Code가 다시 쓰는 중일 수 있다) 신뢰 점검은 건너뛴다.
    try { projects = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).projects || {}; } catch { projects = null; }
    const norm = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const ok = new Set(Object.keys(projects || {}).filter(k => projects[k] && projects[k].hasTrustDialogAccepted === true).map(norm));
    const trusted = dir => { for (let d = path.resolve(dir); ; d = path.dirname(d)) { if (ok.has(norm(d))) return true; if (path.dirname(d) === d) return false; } };
    const base = path.join(ROOT, 'workspaces');
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (projects && !trusted(path.join(base, d.name))) data.untrusted.push(d.name);
      if (fs.existsSync(path.join(base, d.name, '.claude', 'settings.local.json'))) data.localSettings.push(d.name);
    }
  } catch { /* 폴더를 못 읽으면 알리지 않는다. */ }
  trustCache = { at: Date.now(), data };
  return data;
}

// ---- 팀 리뷰 생략: 사용자가 누르면 runs/<작업>/skip-review.md에 남기고 PM에 머지 결정을 올리라고 알린다 ----
// 서버는 머지하지 않는다. 머지는 PM이 올린 결정에 사용자가 답한 뒤 워커가 한다.
function reviewState(t, decisions) {
  const open = t.prs.filter(u => (prCache.get(u) || {}).state === 'OPEN');
  let skipAt = 0;
  if (TASK_RE.test(t.id)) { try { skipAt = fs.statSync(path.join(ROOT, 'runs', t.id, 'skip-review.md')).mtimeMs; } catch { /* 생략을 누른 적이 없다. */ } }
  const merges = decisions.filter(d => d.task === t.id && decisionKind(d) === 'merge');
  const asked = d => (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(d.asked_at || '') ? new Date(d.asked_at.replace(' ', 'T')).getTime() + 60000 : 0);
  const mergeOpen = merges.find(d => d.status === 'open' || d.status === 'question');
  // 생략을 누른 뒤에 머지 결정이 올라왔으면 PM이 처리한 것이다.
  const handled = !!mergeOpen || merges.some(d => skipAt && asked(d) >= skipAt);
  return { open, skipAt, mergeOpen: mergeOpen ? mergeOpen.id : null, pending: !!skipAt && open.length > 0 && !handled };
}

// ---- 승인 대기 PR에 대한 사용자의 요청: 병합, 리뷰 요청, 팀 공유 문구, 닫기, 의견 ----
// runs/<task>/pr-request.md에 한 줄씩 쌓는다. PM이 처리한 뒤 그 줄 아래에 "  - 처리 (...)" 줄을 적는다.
const PR_ACTIONS = { merge: '병합', review: '리뷰 요청', share: '팀 공유 문구', close: '닫기', comment: '의견' };
function prRequests(taskId) {
  if (!TASK_RE.test(taskId)) return [];
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, 'runs', taskId, 'pr-request.md'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) (merge|review|share|close|comment): (.*?)(?: \| memo: (.*))?$/);
    if (m) out.push({ at: m[1], action: m[2], prs: m[3], memo: m[4] || '', done: '' });
    else if (out.length && /^\s+- 처리/.test(line)) out[out.length - 1].done = line.replace(/^\s+- /, '').slice(0, 300);
  }
  return out;
}
async function prRequest(body) {
  const project = String(body.project || ''), taskId = String(body.task || ''), action = String(body.action || '');
  if (!NAME_RE.test(project) || !TASK_RE.test(taskId)) return [400, { error: '프로젝트나 작업 번호 형식이 틀립니다.' }];
  if (!PR_ACTIONS[action]) return [400, { error: '요청 종류가 틀립니다.' }];
  const memo = String(body.memo || '').replace(/\s*[\r\n]+\s*/g, ' / ').trim();
  if (memo.length > 1000) return [400, { error: '덧붙이는 말은 1000자까지입니다.' }];
  if (action === 'comment' && !memo) return [400, { error: '의견을 적어 주세요.' }];
  const current = guard('prRequest');
  if (!current()) return denied;
  let s;
  try { fs.accessSync(path.join(ROOT, 'ledger', `${project}.md`)); s = state(); } catch { return [404, { error: '장부가 없습니다.' }]; }
  const t = ((s.projects.find(p => p.name === project) || {}).tasks || []).find(x => x.id === taskId);
  if (!t) return [404, { error: '장부에 이 작업이 없습니다.' }];
  const r = reviewState(t, s.decisions);
  if (!r.open.length) return [409, { error: '열려 있는 PR이 없습니다.' }];
  if (action === 'merge' && r.mergeOpen) return [409, { error: `머지 결정 ${r.mergeOpen}이 이미 올라와 있습니다. 그 결정에 답해 주세요.` }];
  if (prRequests(taskId).some(x => !x.done && x.action === action && action !== 'comment')) return [409, { error: `${PR_ACTIONS[action].replace(/ 요청$/, '')} 요청이 이미 있습니다. PM이 처리하는 중입니다.` }];
  const dir = path.join(ROOT, 'runs', taskId);
  if (!current()) return denied;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'pr-request.md');
  if (!current()) return denied;
  fs.appendFileSync(file, `- ${now()} ${action}: ${r.open.map(prLabel).join(', ')}${memo ? ` | memo: ${memo}` : ''}\n`, 'utf8');
  const terminal = pmTerminals()[project];
  let notify;
  if (!NOTIFY || !current()) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[project] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `PR request for ${taskId}`, `PR request for ${taskId}. Read ${file} and follow the PR request rule in pm.md.`, current);
  return [200, { ok: true, notify }];
}

// ---- 먼저 하기 (AP-49, D165): 할 수 있음 카드의 버튼. 대기 순서 맨 앞으로 옮겨 달라고 PM에 요청한다 ----
// runs/<작업>/user-queue.md에 한 줄씩 쌓는다. 사용자가 쓴 글은 받지 않는다. PM이 처리한 뒤 그 줄 아래에 "  - 처리 (...)" 줄을 적는다.
async function queueFirst(body) {
  const project = String(body.project || ''), taskId = String(body.task || '');
  if (!NAME_RE.test(project) || !TASK_RE.test(taskId)) return [400, { error: '프로젝트나 작업 번호 형식이 틀립니다.' }];
  let tasks;
  try { tasks = parseLedger(fs.readFileSync(path.join(ROOT, 'ledger', `${project}.md`), 'utf8')); } catch { return [404, { error: '장부가 없습니다.' }]; }
  const t = tasks.find(x => x.id === taskId);
  if (!t) return [404, { error: '장부에 이 작업이 없습니다.' }];
  if (t.status !== '할 수 있음') return [409, { error: 'not-can', status: t.status }];
  if (queueAsks(taskId) > 0) return [409, { error: 'pending' }];
  const dir = path.join(ROOT, 'runs', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'user-queue.md');
  fs.appendFileSync(file, `- ${now()} first\n`, 'utf8');
  const terminal = pmTerminals()[project];
  let notify;
  if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[project] !== 'live') notify = { sent: false, pmOff: true, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `Queue request for ${taskId}`, `Queue request for ${taskId}. Read ${file} and follow the Queue request rule in pm.md.`);
  return [200, { ok: true, notify }];
}

async function skipReview(body) {
  const project = String(body.project || ''), taskId = String(body.task || '');
  if (!NAME_RE.test(project) || !TASK_RE.test(taskId)) return [400, { error: '프로젝트나 작업 번호 형식이 틀립니다.' }];
  const current = guard('prRequest');
  if (!current()) return denied;
  let s;
  try { fs.accessSync(path.join(ROOT, 'ledger', `${project}.md`)); s = state(); } catch { return [404, { error: '장부가 없습니다.' }]; }
  const t = ((s.projects.find(p => p.name === project) || {}).tasks || []).find(x => x.id === taskId);
  if (!t) return [404, { error: '장부에 이 작업이 없습니다.' }];
  const r = reviewState(t, s.decisions);
  if (!r.open.length) return [409, { error: '열려 있는 PR이 없습니다.' }];
  if (r.mergeOpen) return [409, { error: `머지 결정 ${r.mergeOpen}이 이미 올라와 있습니다.` }];
  if (r.pending) return [409, { error: '이미 요청했습니다.' }];
  const dir = path.join(ROOT, 'runs', taskId);
  if (!current()) return denied;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'skip-review.md');
  if (!current()) return denied;
  fs.appendFileSync(file, `- ${now()} 팀 리뷰 생략 (사용자 판단): ${r.open.map(prLabel).join(', ')}\n`, 'utf8');
  const terminal = pmTerminals()[project];
  let notify;
  if (!NOTIFY || !current()) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!terminal || lifecycle.pms[project] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
  else notify = await tell(terminal, `Skip team review for ${taskId}`, `Skip team review for ${taskId}. Read ${file} and follow the Skip team review rule in pm.md.`, current);
  return [200, { ok: true, notify }];
}

// ---- 사용자가 페이지에서 CoS에 보내는 지시 ----
// 사용자가 쓴 글은 터미널로 보내지 않는다. requests/<id>.md에 적고, CoS에는 파일 경로만 알린다.
// CoS가 처리한 뒤 status를 handled로 바꾸고 `## 처리`에 한 줄을 적는다. 페이지가 그 줄을 보여 준다.
const REQ_DIR = path.join(ROOT, 'requests');
const REQ_ID = /^R-\d{8}-\d{6}(-\d+)?$/;
// 초안 링크로 받는 주소. collect.js의 출처별 link 검사와 같게 둔다.
const LINK_OK = /^https:\/\/([a-z0-9-]+\.slack\.com|mail\.google\.com|(www\.|app\.)?notion\.(so|com))\//;
function requests() {
  let names = [];
  try { names = fs.readdirSync(REQ_DIR).filter(n => n.endsWith('.md') && REQ_ID.test(n.slice(0, -3))).sort().reverse().slice(0, 80); } catch { return []; }
  return names.map(n => {
    const text = fs.readFileSync(path.join(REQ_DIR, n), 'utf8').replace(/\r\n/g, '\n');
    const front = (text.match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
    const get = k => ((front.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')) || [])[1] || '').trim();
    const sec = k => {
      const i = text.indexOf(`\n## ${k}\n`);
      if (i < 0) return '';
      const rest = text.slice(i + k.length + 5);
      const j = rest.indexOf('\n## ');
      return (j < 0 ? rest : rest.slice(0, j)).trim();
    };
    return { id: n.slice(0, -3), at: get('approved_at') || get('asked_at'), status: get('status') || 'new', text: sec('지시').slice(0, 1200), result: sec('처리').slice(0, 600),
      source: get('source'), link: LINK_OK.test(get('link')) ? get('link') : '', from: get('from'), where: get('where'), sentAt: get('sent_at'), summary: sec('출처 요약').slice(0, 400),
      // 처리 답이 달린 시각 대신 파일을 마지막으로 고친 시각을 쓴다. CoS가 처리 줄을 적을 때 파일을 고친다.
      updatedAt: (() => { try { return fs.statSync(path.join(REQ_DIR, n)).mtime.toISOString(); } catch { return ''; } })() };
  });
}
async function newRequest(body,authorize) {
  const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [400, { error: '지시가 비어 있습니다.' }];
  if (text.length > 4000) return [400, { error: '4000자를 넘습니다. 긴 내용은 문서로 두고 그 위치를 적어 주세요.' }];
  const token=body.requestId;
  if(token!==undefined && (typeof token!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(token)))
    return [400,{error:'지시 번호가 올바르지 않습니다.'}];
  if(teamModule.blocked(ROOT)) return [409,{error:'팀 변경 중입니다.'}];
  const current=pinRequestDirectory(true);
  if(!current || !current()) return [409,{error:'지시 폴더를 확인하세요.'}];
  const d = new Date();
  const two = n => String(n).padStart(2, '0');
  const base = `R-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  // Keep the existing timestamp and numeric suffix grammar. The suffix survives sync and restore.
  const suffix=token && '-'+BigInt('0x'+token.replaceAll('-','')).toString();
  const duplicate=()=>suffix && fs.readdirSync(REQ_DIR).some(n=>n.endsWith(suffix+'.md') && REQ_ID.test(n.slice(0,-3)));
  const replay=[409,{error:'이미 접수한 번호입니다. 알림 전달 여부는 확인할 수 없습니다. 지시 기록을 확인하세요.'}];
  if(duplicate()) {
    recoverPublications(current);
    return replay;
  }
  let id = suffix ? base+suffix : base;
  if(!token) for (let i = 2; fs.existsSync(path.join(REQ_DIR, id+'.md')); i++) id = base+'-'+i;
  const file = path.join(REQ_DIR, id+'.md');
  const asked = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  // 본문에 `## `로 시작하는 줄이 있으면 절 구분이 깨지므로 앞에 공백을 둔다.
  const safe = text.split('\n').map(l => (/^(## |---\s*$)/.test(l) ? ' ' + l : l)).join('\n');
  const identity=token ? 'request_id: '+token+'\n' : '';
  const name=`.pending-${process.pid}-${require('node:crypto').randomBytes(16).toString('hex')}-${id}`;
  const temp=path.join(REQ_DIR,name);
  const record=`---\nid: ${id}\npublication: ${publicationHash(name)}\n${identity}asked_at: ${asked}\nasked_by: human (page)\nstatus: new\n---\n\n## 지시\n${safe}\n\n## 처리\n`;
  const busy=[503,{error:'저장 완료를 확인할 수 없습니다. 지시 기록을 확인하세요.'}];
  // Announce before checking contenders. A later writer must see either our
  // intent or our completed record. Never steal or delete another intent.
  const contenders=()=>!token ? [] : fs.readdirSync(REQ_DIR).filter(n=>{
    if(n==='.request-'+token) return true;
    const other=n!==name && n.endsWith(suffix) && pendingRequest(n);
    return other && !writerExited(other[1]);
  });
  if(contenders().length) return duplicate()?replay:busy;
  let owned;
  try {
    const {O_WRONLY,O_CREAT,O_EXCL,O_SYNC}=fs.constants;
    if(!current()) return busy;
    const fd=fs.openSync(temp,O_WRONLY|O_CREAT|O_EXCL|O_SYNC,0o600);
    try {
      owned=fs.fstatSync(fd,{bigint:true});
      fs.writeFileSync(fd,record);
    } finally { fs.closeSync(fd); }
    if(!owned.isFile() || owned.nlink!==1n) return busy;
    // Simultaneous announcements: the first name waits for others to withdraw.
    // Priority alone never grants ownership. A stalled writer still blocks us.
    let waits=0;
    for(let others=contenders();others.length;others=contenders()){
      if(others.some(n=>n<name || n.startsWith('.request-')) || waits++>=20)
        return duplicate()?replay:busy;
      await new Promise(resolve=>setTimeout(resolve,5));
      if(!current()) return busy;
    }
    if(waits && authorize){
      try { await authorize(); } catch { return [403,{error:'forbidden'}]; }
    }
    if(!current()) return busy;
    if(duplicate()) return replay;
    if(teamModule.blocked(ROOT)) return [409,{error:'팀 변경 중입니다.'}];
    const staged=fs.lstatSync(temp,{bigint:true});
    if(!staged.isFile() || staged.nlink!==1n || staged.dev!==owned.dev || staged.ino!==owned.ino ||
       staged.size!==BigInt(Buffer.byteLength(record))) return busy;
    // Publish only the complete, flushed inode. Never replace an existing request.
    if(!current()) return busy;
    fs.linkSync(temp,file);
  } finally {
    if(owned) unlinkPublication(temp,owned,current);
  }
  if(!current() || teamModule.blocked(ROOT) || fs.readFileSync(file,'utf8')!==record || !current())
    return [409,{error:'저장 결과를 확인하세요.'}];
  return [200, { ok: true, id, notify: await tellRequest(id, file) }];
}
function pendingRequest(name) {
  return /^\.pending-([1-9]\d{0,9})-[a-f0-9]{32}-(R-\d{8}-\d{6}(?:-\d+)?)$/.exec(name);
}
function writerExited(pid) {
  try { process.kill(Number(pid),0); return false; }
  catch(e) { return e.code==='ESRCH'; }
}
function publicationHash(name) {
  return require('node:crypto').createHash('sha256').update(name).digest('hex');
}
// Pin both directories for one operation. Never adopt a new parent on resume.
function pinRequestDirectory(create=false) {
  const stat=p=>fs.lstatSync(p,{bigint:true});
  const same=(p,original)=>{
    const now=stat(p);
    return now.isDirectory() && now.dev===original.dev && now.ino===original.ino;
  };
  try {
    const root=stat(ROOT);
    if(!root.isDirectory()) return;
    const real=fs.realpathSync(ROOT);
    if(create){
      try { fs.mkdirSync(REQ_DIR); } catch(e) { if(e.code!=='EEXIST') throw e; }
    }
    const dir=stat(REQ_DIR);
    if(!dir.isDirectory()) return;
    return ()=>{
      try {
        return same(ROOT,root) && same(REQ_DIR,dir) && fs.realpathSync(ROOT)===real &&
          fs.realpathSync(REQ_DIR)===path.join(real,path.basename(REQ_DIR));
      } catch { return false; }
    };
  } catch(e) {
    if(e.code!=='ENOENT' && e.code!=='ENOTDIR' && e.code!=='ELOOP') throw e;
  }
}
function unlinkPublication(temp,owned,current) {
  if(!current()) return;
  const st=fs.lstatSync(temp,{bigint:true});
  if(st.isFile() && st.dev===owned.dev && st.ino===owned.ino &&
     (owned.nlink===1n || st.nlink===2n && st.ctimeNs===owned.ctimeNs) && current()) fs.unlinkSync(temp);
}
function recoverPublications(current=pinRequestDirectory()) {
  // Only a dead local writer's exact published pair is recoverable. A lone
  // partial file, unknown alias or ambiguous owner is never removed.
  if(!current || !current()) return;
  for(const name of fs.readdirSync(REQ_DIR)){
    const match=pendingRequest(name);
    if(!match || !writerExited(match[1])) continue;
    const temp=path.join(REQ_DIR,name), file=path.join(REQ_DIR,match[2]+'.md');
    try {
      const a=fs.lstatSync(temp,{bigint:true}), b=fs.lstatSync(file,{bigint:true});
      if(!a.isFile() || !b.isFile() || a.nlink!==2n || b.nlink!==2n ||
         a.dev!==b.dev || a.ino!==b.ino || b.size>32768n) continue;
      if(!fs.readFileSync(file,'utf8').startsWith(`---\nid: ${match[2]}\npublication: ${publicationHash(name)}\n`)) continue;
      unlinkPublication(temp,b,current);
    } catch(e) { if(e.code!=='ENOENT') throw e; }
  }
}
async function tellRequest(id, file) {
  const orch = orchestratorTerminal();
  let notify;
  if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
  else if (!orch || lifecycle.orchestrator !== 'live') notify = { sent: false, reason: 'CoS가 꺼져 있습니다. 켜지면 자동 점검이 전달합니다.' };
  else notify = await tell(orch, `Human request ${id}`, `Human request: ${id}. Read ${file} and follow the Human request rule in orchestrator.md.`);
  if (!notify.sent && !/자동 점검/.test(notify.reason || '')) notify.reason = `${notify.reason || ''} 자동 점검이 다시 전달합니다.`.trim();
  return notify;
}

// ---- Slack, Gmail, Notion에서 온 요청의 초안 ----
// 수집 세션(platform/collect.js, harness/collector.md)이 status: draft 파일을 만든다.
// 사용자가 페이지에서 보내기를 눌러야 지시(status: new)가 되고, 그때 CoS에 알린다.
function draftFile(id) {
  if (!REQ_ID.test(String(id || ''))) return null;
  const file = path.join(REQ_DIR, `${id}.md`);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return /^status:\s*draft\s*$/m.test((text.match(/^---\n([\s\S]*?)\n---/) || [])[1] || '') ? { file, text } : null;
}
async function approveDraft(body) {
  const d = draftFile(body.id);
  if (!d) return [404, { error: '초안이 없거나 이미 처리했습니다.' }];
  const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [400, { error: '지시가 비어 있습니다.' }];
  if (text.length > 4000) return [400, { error: '4000자를 넘습니다.' }];
  const safe = text.split('\n').map(l => (/^(## |---\s*$)/.test(l) ? ' ' + l : l)).join('\n');
  const a = d.text.indexOf('\n## 지시\n'), b = d.text.indexOf('\n## 처리');
  if (a < 0 || b < a) return [409, { error: '초안 파일의 형식이 깨졌습니다.' }];
  const n = new Date(), two = v => String(v).padStart(2, '0');
  const at = `${n.getFullYear()}-${two(n.getMonth() + 1)}-${two(n.getDate())} ${two(n.getHours())}:${two(n.getMinutes())}`;
  const out = (d.text.slice(0, a) + `\n## 지시\n${safe}\n` + d.text.slice(b))
    .replace(/^status:\s*draft\s*$/m, `status: new\napproved_by: human (page)\napproved_at: ${at}`);
  if(teamModule.blocked(ROOT) || draftFile(body.id)?.text!==d.text) return [409,{error:'초안을 다시 확인하세요.'}];
  fs.writeFileSync(d.file, out, 'utf8');
  if(teamModule.blocked(ROOT) || fs.readFileSync(d.file,'utf8')!==out) return [409,{error:'승인 결과를 확인하세요.'}];
  return [200, { ok: true, id: body.id, notify: await tellRequest(body.id, d.file) }];
}
function dropDraft(body) {
  const d = draftFile(body.id);
  if (!d) return [404, { error: '초안이 없거나 이미 처리했습니다.' }];
  fs.writeFileSync(d.file, d.text.replace(/^status:\s*draft\s*$/m, 'status: dropped'), 'utf8');
  return [200, { ok: true }];
}
// 수집 시각. 평일 이 시각에 수집 세션을 켠다. COLLECT_AT=off이면 버튼으로만 수집한다.
const COLLECT_AT = (process.env.COLLECT_AT || '09:30,13:30,18:00').split(',').map(x => x.trim()).filter(x => /^\d{2}:\d{2}$/.test(x));
let collectSlot = '';
function collectState(forSafety = false) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(path.join(REQ_DIR, 'collect-state.json'), 'utf8')); } catch (e) {
    if (forSafety && e.code !== 'ENOENT') throw e;
    st = { running: false };
  }
  const age = st.running ? Date.now() - new Date(st.startedAt || 0).getTime() : 0;
  const running = !!st.running && age < 30 * 60000;
  if (forSafety && (typeof st.running !== 'boolean' || (st.running && (!running || age < 0)))) {
    throw Error('수집 상태 모름');
  }
  return { lastAt: st.lastAt || null, lastCount: st.lastCount == null ? null : st.lastCount, running, times: COLLECT_AT, sources: collectSources(st) };
}
// 출처별 상태(AP-36): on(켜짐), off(꺼짐), auth(재연동 필요), error.
// collect.js done이 남긴 sources를 쓰고, 그 칸이 없는 옛 기록은 sourceAt과 failed로 채운다.
// 켜고 끄는 것은 연동 설정 한 곳에서 정한다(AP-37): 연동이 "없음"인 출처는 목록에서 빼고, 사용자가 끈 출처는 off다.
const COLLECT_SOURCES = integ.SOURCE_ORDER;
function collectSources(st) {
  const failed = Array.isArray(st.failed) ? st.failed : [];
  const src = st.sources && typeof st.sources === 'object' ? st.sources : {};
  const num = v => (Number.isInteger(v) && v >= 0 ? v : null);
  const time = v => (typeof v === 'string' && !Number.isNaN(new Date(v).getTime()) ? v : null);
  if (!st.lastAt && !st.sources) return []; // 수집한 적이 없으면 아이콘 대신 AP-28 줄("아직 없음")을 보인다.
  return COLLECT_SOURCES.filter(id => integ.source(ROOT, id) !== 'none').map(id => {
    const r = src[id] && typeof src[id] === 'object' ? src[id] : null;
    const at = r ? time(r.at) : time((st.sourceAt || {})[id]) || time(st.lastAt); // 한 번도 성공하지 못한 출처는 null("아직 없음")
    let status = r ? (['auth', 'error'].includes(r.status) ? r.status : 'on') : (failed.includes(id) ? 'error' : 'on');
    if (integ.source(ROOT, id) === 'off') status = 'off';
    return { id, status, at, runAt: time(r && r.runAt) || time(st.lastAt), read: num(r && r.read), drafts: num(r && r.drafts),
      check: num(r && r.check), groups: num(r && r.groups), error: r && typeof r.error === 'string' ? r.error.slice(0, 120) : (status === 'error' ? '이유가 기록되지 않음' : '') };
  });
}
let collectStarting = false;
async function startCollect() {
  if (collectStarting) return { started: false, reason: '인박스 세션을 시작하는 중입니다.' };
  if (syncPaused()) return { started: false, reason: '다른 기기가 사용 중이라 수집을 멈췄습니다.' };
  if (!NOTIFY) return { started: false, reason: '알림이 꺼져 있습니다.' };
  if (!integ.sourcesOn(ROOT).length) return { started: false, reason: '켜진 인박스 출처가 없습니다. 연동 설정에서 출처를 켜세요.' };
  collectStarting = true; // AP-135: 시작하는 동안 자동 재시작과 두 번째 시작을 막는다
  const failed = { started: false, reason: '인박스 세션을 시작하지 못했습니다.' };
  let r;
  try { r = await runChild.start(process.execPath, [path.join(__dirname, 'collect.js'), 'start'], { timeout: 90000, env: process.env }).result; }
  catch { return failed; }
  finally { collectStarting = false; }
  if (r.timedOut) return { started: false, reason: '인박스 세션이 90초 안에 시작되지 않았습니다. 이미 열렸을 수 있으니 Orca 탭을 확인하세요.' };
  return r.ok ? { started: true } : failed;
}
if (!LOCAL && COLLECT_AT.length) setInterval(() => {
  const n = new Date();
  if (n.getDay() === 0 || n.getDay() === 6 || shutdown.running) return;
  const now = hm(n), slot = `${today()} ${now}`;
  if (!COLLECT_AT.includes(now) || collectSlot === slot) return;
  collectSlot = slot;
  startCollect().catch(() => { /* 다음 시각에 다시 시도한다 */ });
}, 30000);

// ---- CoS 대화 줄이기: 하루 한 번 정한 시각에 CoS 터미널에 /compact 를 보낸다 ----
// CoS는 자동 점검 알림이 쌓여 컨텍스트가 계속 커지고, 호출마다 그 전체를 다시 읽는다. 열린 항목은 파일에 있으므로 대화를 줄여도 잃는 것이 없다.
// COMPACT_AT=off이면 보내지 않는다. 입력 중인 글이 있으면 그날은 건너뛴다.
const COMPACT_AT = /^\d{2}:\d{2}$/.test(process.env.COMPACT_AT || '12:30') ? (process.env.COMPACT_AT || '12:30') : '';
let compactDay = '';
if (COMPACT_AT && NOTIFY && AGENTS.orchestrator === 'claude') setInterval(async () => {
  const n = new Date();
  if (hm(n) !== COMPACT_AT || compactDay === today() || shutdown.running) return;
  compactDay = today();
  const orch = orchestratorTerminal();
  if (!orch || lifecycle.orchestrator !== 'live') return;
  try {
    const scr = await orca(['terminal', 'read', '--terminal', orch, '--screen', '--limit', '3']);
    if (/^draft:/m.test(scr.out)) return;
    await orca(['terminal', 'send', '--terminal', orch, '--text', '/compact', '--enter', '--json']);
  } catch { /* 다음 날 다시 시도한다 */ }
}, 30000);

// ---- 사용자 할 일을 처음 본 시각 (AP-10, D112): 장부 줄에 날짜가 없어 서버가 처음 본 시각을 할 일이 생긴 시각으로 쓴다 ----
// 키는 "프로젝트|작업|할 일 글자"다. 글자가 바뀌면 새 할 일로 센다.
// 파일 형식: { seen: { 키: 처음 본 시각 }, gone: { 키: 장부에서 사라진 시각 } }.
// 장부를 쓰는 도중에 읽어 할 일이 잠깐 안 보여도 날짜가 처음부터 다시 시작하지 않게, 사라진 할 일은 하루 동안 남겼다가 지운다.
const TODO_SEEN = path.join(ROOT, 'reports', '.todo-seen.json');
const TODO_GONE_MS = 86400000;
function markTodoSeen(s) {
  let raw = '', old = { seen: {}, gone: {} };
  try {
    raw = fs.readFileSync(TODO_SEEN, 'utf8');
    const j = JSON.parse(raw);
    old = { seen: (j && j.seen) || {}, gone: (j && j.gone) || {} };
  } catch (e) {
    // 파일이 없으면 빈 기록에서 시작한다. 그 밖의 오류(파손, 잠김)에서는 쌓인 기록을 덮어쓰지 않는다.
    if (e.code !== 'ENOENT') { console.error('할 일 시각 읽기 실패:', e.message); return; }
  }
  const at = s.generatedAt || new Date().toISOString();
  const nowMs = new Date(at).getTime();
  const next = { seen: {}, gone: {} };
  s.projects.forEach(p => p.tasks.forEach(t => t.todos.forEach(x => {
    const k = `${p.name}|${t.id}|${x.text}`;
    x.seenAt = next.seen[k] = old.seen[k] || at;
  })));
  for (const [k, v] of Object.entries(old.seen)) {
    if (next.seen[k]) continue;
    const gone = old.gone[k] || at;
    if (nowMs - new Date(gone).getTime() < TODO_GONE_MS) { next.seen[k] = v; next.gone[k] = gone; }
  }
  const out = JSON.stringify(next, null, 1);
  if (out === raw) return;
  const tmp = `${TODO_SEEN}.${process.pid}.tmp`; // 같은 폴더를 쓰는 시험 서버와 임시 파일이 겹치지 않게 한다.
  try {
    fs.mkdirSync(path.dirname(TODO_SEEN), { recursive: true });
    fs.writeFileSync(tmp, out, 'utf8');
    fs.renameSync(tmp, TODO_SEEN);
  } catch (e) { console.error('할 일 시각 기록 실패:', e.message); }
}

function stateWithProgress(snapshot, display=false, strict=false, generation) {
  const failures = [];
  const failed = (project, source, err) => {
    const denied = err.code === 'EACCES' || err.code === 'EPERM';
    failures.push({ project, source, ...(denied ? { denied: true } : {}) });
  };
  const s = state(snapshot, display ? failed : undefined, strict, generation);
  const runs = fs.existsSync(path.join(ROOT,'runs'));
  const byTask = new Map();
  for (const d of s.decisions) {
    if (!byTask.has(d.task)) byTask.set(d.task,[]);
    byTask.get(d.task).push(d);
  }
  // Never record disappearances from a partial ledger snapshot.
  if (!display && !failures.length) markTodoSeen(s);
  const dev = access().features;
  s.projects.forEach(p => p.tasks.forEach(t => {
    t.progress = taskProgress(t, byTask.get(t.id)||[], p.name, runs, dev.prRequest);
    if (t.todos.length) {
      const done = doneTexts(t.id);
      t.todos.forEach(x => { x.done = done.has(x.text); });
      t.todoFile = readRun(t.id, 'user-todo.md', 8000);
      t.todoAsk = todoAsks(t.id).slice(-4);
    }
    if (dev.prRequest && t.prs.length) { const r = reviewState(t, s.decisions); t.review = { skipAsked: r.pending, mergeOpen: r.mergeOpen }; t.prReq = prRequests(t.id).slice(-4); t.prReview = readRun(t.id, 'pr-review.md', 12000); t.teamShare = readRun(t.id, 'team-share.md', 8000); }
    t.prStates = !dev.prWatch ? [] : t.prs.map(u => ({ url: u, label: prLabel(u), ...(prCache.get(u) || { state: '', review: '' }) }));
  }));
  if (display) reconcileRows(s);
  const history = doneWindow(s, byTask, dev.prRequest);
  for (const p of s.projects) p.tasks = p.tasks.filter(t => !t.transfer);
  if (display) {
    // Project only the visible active ledger rows. Never expose archive metadata or raw review details.
    const view = { generatedAt: s.generatedAt, projects: s.projects.map(({name, tasks, conflicts}) => ({name, tasks, conflicts})) };
    const registry = new Map();
    try {
      const file = path.join(ROOT, 'projects.md');
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.nlink === 1) {
        for (const line of (snapshot?.registry ?? fs.readFileSync(file, 'utf8')).split(/\r?\n/)) {
          const cells = line.split('|').map(c => c.trim());
          const name = cells[1];
          if (cells.length > 7 && NAME_RE.test(name)) registry.set(name, (registry.get(name) || 0) + 1);
        }
      } else failed(null, 'registry', {});
    } catch (err) {
      registry.clear();
      failed(null, 'registry', err);
    }
    for (const failure of failures) {
      if (registry.get(failure.project) !== 1) failure.project = null;
    }
    const cache = orcaWorkerCache.complete === true ? orcaWorkerCache : { at: 0, data: null };
    require('./dependencies').snapshot(view, registry, failures, cache, workerCtxs);
    const { at, failures: outcomes, nodes } = view.dependencies;
    s.dependencies = { at, failures: outcomes, nodes };
    s.reviewDetails = view.reviewDetails;
    s.cardFacts = cardFacts(s,history,registry,runs);
    // 그래프의 전체 완료 수는 유지하고, 홈에서는 등록된 프로젝트의 카드 누락만 검사한다.
    s.homeCompleted = outcomes.length ? null : completedCount(s.projects.filter(p => registry.get(p.name) === 1));
    if (outcomes.some(f => f.source !== 'registry')) s.completed = null;
  }
  return s;
}

// ---- 끝난 작업의 끝난 날 (AP-31): 작업 현황 그림에는 최근 DONE_DAYS일 안에 끝난 작업만 그린다 ----
const DONE_DAYS = 7;
const taskOrder = new Intl.Collator('en',{numeric:true});
// Read projections only. Never choose a winner by file order for conflicting states.
function reconcileRows(s) {
  s.unknownStates = 0;
  for (const p of s.projects) {
    const groups = new Map(), conflicts = new Set();
    Object.defineProperty(p, 'conflicts', { value: conflicts });
    for (const t of p.tasks) {
      if (!groups.has(t.id)) groups.set(t.id, []);
      groups.get(t.id).push(t);
    }
    function one(rows) {
      const t = rows[0];
      if (rows.length > 1) {
        conflicts.add(t.id);
        delete t.recordedAI;
      }
      if (rows.some(x => x.status !== t.status || x.transfer !== t.transfer)) {
        t.status = '';
        delete t.transfer;
      }
      if (!t.status) s.unknownStates++;
      if (rows.some(x => x.statedDay !== t.statedDay)) {
        delete t.statedDay;
        t.dateConflict = true;
      }
      return t;
    }
    p.tasks = [...groups.values()].map(one);
    for (const t of p.archived) one([t, ...p.archiveGroups.get(t.id).filter(x => x !== t)]);
  }
}
function completedCount(projects) {
  return projects.reduce((sum, p) => sum + allTasks(p).filter(t => t.status === '끝남' && !t.transfer).length, 0);
}
function taskHistory(s,byTask) {
  const log = taskState.history(REPORTS);
  for (const p of s.projects) for (const t of allTasks(p)) {
    if (t.dateConflict && t.status === '끝남') {
      t.dateIssue = '중복 항목의 완료일 불일치';
      log.excluded.push({ project: p.name, id: t.id, title: t.title, reason: t.dateIssue });
    } else log.reconcile(p.name, t);
    Object.assign(t, taskState.owners(t, p.name, byTask ? byTask.get(t.id)||[] : s.decisions));
    const active = workerCtxs(t.worker).filter(w => !w.ended);
    const workers = orcaWorkerCache.data;
    if (t.status !== '끝남' && ((active.length && (!workers || Date.now() - orcaWorkerCache.at > 40000 ||
        active.some(w => !workers.has(w.ctx)))) || (p.hasPm && (!lifecycle.pms[p.name] || lifecycle.orchestrator === 'unknown')))) {
      t.connectionUnknown = true;
      t.owners.push('연결 불명 · 새로고침 후 다시 확인');
    }
  }
  s.completed = completedCount(s.projects);
  return log;
}
function doneWindow(s,byTask,includePr=false) {
  const log = taskHistory(s,byTask);
  s.historyFailures = log.failures;
  const t0 = Date.parse(taskState.day());
  const ago = day => (t0 - Date.parse(day)) / 86400000;
  const recent = t => t.doneDay && ago(t.doneDay) < DONE_DAYS;
  s.doneDays = DONE_DAYS;
  s.doneLog = []; // 그림에 없는 끝난 작업. 하루 리포트 탭의 "끝난 작업 기록"에 나온다.
  s.projects.forEach(p => {
    const body = p.tasks.filter(t => t.status === '끝남' && !t.transfer);
    body.forEach(t => { t.doneOld = !!(t.doneDay && !recent(t)); }); // 그림은 doneOld인 작업을 빼고 그린다.
    // 보관 파일로 옮긴 작업(AP-25가 읽은 p.archived)도 최근에 끝났으면 그림에 그린다. 보관 기준이 DONE_DAYS보다 짧아도 7일을 채운다.
    const arch = (p.archived || []).filter(t => t.status === '끝남' && !t.transfer);
    p.doneArchived = arch.filter(recent).map(t => ({ ...t, archived: true, progress: taskProgress(t, s.decisions, p.name, true, includePr), prStates: [] }));
    body.filter(t => t.doneDay && !recent(t)).concat(arch.filter(t => !recent(t)))
      .forEach(t => s.doneLog.push({ project: p.name, id: t.id, title: t.title, day: t.doneDay, from: t.doneFrom, archived: arch.includes(t) }));
  });
  s.doneLog.sort((a, b) => (b.day || '').localeCompare(a.day || '') || taskOrder.compare(a.id,b.id));
  return log;
}

// 공개 절의 지정 항목을 우선한다. 대체 문구는 도입부와 결과·한계 절의 첫 줄만 읽는다.
function cardResult(text) {
  const labels = {}, prose = {};
  const normalize = line => line.trim().replace(/^[-*] +/, '').replaceAll('**','');
  const parseField = line => /^(요약|변경점|사용법|한계|사용 가능 시각) *[:：] *(.*)$/.exec(normalize(line));
  let section = '요약', fence = '', comment = false, title = true, explicit = false;
  let metadata = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (metadata) {
      if (line === '---' || line === '...') metadata = false;
      continue;
    }
    if (title && line === '---') { metadata = true; title = false; continue; }
    if (fence) {
      if (line.startsWith(fence) && /^(\x60+|~+)$/.test(line)) fence = '';
      continue;
    }
    // Detect nested list fences before indentation and comment handling.
    const code = /^(?:(?:[-+*>]|\d{1,9}[.)])\s+)*(\x60{3,}|~{3,})/.exec(line);
    if (!comment && code) {
      fence = code[1];
      // Resume explicit fields only. Never promote prose after an internal example.
      if (section !== 'public') section = '';
      continue;
    }
    if (!comment && /^<(?:pre|script|style|details|textarea)\b/i.test(line)) break;
    if (comment || line.includes('<!--')) {
      // Keep public field presence, never use the value of a comment-bearing line.
      let visible = '', pos = 0;
      while (pos < line.length) {
        const end = line.indexOf(comment ? '-->' : '<!--',pos);
        if (!comment) visible += line.slice(pos,end < 0 ? line.length : end);
        if (end < 0) break;
        pos = end + (comment ? 3 : 4);
        comment = !comment;
      }
      visible = visible.trim();
      if (section === 'public') {
        const field = parseField(visible);
        if (field) labels[field[1]] ??= '';
        else if (visible) section = '';
      } else section = '';
      continue;
    }
    if (!line) continue;
    if (/^(?: {4}|\t)/.test(raw)) { section = ''; continue; }
    if (/^# /.test(line) && title) { title = false; continue; }
    title = false;
    if (/^(#|---|===|>|<)/.test(line)) {
      section = '';
      if (line === '## 사용자에게 전달할 결과' && !explicit) {
        section = 'public';
        explicit = true;
      } else if (/^## (결과|요약|작업 결과)$/.test(line)) section = '요약';
      else if (/^## (한계|제한 사항|남은 한계)$/.test(line)) section = '한계';
      continue;
    }
    const field = parseField(line);
    if (section === 'public') {
      if (field) labels[field[1]] ??= field[2];
    } else if (section) {
      if (field && ['요약','변경점','한계'].includes(field[1])) {
        prose[field[1]==='한계'?'한계':'요약'] ??= field[2];
      } else {
        // 이름, 식별자, 상태 덤프처럼 문맥 없는 단독 값은 대체 문구로 쓰지 않는다.
        const value = normalize(line);
        const sentence = /[ .!?]/.test(value) && !/^[A-Za-z_]+: +[A-Za-z0-9_-]+$/.test(value);
        prose[section] ??= !field && sentence ? value : '';
      }
    }
  }
  // AP-62: 값 전체를 버리는 대신 비밀값·개인정보·내부 기록의 "모양"만 막는다.
  // 평범한 문장, 업무 단어(경로, 인증, 메시지, 로그 등), PR 번호, 백틱, 링크, 작업 경로는 통과한다.
  // 막은 항목은 값 대신 아래의 고정 문구 하나만 카드에 보낸다. 문구에는 값의 일부가 들어가지 않는다.
  const HIDE = {
    secret:'비밀값으로 보이는 값이 있어 숨겼습니다.',
    personal:'개인정보로 보이는 값이 있어 숨겼습니다.',
    internal:'내부 기록으로 보이는 값이 있어 숨겼습니다.',
    long:'값이 너무 길어 숨겼습니다.'
  };
  const LIMIT = 220;
  // AP-85: 검사할 값의 최대 길이(UTF-16 글자 수). 이보다 긴 값은 검사 전에 숨긴다.
  // 정규식 몇 개는 긴 줄에서 비용이 제곱으로 늘 수 있고, 카드에는 어차피 LIMIT 글자만 보인다.
  const SCREEN_MAX = 2000;
  const URL_RE = /\bhttps?:\/\/[^\s`'"<>]+/gi;
  // 이름 뒤에 id·name 같은 꼬리가 붙은 복합 항목 이름(DB_PASS2, clientAccount42, customerid)을 찾는다.
  const COMPOUND = /(?:pass|pwd|pswd|pword|user|account|customer|log|debug|trace|stdout|stderr|pin|otp|key|secret|token)(id|name|no|num|code)?$/i;
  const EN_LABEL = /^(?:pass(?:word)?|passwd|pwd|pswd|pword|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|key|user(?:name)?|login[_-]?id|account|customer|mobile|phone|tel|e?-?mail|address|addr|name|ssn|passport|birth(?:day)?|pin|otp|session|cookie|auth(?:orization)?|credentials?|bearer|debug|trace|stdout|stderr|log|info|warn(?:ing)?|error|id|ip|host|pw|passcode|passphrase)$/i;
  const KO_LABEL = /고객|계정|로그|토큰|비밀|비번|암호|패스워드|번호|코드|담당|연락처|전화|휴대폰|이메일|메일|주소|이름|성명|실명|생년|주민|계좌|세션|쿠키|키$|수신자|작성자/;
  // 항목 이름으로 숨긴 이유를 고른다. 이름이 비밀값이나 개인정보를 가리키지 않으면 내부 기록으로 본다.
  const SECRET_LABEL = /^pw$|pass|pwd|pswd|pword|secret|token|key|session|cookie|auth|credential|bearer|토큰|비밀|비번|암호|패스워드|세션|쿠키|키$/i;
  const PERSONAL_LABEL = /user|account|customer|mobile|phone|tel|mail|address|addr|name|ssn|passport|birth|^ip$|고객|계정|담당|연락처|전화|휴대폰|이메일|메일|주소|이름|성명|실명|생년|주민|계좌|수신자|작성자/i;
  const labelKind = label => SECRET_LABEL.test(label) ? 'secret' : PERSONAL_LABEL.test(label) ? 'personal' : 'internal';
  const machine = word => /[0-9_.]/.test(word) || /[a-z][A-Z]/.test(word) || /^[A-Z]{4,}$/.test(word);
  const parts = word => word.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2')
    .split(/[^A-Za-z0-9]+/).flatMap(w => w.split(/[0-9]+/)).filter(Boolean);
  function sensitiveCompound(word) {
    const m = machine(word);
    return parts(word).some(part => { const hit = COMPOUND.exec(part); return hit && (m ? true : hit.index===0 && !!hit[1]); });
  }
  function randomRun(text) {
    if (/(?<![A-Za-z0-9])[a-f0-9]{32,}(?![A-Za-z0-9])/i.test(text)) return true;
    const kind = c => /[A-Z]/.test(c) ? 'U' : /[a-z]/.test(c) ? 'l' : /[0-9]/.test(c) ? 'd' : 'o';
    // base64 값은 '/'를 품을 수 있다. '/'는 문자열에 넣되 종류 변화로는 세지 않는다.
    return (text.match(/[A-Za-z0-9_+=\/-]{20,}/g) || []).map(run => run.replace(/\//g,'')).some(run => {
      if (run.length < 20 || !/[0-9]/.test(run) || !/[A-Za-z]/.test(run)) return false;
      let turns = 0;
      for (let i = 1; i < run.length; i++) if (kind(run[i]) !== kind(run[i-1])) turns++;
      return turns / run.length >= 0.3;
    });
  }
  function secret(value) {
    if (/(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|sk_(?:live|test)_|rk_(?:live|test)_|AKIA|ASIA|AIza|npm_[A-Za-z0-9]{8})/.test(value)) return true;
    if (/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}|-----BEGIN [A-Z ]*(?:KEY|CERTIFICATE)/.test(value)) return true;
    if (/\bbearer\s+[A-Za-z0-9._~+\/=-]{3,}|\b(?:basic|digest|negotiate|ntlm)\s+(?=[A-Za-z0-9+\/=]*\d)[A-Za-z0-9+\/=]{8,}/i.test(value)) return true;
    // 링크의 사용자 정보와 질의 문자열에는 토큰이 실릴 수 있다.
    if ((value.match(URL_RE) || []).some(u => /^https?:\/\/[^\/]*@|[?&]|#.*=/.test(u))) return true;
    if (/hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\//i.test(value)) return true;
    // '비밀번호는 Abc12345!'처럼 비밀값 이름 바로 뒤에 숫자나 기호가 섞인 값이 오는 모양.
    // AP-85: 이름 뒤 틈은 '(?:\s*(?:...))?\s*'로 써서 공백 묶음을 한 가지로만 나눈다. 찾는 위치와 값은 같다.
    for (const m of value.matchAll(/(?:비밀번호|비번|암호|패스워드|토큰|password|passwd|passcode|passphrase|(?<![A-Za-z])pw|token|secret|api ?key)(?:\s*(?:는|은|이|가|:|=|is|was))?\s*["'`]?([A-Za-z0-9!@#$%^&*_+=\/.~-]{6,})/gi))
      if (/[0-9!@#$%^&*_+=\/~]/.test(m[1])) return true;
    // '비밀번호는 correcthorse 입니다.'처럼 비밀값 이름 + 조사 뒤에 영문 한 단어가 오고 문장이 바로 끝나는 모양.
    if (/(?:비밀번호|비번|암호|패스워드)(?:는|은|가|이)\s*["'`]?[A-Za-z][A-Za-z0-9]{5,}["'`]?\s*(?:입니다|이다|이에요|예요|임|[.)]|$)/.test(value)) return true;
    // '접속 정보: ...', '로그인 정보 = ...'처럼 접속 수단을 가리키는 이름 뒤의 값.
    if (/(?:접속|로그인|계정|인증|login|access|sign[ -]?in)\s*(?:정보|info(?:rmation)?|details?)\s*[:=：]/i.test(value)) return true;
    // 'admin / P@ssw0rd', 'root / Qwer1234!'처럼 접속 이야기 안의 '아이디 / 값' 쌍. 값은 글자와 숫자 또는 기호를 섞는다.
    if (/접속|로그인|계정|인증|login|log in|sign[ -]?in|account|credential|ssh|\bdb\b|database|admin|root/i.test(value))
      for (const m of value.matchAll(/(?<![\w\/])[A-Za-z][\w.@-]{1,31}\s*\/\s*([^\s\/]{6,})/g))
        if (/[A-Za-z]/.test(m[1]) && (/[0-9]/.test(m[1]) && /[!@#$%^&*+=~?]/.test(m[1]) || /\s\/\s/.test(m[0]) && /[0-9!@#$%^&*+=~?]/.test(m[1]))) return true;
    return randomRun(value);
  }
  function personal(value) {
    // AP-85: 앞의 lookbehind는 같은 글자 묶음의 중간에서 다시 시작하지 않게 한다. 결과는 같고, 긴 줄에서 비용이 제곱으로 늘지 않는다.
    if (/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/.test(value)) return true;
    // AP-64: 'name @ example.com', 'name@ example . com'처럼 '@'와 점 앞뒤를 띄운 메일 주소.
    // 'react @ 18.2.0' 같은 버전 문구는 통과하도록 마지막 부분은 영문자 2자 이상일 때만 막는다.
    if (/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+ *@ *[A-Za-z0-9-]+(?: *\. *[A-Za-z0-9-]+)*? *\. *[A-Za-z]{2,}(?![A-Za-z0-9])/.test(value)) return true;
    // AP-85: 숫자 사이 틈은 '(?: *[.-])? *'로 쓴다. ' *[.-]? *'는 공백 묶음을 나누는 방법이 여러 개라 틈이 셋이면 비용이 공백 수의 네제곱으로 는다. 맞는 문자열은 같다.
    if (/(?<![\d.])(?:\+?82(?: *[.-])? *)?0\d{1,2}(?: *[.)-])? *\d{3,4}(?: *[.-])? *\d{4}(?![\d])|\+\d{1,3}(?: *[.-])? *\d{1,4}(?: *[.-])? *\d{3,4}(?: *[.-])? *\d{4}(?!\d)/.test(value)) return true;
    if (/(?<!\d)\d{6}[ -]?[1-4]\d{6}(?!\d)|(?<!\d)\d{4}([ -]?)\d{4}\1\d{4}\1\d{4}(?!\d)/.test(value)) return true;
    if ((value.match(/(?<![\d-])\d{2,6}(?: *- *\d{2,7}){2,3}(?![\d-])/g) || []).some(n => n.replace(/[ -]/g,'').length >= 10)) return true;
    if (/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])|\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/i.test(value)) return true;
    // AP-64: '10 .0 .0 .1', '192 . 168 . 0 . 1'처럼 점 앞을 띄운 IP. 점 앞이 붙어 있으면 점 뒤 공백은 허용하지 않는다
    // ('1. 2. 3. 4' 같은 번호 목록은 통과).
    if (/(?<![\d.])\d{1,3}(?:(?: +\. *|\.)\d{1,3}){3}(?![\d.])/.test(value)) return true;
    // AP-64: 정수(167772161)나 16진수(0x0A000001)로 쓴 IP. 정수는 1.0.0.0~255.255.255.255 범위(8~10자리)만 본다.
    // YYYYMMDD 날짜와 단위가 붙은 수(123456789건, 1234567890 바이트)는 개수로 보고 통과한다.
    // 한글 단위 뒤에는 조사만 올 수 있다. '3232235521 분석'의 '분'은 단위로 보지 않는다.
    if (/(?<![A-Za-z0-9_])0x[0-9a-f]{7,8}(?![A-Za-z0-9_])/i.test(value)) return true;
    for (const m of value.matchAll(/(?<![\w#-]|\w[.,])(\d{8,10})(?![\w-]|[.,]\d)( ?(?:(?:원|건|개|명|회|번째|줄|행|글자|자|초|분|시간|일|바이트)(?![가-힣])|(?:원|건|개|명|회|번째|줄|행|글자|자|초|분|시간|일|바이트)[을를이가은는의에도만씩과와로으]|(?:bytes?|[KMG]?B|ms|rows?|items?|times?|lines?)(?![A-Za-z])))?/g)) {
      const n = Number(m[1]);
      if (n < 16777216 || n > 4294967295 || m[2]) continue;
      if (/^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(m[1])) continue;
      return true;
    }
    if (/[A-Za-z]:\\Users\\[^\\\s]+|(?:^|[\s`'"(])(?:\/Users|\/home)\/[^\/\s]+/i.test(value)) return true;
    if (/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(value) ||
      /^[가-힣]{2,4}$/.test(value) && !/^(없음|완료|가능|불가|미적용|확인|미확인|미지원|보류|진행중)$/.test(value)) return true;
    return [...value.matchAll(/([가-힣]{2,4}) ?님/g)].some(m => !/(고객|사용자|회원|관리자|선생|부모|여러분|학생|운영자|담당자)$/.test(m[1]));
  }
  function internal(value, plain, words = true) {
    if (/<\/?[A-Za-z!][^>]*>?/.test(value)) return true;
    if (/(?:^|[^a-z0-9])(?:ctx|term|msg)[_-]|task[_-](?!id\b)|worker_done|dispatch[_-]?id/i.test(value)) return true;
    // 로그 줄 모양: 시각 뒤에 로그 수준이 오거나, 초까지 있는 시각으로 시작하거나, 명령·스택 줄로 시작한다.
    if (/^(?:\d{4}[-.]\d\d[-.]\d\d[T ])?\d\d:\d\d:\d\d|^[\d:.TZ -]+\[?(?:INFO|WARN|ERROR|DEBUG|TRACE)\b|^\d+ +(?:INFO|ERROR)|^at |^node |^git |^npm |^curl /i.test(value)) return true;
    // "이름: 값" 모양. 작업 번호(MC-36:)와 API/UI: 머리말은 문장 앞에서만 허용한다.
    const body = plain.replace(/^(?:[A-Z]{1,6}-\d{1,4}|API\/UI) *[:：] +/, '');
    // AP-85: 이름은 글자 묶음의 처음에서만 시작한다. 묶음 중간에서 시작한 시도는 모두 같은 곳에서 실패하므로 결과는 같다.
    for (const m of body.matchAll(/(?<![가-힣A-Za-z0-9_.-])([가-힣A-Za-z0-9_.-]+) *(?:[:=：]|\s-(?:\s|$))/g)) {
      const label = m[1].replace(/^[-.]+|[-.]+$/g,'');
      if (!/[가-힣A-Za-z]/.test(label)) continue;
      if (KO_LABEL.test(label) || EN_LABEL.test(label) || sensitiveCompound(label) || machine(label) && !/^[A-Z]{1,6}-\d{1,4}$/.test(label)) return labelKind(label);
    }
    // 구분자가 없어도 기계식 복합 항목 이름(BUILD_LOG4, db.user7)은 막는다. 백틱 안 식별자는 이름이므로 제외한다.
    if (!words) return false;
    const word = body.replace(/`[^`]*`/g,' ').split(/[^A-Za-z0-9_.-]+/).map(w => w.replace(/^[-.]+|[-.]+$/g,'')).find(w => w && sensitiveCompound(w));
    return word ? labelKind(word) : false;
  }
  function screen(raw) {
    if (raw == null) return {value:null};
    const value = String(raw).replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim();
    if (!value) return {value:null};
    // AP-85: 너무 긴 값은 어떤 검사도 하지 않고 고정 문구로 숨긴다. 값의 일부도 카드로 보내지 않는다.
    if (value.length > SCREEN_MAX) return {value:null, reason:HIDE.long};
    // 카드에 보일 모양을 먼저 만들고 그 모양을 검사한다. 백틱이나 겹친 공백으로 값을 끊어 검사를 피하지 못하게 한다.
    const shownText = value.replace(/`+/g,'').replace(/ {2,}/g,' ');
    // 전각 문자(ｐａｓｓｗｏｒｄ：), 퍼센트 인코딩(%40), 마침표 대용 문자(。)로도 피하지 못하게 여러 모양을 함께 검사한다.
    const decode = v => { try { return decodeURIComponent(v); } catch { return v.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); } };
    // AP-64: '%2540'처럼 여러 번 인코딩한 값도 풀도록 바뀌지 않을 때까지 최대 5번 풀고, 중간 단계도 모두 검사한다.
    const decodeAll = v => { const out = [v]; for (let i = 0; i < 5; i++) { const next = decode(out[out.length-1]); if (next === out[out.length-1]) break; out.push(next); } return out; };
    const derived = [shownText, shownText.normalize('NFKC')].flatMap(decodeAll).map(v => v.replace(/[。｡．]/g, '.'));
    const forms = [...new Set([value, value.normalize('NFKC'), ...derived])];
    // AP-85: NFKC는 글자 하나를 여러 글자로 늘린다(㏂ → a.m.). 늘어난 모양도 같은 상한을 넘으면 숨긴다.
    if (forms.some(v => v.length > SCREEN_MAX)) return {value:null, reason:HIDE.long};
    if (forms.some(secret)) return {value:null, reason:HIDE.secret};
    if (forms.some(personal)) return {value:null, reason:HIDE.personal};
    // 백틱 안 식별자 예외는 원래 값에서만 의미가 있으므로, 파생 모양에는 '이름: 값' 검사만 한다.
    const plainOf = v => v.replace(URL_RE,' 링크 ');
    const kind = [value, value.normalize('NFKC')].map(v => internal(v, plainOf(v))).find(Boolean) ||
      derived.map(v => internal(v, plainOf(v), false)).find(Boolean);
    if (kind) return {value:null, reason:HIDE[kind===true ? 'internal' : kind]};
    // 글자가 없는 값(번호만, 기호만)은 문장이 아니므로 조용히 뺀다.
    if (!/[가-힣A-Za-z]/.test(value)) return {value:null};
    // 모든 검사는 자르기 전의 전체 값에 한다. 그래야 잘린 조각이 검사를 피하지 못한다.
    const shown = [...shownText];
    return {value: shown.length > LIMIT ? shown.slice(0, LIMIT-1).join('')+'…' : shown.join('')};
  }
  const stamp = labels['사용 가능 시각'];
  const iso = stamp && stamp.replace(' ','T')+'+09:00';
  const out = {summary:null, usage:null, limits:null,
    available:/^\d{4}-\d\d-\d\d ([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(stamp) &&
      taskState.valid(stamp.slice(0,10)) && Date.parse(iso)<=Date.now() ? stamp : null};
  const hidden = {};
  for (const [key, value] of [['summary', labels['요약'] ?? labels['변경점'] ?? prose['요약']],
    ['usage', labels['사용법']], ['limits', labels['한계'] ?? prose['한계']]]) {
    const r = screen(value);
    out[key] = r.value;
    if (r.reason) hidden[key] = r.reason;
  }
  if (Object.keys(hidden).length) out.hidden = hidden;
  return out;
}

function cardFacts(s, history, registry, runs=true) {
  if (s.dependencies.failures.length || history.failures.length) return [];
  const groups = new Map(), owners = new Map(), facts = [];
  for (const e of history.changes) {
    const key = taskState.key(e.project,e.id);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(e);
  }
  for (const p of s.projects) for (const t of allTasks(p)) owners.set(t.id,(owners.get(t.id)||0)+1);
  for (const p of s.projects) for (const t of allTasks(p)) {
    // 날짜형 작업도 완료 집계에 들어가지만 보고서 경로로는 사용하지 않는다.
    if (registry.get(p.name)!==1 || (!TASK_RE.test(t.id) && !/^[A-Z]\d{8}-\d{6}-[a-z]{3}$/.test(t.id)) || p.conflicts.has(t.id) || t.transfer || !t.status) continue;
    const rows = groups.get(taskState.key(p.name,t.id)) || [], end = rows.at(-1);
    const done = t.status==='끝남';
    const at = e => Date.parse(e.date+'T'+e.t+':00+09:00');
    const item = {project:p.name,task:t.id,elapsed:null};
    if (end?.to===t.status && !t.dateIssue && !rows[0].from && (!done || end.date===t.doneDay) &&
        rows.every((e,i)=>!e.transfer && !e.transferFrom && (!i || (rows[i-1].to===e.from && at(rows[i-1])<=at(e))))) {
      const until = done ? at(end) : Date.parse(s.generatedAt);
      if (until>=at(end)) item.elapsed=until-at(rows[0]);
    }
    if (runs && done && TASK_RE.test(t.id) && owners.get(t.id)===1 && fs.existsSync(path.join(ROOT,'runs',t.id,'report.md'))) {
      try {
        const {text} = guides.snapshot(ROOT,'runs/'+t.id+'/report.md');
        if (text!=null) item.result=cardResult(text);
      } catch { /* 공개 결과 없음 */ }
    }
    if (done) item.version=require('node:crypto').createHash('sha256')
      .update(JSON.stringify([p.name,t.id,t.title,t.doneDay,end?.date,end?.t,item.result,t.checks])).digest('hex');
    facts.push(item);
  }
  return facts;
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function now() {
  const d = new Date();
  return `${today()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Orca CLI를 실행한다. 인자는 호출하는 쪽에서 형식을 검사한 값만 넣는다.
function orca(args, ms = 20000) {
  if (LOCAL) return Promise.resolve({ ok: false, out: "", reason: "로컬 프로필" });
  return new Promise(resolve => {
    const p = spawn(ORCA, args, { windowsHide: true, shell: false });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, out, reason: 'Orca 응답 시간이 지났습니다.' }); }, ms);
    p.on('error', e => { clearTimeout(timer); resolve({ ok: false, out, reason: e.message }); });
    p.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, out }); });
  });
}

async function tell(terminal, subject, text, current = () => true) {
  const stopped = {sent:false,reason:'설정 변경으로 알림을 중단했습니다.'};
  if (!current()) return stopped;
  const message = () => typeof text==='function' ? text() : text;
  if (SELF) {
    const r = await orca(['orchestration', 'send', '--to', terminal, '--from', SELF, '--type', 'question',
      '--subject', subject, '--body', message(), '--json']);
    if (r.ok && /"ok":\s*true/.test(r.out)) return { sent: true, via: 'mail' };
  }
  // 터미널 입력은 사용자가 쓰던 글과 섞일 수 있으므로, 입력 중인 글이 있으면 보내지 않는다.
  if (!current()) return stopped;
  const scr = await orca(['terminal', 'read', '--terminal', terminal, '--screen', '--limit', '3']);
  if (/^draft:/m.test(scr.out)) return { sent: false, reason: '상대 터미널에 입력 중인 글이 있어 보내지 않았습니다.' };
  if (!current()) return stopped;
  const r = await orca(['terminal', 'send', '--terminal', terminal, '--text', message(), '--enter', '--json']);
  if (r.ok && /"ok":\s*true/.test(r.out)) return { sent: true, via: 'terminal' };
  return { sent: false, reason: r.reason || 'Orca가 전송을 거부했습니다. 상대 터미널이 닫혔을 수 있습니다.' };
}

async function notifyPm(terminal, id, kind) {
  if (!NOTIFY) return { sent: false, reason: '알림이 꺼져 있습니다.' };
  if (!terminal) return { sent: false, reason: 'projects.md에 이 프로젝트의 PM 터미널이 없습니다.' };
  // 사용자가 쓴 글은 터미널로 보내지 않는다. 결정 번호와 파일 경로만 보낸다.
  const file = path.join(ROOT, 'decisions', `${id}.md`);
  const r = kind === 'question'
    ? await tell(terminal, `Decision ${id} question`, `Decision ${id} has a question from the human. Read ${file} and follow the question rule in pm.md.`)
    : await tell(terminal, `Decision ${id} answered`, `Decision ${id} answered. Read ${file}`);
  if (!r.sent) r.reason += ' 자동 점검이 PM을 다시 시작하게 합니다.';
  return r;
}

async function answer(id, body) {
  if (!ID_RE.test(id)) return [400, { error: '결정 번호 형식이 틀립니다.' }];
  let file;
  try {file=guides.safe(ROOT,'decisions/'+id+'.md');} catch{return [409,{error:'결정 경로를 확인하세요.'}];}
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return [404, { error: '결정 파일이 없습니다.' }]; }
  const current=()=>{
    try { return !teamModule.blocked(ROOT) && guides.safe(ROOT,'decisions/'+id+'.md')===file &&
      fs.readFileSync(file,'utf8')===text; }
    catch { return false; }
  };
  const d = parseDecision(text);
  if (!d) return [422, { error: '결정 파일 형식을 읽지 못했습니다.' }];
  if (teamModule.blocked(ROOT) || (body.expected!==undefined && body.expected!==stateAPI.digest(d)))
    return [409,{error:'결정 내용이 바뀌었습니다. 다시 확인해 주세요.'}];
  if (d.status !== 'open' && d.status !== 'question') return [409, { error: decisionAnswer.refusal(d) }];
  // AP-69: question 상태에서는 PM이 질문에 답하고 선택지를 고치는 중이다. 답은 PM이 open으로 돌려놓은 뒤에 받는다. 추가 질문은 받는다.
  if (body.kind !== 'question' && d.status === 'question') return [409, { error: decisionAnswer.refusal(d) }];

  const memo = String(body.memo || '').slice(0, 4000).replace(/^\s*#+\s*/gm, '').replace(/^---\s*$/gm, '').trim();
  let choiceLine = '';
  if (body.choice != null) {
    const n = Number(body.choice);
    const opt = (d.sections['선택지'] || '').split(/\r?\n/).map(l => l.match(/^(\d+)\.\s+(.*)$/)).find(m => m && Number(m[1]) === n);
    if (!opt) return [400, { error: '없는 선택지입니다.' }];
    choiceLine = `선택지 ${n}. ${opt[2]}`;
  }
  if (!choiceLine && !memo) return [400, { error: '선택지를 고르거나 답을 적어 주세요.' }];

  if (body.kind === 'question') {
    // 질문은 답이 아니다. `## 대화`에 한 줄을 더하고 상태를 question으로 둔다. 쓰기는 decision-answer.js가 한다(AP-70).
    const q = decisionAnswer.writeQuestion(file, { current, memo: body.memo, now: now() });
    if (!q.ok) return [q.code, { error: q.error }];
    return [200, { ok: true, kind: 'question', notify: await notifyPm(pmTerminals()[d.project], id, 'question') }];
  }
  const r = decisionAnswer.write(file, { current, choice: body.choice, memo: body.memo, via: 'page', now: now() });
  if (!r.ok) return [r.code, { error: r.error }];
  pageAnswers.add({ id, choice: r.choice });

  const notify = await notifyPm(pmTerminals()[d.project], id);
  return [200, { ok: true, notify }];
}

// 페이지 답을 오케스트레이터에게 알린다(AP-68). 60초 동안의 답을 모아 한 번 보내고, 결정 번호와 선택지 번호만 보낸다.
// 채팅 답은 오케스트레이터가 직접 기록하므로 알리지 않는다. CoS가 꺼져 있으면 보내지 않는다.
// 보내지 못하면 { sent: false, reason }을 반환하고, 배처가 결정 번호와 이유를 서버 로그에 남긴다(AP-70). 알림을 끈 서버는 남기지 않는다.
const pageAnswers = decisionAnswer.createBatcher({
  send: async text => {
    if (!NOTIFY) return;
    const orch = orchestratorTerminal();
    if (!orch || lifecycle.orchestrator !== 'live') return { sent: false, reason: `CoS 상태 ${!orch ? 'none' : lifecycle.orchestrator}` };
    return tell(orch, 'Decisions answered on the page', text);
  },
});

// ---- PR 상태: 장부에 적힌 PR을 gh로 읽기만 한다. 머지하거나 댓글을 쓰지 않는다 ----
// 연동 설정(AP-37): 코드 저장소가 "없음"이면 아래 PR·배포 기능이 gh를 한 번도 부르지 않는다. gh 호출은 integrations/github.js에 있다.
// Only a current, per-root generation can publish data or dispatch work.
let active, deploy;
const denied = [409,{error:'현재 업무와 연동 설정에서는 개발 기능을 사용할 수 없습니다.'}];
function access() {
  const next = integ.capabilities(ROOT,LOCAL);
  if (active && next.version === active.version) return active;
  active = next;
  prCache.clear();
  myPr = emptyPr();
  deploy = null;
  if (pendingDev.size) {
    lifecycle.pending = lifecycle.pending.filter(line=>!pendingDev.has(line));
    pendingDev = new Set();
    lastSweepKey = '';
  }
  return active;
}
function guard(feature) {
  const start = access();
  return () => start.features[feature]===true && access()===start;
}
function deployment() {
  const current = guard('deploy');
  if (!current()) return null;
  return deploy ||= require('./deploy')({ GH:active.host.GH, ROOT, enabled:current, version:active.version });
}
const PR_TTL = 20 * 60000;   // 열려 있는 PR을 다시 조회하는 간격
const prCache = new Map();   // 주소 → { state, review, at }. MERGED와 CLOSED는 다시 조회하지 않는다.
const watching = new Set();
const prFinal = c => !!c && (c.state === 'MERGED' || c.state === 'CLOSED');
const prLabel = url => { const m = url.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/); return m ? `${m[1]}#${m[2]}` : url; };
const WATCHED = ['외부 대기', '진행 중'];

async function checkPrs() {
  const current = guard('prWatch');
  const host = current() && active.host;
  const cycle = active;
  if (!host || watching.has(cycle)) return;
  watching.add(cycle);
  try {
    const urls = new Set();
    state().projects.forEach(p => p.tasks.filter(t => WATCHED.includes(t.status)).forEach(t => t.prs.forEach(u => urls.add(u))));
    let calls = 0;
    for (const url of urls) {
      const c = prCache.get(url);
      if (prFinal(c) || (c && Date.now() - c.at < PR_TTL)) continue;
      if (++calls > 40 || !current()) break; // 한 번에 조회하는 수를 제한한다. 실행 중에 연동을 끄면 바로 멈춘다(AP-37).
      const r = await host.prState(url);
      if (!current()) return;
      prCache.set(url, { state: 'UNKNOWN', review: '', title: '', base: '', head: '', ...(r || {}), at: Date.now() });
    }
  } finally { watching.delete(cycle); }
}

// ---- 내가 만든 열린 PR (AP-14): gh 계정이 작성자인 열린 PR을 gh로 읽기만 한다 ----
// gh는 GraphQL 검색 한 번(100건마다 한 번)으로 부른다. 결과는 캐시하고, 요청 처리 중에는 gh를 기다리지 않는다.
// 캐시가 MYPR_TTL보다 오래됐으면 백그라운드로 다시 읽는다. 그래서 gh 호출은 자동 점검 주기보다 잦지 않다.
const MYPR_TTL = Number(process.env.MYPR_TTL_MS || SWEEP_MS || 300000);
const MYPR_MAX = 300; // 한 번에 읽는 최대 건수. 넘으면 잘렸다고 표시한다.
const emptyPr = () => ({ at: 0, fetchedAt: null, login: '', items: [], total: 0, truncated: false, error: '', busy: false, calls: 0 });
let myPr = emptyPr();
async function refreshMyPrs() {
  const current = guard('myPrs');
  const host = current() && active.host;
  const cycle = myPr;
  if (myPr.busy || !host) return;
  myPr.busy = true;
  myPr.at = Date.now(); // 실패해도 TTL 동안은 다시 부르지 않는다.
  try {
    const r = await host.myOpenPrs(MYPR_MAX,current);
    if (!current()) return;
    myPr.calls += r.calls || 0;
    if (r.error) { myPr.error = r.error; return; }
    Object.assign(myPr, { items: r.items, total: r.total, login: r.login, truncated: r.truncated, error: '', fetchedAt: new Date().toISOString() });
  } finally { cycle.busy = false; }
}

// projects.md "다루는 범위" 칸의 백틱 토큰에서 저장소 이름을 뽑는다. `D:\workspace\www\x`는 x, 경로가 아닌 토큰은 그대로 쓴다.
// ai-team 폴더와 `harness/`처럼 GitHub 저장소가 아닌 경로는 뺀다. 문장("고객사 저장소")은 읽지 않는다.
function scopeRepos(registry) {
  const map = {}; // 저장소 이름(소문자) → 프로젝트
  for (const [project,row] of registeredProjects(registry)) {
    for (const m of row.rawScope.matchAll(/`([^`]+)`/g)) {
      const tok = m[1].trim();
      if (/ai-team/i.test(tok) || /[\\/]$/.test(tok)) continue;
      const name = tok.split(/[\\/]/).pop().toLowerCase();
      if (/^[a-z0-9_.-]+$/.test(name) && !map[name]) map[name] = project;
    }
  }
  return map;
}

// 장부 전체(끝난 작업 포함)에 적힌 PR. GitHub 주소와 `저장소#번호` 표기를 모두 읽는다. 키는 "저장소 이름(소문자)#번호"다.
function ledgerPrIndex(projects) {
  const idx = {}, conflicts = new Set(), owners = new Map();
  for (const p of projects) {
    const sources = new Map();
    const captured = Object.hasOwn(p, 'ledgerText');
    if (captured) parseLedger(p.ledgerText, sources, owners);
    for (const file of ledgerFiles(p.name).slice(captured ? 1 : 0)) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      parseLedger(text, sources, owners);
    }
    const tasks = new Map(allTasks(p).map(t => [t.id, t]));
    for (const source of sources.values()) for (const key of source.disputedKeys || []) conflicts.add(key);
    for (const [id, source] of sources) for (const {repo, number} of source.refs) {
      const key = repo + '#' + number;
      if (idx[key] && (idx[key].project !== p.name || idx[key].task !== id)) conflicts.add(key);
      idx[key] = { project: p.name, task: id, status: tasks.get(id)?.status || '' };
    }
  }
  for (const key of Object.keys(idx))
    if (conflicts.has(key) || owners.get(key.split('#')[0]) === null) delete idx[key];
  return idx;
}

// 페이지에 보낼 묶음. PM 단위로 묶는다: 그 PR을 장부에 적은 프로젝트의 PM이 먼저고, 장부에 없으면 "다루는 범위"에 그 저장소가 있는 프로젝트의 PM이다
// ("고객사 저장소의 인프라 PR"처럼 범위가 문장으로만 적힌 프로젝트가 있어서다). 둘 다 아니면 "기타"로 모은다.
// 갱신은 이 읽기 경로에서 시작한다(기다리지 않는다). 자동 점검을 끈 시험 서버(SWEEP_MS=0)에서도 읽게 하려는 것이다.
function myPrsView(projects, registry) {
  if (!access().features.myPrs) return { off: true, fetchedAt: null, login: '', total: 0, truncated: false, error: '', loading: false, ttlMin: 0, calls: myPr.calls, items: [] };
  if (myPr.at === 0 || Date.now() - myPr.at >= MYPR_TTL) refreshMyPrs().catch(() => {});
  const scope = scopeRepos(registry);
  const idx = ledgerPrIndex(projects);
  const items = myPr.items.map(x => {
    const led = idx[`${x.repo.toLowerCase()}#${x.number}`] || null;
    const byScope = scope[x.repo.toLowerCase()] || '';
    return { ...x, label: `${x.repo}#${x.number}`, project: (led && led.project) || byScope || '', byLedger: !!led, ledger: led };
  });
  return { fetchedAt: myPr.fetchedAt, login: myPr.login, total: myPr.total, truncated: myPr.truncated, error: myPr.error, loading: myPr.busy && !myPr.fetchedAt, ttlMin: Math.round(MYPR_TTL / 60000), calls: myPr.calls, items };
}

// AP-33: 장부의 PR(`저장소#번호` 표기 포함)을 주소로 바꿔 배포 확인에 넘기고 판정을 돌려준다.
// `저장소#번호`에는 소유자가 없으므로 장부의 GitHub 주소에서 같은 저장소의 소유자를 쓴다. 없으면 config.json의 githubOwner,
// 그것도 없으면 장부에서 가장 흔한 소유자를 쓴다. 셋 다 없으면 그 PR은 배포 확인에서 뺀다(AP-92: 코드에 조직 이름을 두지 않는다).
function deployView(projects) {
  const deploy = deployment();
  if (!deploy) return null; // AP-37: 코드 저장소가 "없음"이면 배포 확인(gh)을 하지 않는다.
  const owners = {}, count = {};
  for (const p of projects) for (const t of allTasks(p)) for (const u of t.prs || []) {
    const m = u.match(/github\.com\/([^/]+)\/([^/]+)\/pull\//);
    if (m) { owners[m[2].toLowerCase()] = m[1]; count[m[1]] = (count[m[1]] || 0) + 1; }
  }
  const common = GITHUB_OWNER || Object.keys(count).sort((a, b) => count[b] - count[a])[0] || '';
  const list = Object.entries(ledgerPrIndex(projects)).map(([k, v]) => {
    const [repo, n] = k.split('#');
    const owner = owners[repo] || common;
    return owner ? { url: `https://github.com/${owner}/${repo}/pull/${n}`, project: v.project, task: v.task, status: v.status } : null;
  }).filter(Boolean);
  deploy.setLedger(list);
  return deploy.view();
}

// ---- 자동 점검: PM을 시작하거나 종료할 조건이 생기면 CoS에 한 줄로 알린다 ----
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const lifecycle = { checkedAt: null, orchestrator: 'unknown', pms: {}, pending: [], sentAt: null, note: '', stall: null }; // stall: 멈춘 작업 감지 결과 요약 { count, cos } (AP-78)
let lastSweepKey = '';
let pendingDev = new Set();
const tabTitles = new Map(); // 터미널 → 서버가 붙인 탭 이름
// 기다리는 날짜가 지났다고 PM에 알린 외부 대기 줄: 프로젝트, 작업 id, 기다리는 대상 줄. 줄이 바뀌면 다시 알린다(AP-59).
const dueSent = new Set();

// 외부 대기 작업의 기다리는 대상에 적힌 날짜가 지났는가(AP-59). 날짜 뒤에 HH:MM이 있으면 그 시각부터, 없으면 그날 0시부터 지난 것으로 본다.
function waitDue(waiting, now) {
  const p = n => String(n).padStart(2, '0');
  const cur = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
  for (const m of String(waiting || '').matchAll(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}))?/g)) {
    if (`${m[1]} ${m[2] ? `${m[2]}:${m[3]}` : '00:00'}` <= cur) return true;
  }
  return false;
}

function orchestratorTerminal() {
  try {
    const line = fs.readFileSync(path.join(ROOT, 'projects.md'), 'utf8').split(/\r?\n/).find(l => l.startsWith('오케스트레이터 터미널:'));
    return ((line || '').match(TERM_RE) || [])[0] || null;
  } catch { return null; }
}

async function sweep() {
  if (teamModule.blocked(ROOT)) return;
  if (syncPaused()) return; // 다른 기기가 잠금을 가지면 자동 점검(PM 시작 포함)을 멈춘다(AP-43).
  const r = await orca(['terminal', 'list', '--json']);
  lifecycle.checkedAt = new Date().toISOString();
  let live;
  try { live = new Set(JSON.parse(r.out).result.terminals.filter(t => t.connected !== false).map(t => t.handle)); } catch {
    lifecycle.orchestrator = 'unknown'; lifecycle.note = 'Orca에 연결하지 못했습니다.'; return;
  }
  const s = state();
  const routingRegistry = guides.snapshot(ROOT,'projects.md').text;
  const terms = pmTerminals(routingRegistry);
  const now = new Date();
  const items = [];
  const dueNow = new Set(); // 이번 점검에서 날짜가 지난 외부 대기 줄
  const dueAsk = []; // 이번에 PM에 알릴 줄. 전달에 성공하면 dueSent에 넣는다.
  lifecycle.pms = {};
  // PM을 닫기 전에 실행 중인 워커와 팀장이 없는지 본다 (AP-40, AP-41 발견). Orca 상태를 읽지 못하면 닫지 않는다.
  // 캐시(orcaWorkers)는 몇 분 전 값일 수 있다. 그 뒤에 시작한 팀장을 놓치지 않게 점검마다 새로 읽는다.
  const ow = await freshOrcaWorkers();
  if (teamModule.blocked(ROOT) || !registeredProjects(routingRegistry).size) return;
  const stdReqs = standardsRequests();
  const start = access();
  const featureOn = name => start.features[name] === true;
  const devItems = new Set();
  const addDev = line => { devItems.add(line); items.push(line); };
  for (const p of s.projects) {
    if (!NAME_RE.test(p.name)) continue;
    const mine = s.decisions.filter(d => d.project === p.name);
    const has = st => p.tasks.some(t => t.status === st);
    const dueKeys = p.tasks.filter(t => t.status === '외부 대기' && waitDue(t.waiting, now)).map(t => `${p.name}\u0000${t.id}\u0000${t.waiting}`);
    dueKeys.forEach(k => dueNow.add(k));
    const due = dueKeys.length > 0;
    const answered = mine.some(d => d.status === 'answered' || d.status === 'question');
    const open = mine.some(d => d.status === 'open' || d.status === 'draft'); // 결정을 쓰는 중인 PM도 닫지 않는다.
    // 회고 면제·완료 기록이 없는 종료 작업에 요약(summary.md)은 있는데 회고(retro.md)가 없으면 회고가 남은 것이다. 다른 장부로 옮겨진 작업은 받은 장부에서 판정한다.
    const retro = p.tasks.filter(t => !t.retroResolved && t.status === '끝남' && /^[A-Za-z0-9_-]{1,40}$/.test(t.id) && !movedAway(p, t, s.projects)
      && fs.existsSync(path.join(ROOT, 'runs', t.id, 'summary.md')) && !fs.existsSync(path.join(ROOT, 'runs', t.id, 'retro.md'))).map(t => t.id);
    // 장부에 적힌 PR이 모두 머지되거나 닫혔으면 PM이 다음 행동을 정해야 한다. PM이 처리한 뒤 장부에서 그 주소를 지우면 사라진다.
    // 코드 저장소가 "없음"이면(AP-37) PR 종료·PR 요청·팀 리뷰 생략 알림을 보내지 않는다.
    const prDone = !featureOn('prWatch') ? [] : p.tasks.filter(t => WATCHED.includes(t.status) && t.prs.length && t.prs.every(u => prFinal(prCache.get(u))));
    const skips = !featureOn('prRequest') ? [] : p.tasks.filter(t => t.status !== '끝남' && t.prs.length && reviewState(t, s.decisions).pending);
    // 사용자가 페이지에서 완료를 누른 할 일이 장부에 남아 있으면 PM이 확인해야 한다. PM이 그 줄을 지우면 사라진다.
    const userDone = p.tasks.filter(t => t.status !== '끝남' && t.todos.length && (d => t.todos.some(x => d.has(x.text)))(doneTexts(t.id)));
    // 사용자가 페이지에서 PR에 요청한 것(병합, 리뷰 요청, 팀 공유 문구, 닫기, 의견)을 PM이 아직 처리하지 않았다.
    const prAsk = !featureOn('prRequest') ? [] : p.tasks.filter(t => t.status !== '끝남' && prRequests(t.id).some(x => !x.done));
    // 사용자가 할 일에 대해 보낸 의견에 PM이 아직 답하지 않았다.
    const userAsk = p.tasks.filter(t => t.status !== '끝남' && todoAsks(t.id).some(x => !x.answer));
    // 사용자가 할 수 있음 카드의 먼저 하기를 눌렀고 PM이 아직 처리하지 않았다 (AP-49).
    const queueAsk = p.tasks.filter(t => t.status !== '끝남' && queueAsks(t.id) > 0);
    const common = has('할 수 있음') || has('진행 중') || stdReqs.some(r => r.project === p.name && r.status === 'new') || answered || due || retro.length > 0 || userDone.length > 0 || userAsk.length > 0 || queueAsk.length > 0;
    const work = common || prDone.length || skips.length || prAsk.length;
    const pm = !terms[p.name] ? 'none' : live.has(terms[p.name]) ? 'live' : 'dead';
    lifecycle.pms[p.name] = pm;
    const busy = pmBusy(p.tasks, ow);
    const stdAsk = stdReqs.filter(r => r.project === p.name && r.status === 'new');
    if (pm !== 'live' && work) {
      const line = `start PM for ${p.name}`;
      if (common) items.push(line); else addDev(line);
    }
    else if (pm === 'live' && !work && !open && !busy) items.push(`close PM for ${p.name}`);
    else if (pm === 'live' && dueKeys.some(k => !dueSent.has(k))) { items.push(`tell PM ${p.name} a waiting date has come`); dueAsk.push(...dueKeys); }
    retro.forEach(id => items.push(`retro due for ${id} (${p.name})`));
    userDone.forEach(t => items.push(`user done for ${t.id} (${p.name})`));
    skips.forEach(t => addDev(`skip team review for ${t.id} (${p.name})`));
    prAsk.forEach(t => addDev(`pr request for ${t.id} (${p.name})`));
    userAsk.forEach(t => items.push(`user question for ${t.id} (${p.name})`));
    queueAsk.forEach(t => items.push(`queue request for ${t.id} (${p.name})`));
    stdAsk.forEach(r => items.push(`standards request ${r.id} (${p.name})`));
    mine.filter(d => staleDraft(d, Date.now())).forEach(d => items.push(`stale draft ${d.id} (${p.name})`));
    mine.filter(d => decisionAnswer.staleQuestion(d, Date.now())).forEach(d => items.push(`stale question ${d.id} (${p.name})`)); // AP-70
    prDone.forEach(t => addDev(`PRs closed for ${t.id} (${p.name}): ${t.prs.map(u => `${prLabel(u)} ${prCache.get(u).state.toLowerCase()}`).join(', ')}`));
  }
  // 멈춘 작업 감지 (AP-78, D293). 실패해도 다른 점검 항목은 그대로 보낸다.
  let stallAsk = [];
  try { stallAsk = await stallCheck(s, ow, terms, items, now.getTime()); } catch (e) { console.error('멈춘 작업 감지 실패:', e && e.message); }
  let checkoutAsk = [];
  try { checkoutAsk = await checkoutCheck(terms, items); } catch (e) { console.error('메인 checkout 점검 실패:', e && e.message); }
  // 전달하지 못했거나 3분 넘게 처리되지 않은 지시는 처리될 때까지 다시 알린다.
  requests().filter(r => r.status === 'new' && Date.now() - new Date(r.at.replace(' ', 'T')).getTime() > 180000).forEach(r => items.push(`human request ${r.id}`));
  for (const k of dueSent) if (!dueNow.has(k)) dueSent.delete(k); // 바뀌거나 사라진 줄은 잊는다.

  const orch = orchestratorTerminal();
  lifecycle.orchestrator = !orch ? 'none' : live.has(orch) ? 'live' : 'dead';
  // Orca 탭 이름을 역할로 바꿔 둔다. 세션이 스스로 붙인 이름은 서로 비슷해서 구분하기 어렵다.
  const want = {};
  if (orch && live.has(orch)) want[orch] = '★ CoS';
  for (const p of s.projects) if (lifecycle.pms[p.name] === 'live') want[terms[p.name]] = `PM ${p.name}`;
  if (SELF) want[SELF] = '페이지 서버';
  for (const [h, title] of Object.entries(want)) {
    if (tabTitles.get(h) === title) continue;
    const r = await orca(['terminal', 'rename', '--terminal', h, '--title', title, '--json']);
    if (r.ok) tabTitles.set(h, title);
  }
  lifecycle.note = '';
  let key;
  function publish() {
    const valid = access()===start;
    pendingDev = valid ? devItems : new Set();
    lifecycle.pending = valid ? items : items.filter(item=>!devItems.has(item));
    key = lifecycle.pending.join('; ');
    if (!key) lastSweepKey = '';
    return !!key && key!==lastSweepKey && NOTIFY && !shutdown.running;
  }
  if (!publish()) return;
  if (lifecycle.orchestrator !== 'live') { lifecycle.note = 'CoS가 꺼져 있어 전달하지 못했습니다.'; return; }
  const sent = await tell(orch, 'Lifecycle sweep', () => `Lifecycle sweep: ${key}. Verify against the files and apply your lifecycle rules.`, publish);
  const delivered = key;
  if (!publish() || key!==delivered) return;
  if (sent.sent) { lastSweepKey = key; lifecycle.sentAt = new Date().toISOString(); dueAsk.forEach(k => dueSent.add(k)); stallAsk.forEach(f => stallNotices.mark('cos', f)); checkoutAsk.forEach(w => checkoutNotices.mark('cos', w)); } else lifecycle.note = `CoS에 전달하지 못했습니다. ${sent.reason}`;
}

// ---- 멈춘 작업 감지 (AP-78, D293) ----
// sweep이 장부, Orca 워커 상태, 세션 목록, report.md 시각, 상태 전환 기록을 모아 stalled.js에 넘긴다.
// 서버는 PM에게 한 줄을 보내고, CoS sweep 줄에 항목을 더하고, 작업 카드에 표시를 단다. 다시 시작·종료·워커 보내기는 하지 않는다.
const stalled = require('./stalled');
const stallTracker = stalled.createTracker();
const stallNotices = stalled.createNotices();
const loginCache = new Map(); // 터미널 → { since, login }. 상태 시작 시각이 같으면 화면을 다시 읽지 않는다(stopCache와 같은 방식).
const LOGIN_READS = 8; // 한 번 점검에서 새로 읽는 화면 수의 상한
let stallTasks = new Map(); // `프로젝트\0작업` → { key, label, since }. /api/state가 작업 카드에 붙인다.
let stallPrev = null; // 지난 판정 결과. 이번에 판정하지 못한 종류(Orca 목록 실패, 화면 못 읽음)는 이 값을 이어 쓴다.
// PM·워커·CoS 터미널 중 working이 아닌 상태가 blockedMin 넘게 이어진 것만 화면 끝 15줄을 읽는다. 화면 원문은 어디에도 보내지 않는다.
// out.unread: 읽어야 했지만 읽지 못한 터미널(읽기 실패, LOGIN_READS 초과). 판정은 이 터미널의 지난 결과를 그대로 둔다.
async function readLoginScreens(list, cfg, now) {
  const out = new Map(), fresh = [];
  out.unread = new Set();
  for (const x of list) {
    if (!x.handle || !x.live || x.state === 'working' || !x.since || now - x.since < cfg.blockedMin * 60000) continue;
    const hit = loginCache.get(x.handle);
    if (hit && hit.since === x.since) { if (hit.login) out.set(x.handle, 'login'); } else fresh.push(x);
  }
  fresh.slice(LOGIN_READS).forEach(x => out.unread.add(x.handle));
  await Promise.all(fresh.slice(0, LOGIN_READS).map(async x => {
    const scr = await orca(['terminal', 'read', '--terminal', x.handle, '--screen', '--limit', '15'], 8000);
    if (!scr.ok) { out.unread.add(x.handle); return; } // 못 읽었으면 다음 점검에서 다시 읽는다.
    const login = stalled.LOGIN_RE.test(scr.out);
    loginCache.set(x.handle, { since: x.since, login });
    if (login) out.set(x.handle, 'login');
  }));
  for (const h of [...loginCache.keys()]) if (!list.some(x => x.handle === h)) loginCache.delete(h);
  return out;
}
// 작업이 마지막으로 `할 수 있음`이 된 시각. reports/<날짜>.jsonl의 kind: task 줄에서 idleHours를 덮는 최근 날짜 파일만 읽는다.
function readyTimes(now, hours) {
  const out = new Map();
  for (let i = Math.ceil(hours / 24) + 1; i >= 0; i--) {
    let text;
    try { text = fs.readFileSync(path.join(ROOT, 'reports', dayOf(new Date(now - i * 86400000)) + '.jsonl'), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.includes('할 수 있음')) continue;
      try {
        const e = JSON.parse(line), at = Date.parse(e.at);
        if (e.kind === 'task' && e.to === '할 수 있음' && Number.isFinite(at)) out.set(e.project + '\0' + e.id, at);
      } catch { /* 깨진 줄은 건너뛴다. */ }
    }
  }
  return out;
}
// 판정하고 알린다. 돌려준 항목은 CoS에 전달된 뒤 sweep이 보낸 기록에 넣는다.
async function stallCheck(s, ow, terms, items, now) {
  const cfg = stalled.settings(ROOT);
  if (!cfg.enabled) { stallTasks = new Map(); stallPrev = null; lifecycle.stall = null; stallNotices.prune([]); return []; }
  const projects = [];
  for (const p of s.projects) {
    if (!NAME_RE.test(p.name)) continue;
    const file = path.join(ROOT, 'ledger', p.name + '.md');
    let text, mtime;
    try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    stallTracker.update(p.name, text, mtime, now);
    projects.push({ name: p.name, pm: lifecycle.pms[p.name] || 'none', limit: p.name === 'mission-control' ? 5 : WORKER_LIMIT,
      tasks: p.tasks, moved: new Set(p.tasks.filter(t => movedAway(p, t, s.projects)).map(t => t.id)) });
  }
  await sessions();
  // 화면을 읽고 판정할 터미널은 PM, CoS, 장부에 끝나지 않은 워커·팀장 ctx의 Orca 터미널뿐이다. 다른 세션의 화면은 읽지 않는다.
  const want = new Set([...Object.values(terms), orchestratorTerminal()].filter(Boolean));
  if (ow) for (const p of projects) for (const t of p.tasks) for (const x of [...workerCtxs(t.worker), ...leadCtxs(t.lead)]) if (!x.ended && ow.get(x.ctx)?.terminal) want.add(ow.get(x.ctx).terminal);
  const list = sessRaw.filter(x => want.has(x.handle));
  const ready = readyTimes(now, cfg.idleHours);
  const screens = await readLoginScreens(list, cfg, now);
  const r = stalled.judge({ now, cfg, ow, workerCtxs, leadCtxs, projects, sessions: list, screens, unread: screens.unread, prev: stallPrev,
    pmTerms: terms, orchTerm: orchestratorTerminal(), changed: (p, id) => stallTracker.get(p, id),
    reportMs: id => { if (!TASK_RE.test(id)) return null; try { return fs.statSync(path.join(ROOT, 'runs', id, 'report.md')).mtimeMs; } catch { return null; } },
    readyMs: (p, id) => ready.get(p + '\0' + id) || null });
  stallPrev = r;
  const iso = ms => new Date(ms).toISOString();
  stallTasks = new Map(r.tasks.map(f => [f.project + '\0' + f.task, { key: f.key, label: stalled.STALL_LABELS[f.key], since: iso(f.since) }]));
  lifecycle.stall = { count: r.tasks.length, cos: r.cos && { key: r.cos.key, label: stalled.STALL_LABELS[r.cos.key], since: iso(r.cos.since) } };
  // 이어 붙인(carried) 항목도 넣어서 이번에 판정하지 못한 종류의 보낸 기록을 지우지 않는다(F2). 보내기에서는 뺀다.
  const findings = [...r.tasks.filter(f => f.notify), ...r.pms];
  stallNotices.prune(findings);
  // PM 메시지: 실행 중인 PM에게 프로젝트마다 한 줄로 묶어 보낸다. 전달하지 못하면 기록하지 않고 다음 점검에서 다시 보낸다.
  if (NOTIFY && cfg.notifyPm && !shutdown.running) {
    const byPm = new Map();
    for (const f of r.tasks) if (f.notify && !f.carried && stallNotices.due('pm', f) && lifecycle.pms[f.project] === 'live' && terms[f.project]) byPm.set(f.project, [...(byPm.get(f.project) || []), f]);
    for (const [project, mine] of byPm) {
      const sent = await tell(terms[project], 'Stalled', stalled.pmMessage(mine));
      if (sent.sent) mine.forEach(f => stallNotices.mark('pm', f));
    }
  }
  // CoS sweep 줄: 처음 찾았을 때와 기록이 지워진 뒤 다시 찾았을 때만 넣는다(dueSent와 같은 방식).
  const ask = findings.filter(f => !f.carried && stallNotices.due('cos', f));
  ask.forEach(f => items.push(stalled.cosItem(f)));
  return ask;
}
// ---- 메인 checkout 경고 (AP-97) ----
// 자동 재시작이 지켜보는 폴더가 main이 아니거나, origin/main보다 뒤이거나, 오래된 index.lock이 있으면
// ai-team-platform PM과 CoS에 상태가 바뀔 때 한 번 알린다(AP-78과 같은 방식). 브랜치 바꾸기, pull, lock 지우기는 하지 않는다.
const CHECKOUT_PROJECT = 'ai-team-platform';
const checkoutNotices = checkoutMod.createNotices();
async function checkoutCheck(terms, items) {
  let disk;
  try { disk = await diskFresh(); } catch { return []; } // AP-135: git이 답하지 않으면 지난 알림 기록을 그대로 둔다.
  if (!disk.checkout) return []; // 읽지 못했으면 지난 기록을 그대로 둔다.
  const list = checkoutWarnings(disk);
  checkoutNotices.prune(list);
  if (NOTIFY && !shutdown.running && lifecycle.pms[CHECKOUT_PROJECT] === 'live' && terms[CHECKOUT_PROJECT]) {
    const mine = list.filter(w => checkoutNotices.due('pm', w));
    if (mine.length) {
      const sent = await tell(terms[CHECKOUT_PROJECT], 'Main checkout', checkoutMod.pmMessage(mine));
      if (sent.sent) mine.forEach(w => checkoutNotices.mark('pm', w));
    }
  }
  const ask = list.filter(w => checkoutNotices.due('cos', w));
  ask.forEach(w => items.push(checkoutMod.cosItem(w)));
  return ask;
}
// 작업 카드의 "멈춤 의심" 표시. 마지막 점검 결과를 붙인다. 계산이 실패해도 /api/state는 그대로 보낸다(개발 기준 1절 12번).
function withStall(projects) {
  try {
    return projects.map(p => ({ ...p, tasks: p.tasks.map(t => {
      const v = t.status !== '끝남' && stallTasks.get(p.name + '\0' + t.id);
      return v ? { ...t, stalled: v } : t;
    }) }));
  } catch { return projects; }
}

// ---- 세션 상태: Orca가 아는 에이전트별 상태(작업 중인지, 마지막으로 한 말)를 읽는다 ----
// 메인 탭은 이 목록에서 멈춘 워커만 보인다. 전체 목록은 구조 탭에 나온다 (AP-34).

// 멈춘 워커의 이유 (AP-34). 터미널 화면과 마지막 응답에서 정해진 값 하나만 고른다.
// 화면 원문은 페이지나 PM에게 넘기지 않는다.
const STOP_REASONS = [
  // AP-78: Claude 로그인이 끊긴 터미널. 화면에서만 판정한다(응답 글에 같은 문구가 있어도 아니다).
  { key: 'login', label: '로그인 만료', en: 'login expired', re: /Login reached its time limit/i },
  { key: 'usage', label: '사용 한도', en: 'usage limit reached', re: /usage limit reached|limit will reset at|you've (hit|reached) your (usage |session |weekly )?limit|5-hour limit reached/i },
  { key: 'start', label: '시작 확인 창', en: 'waiting at the startup prompt', re: /do you trust the files in this folder|yes, i trust this folder|quick safety check|bypass permissions mode/i },
  { key: 'permission', label: '권한 확인 창', en: 'waiting at a permission prompt', re: /do you want to (proceed|make this edit|create|run|allow|overwrite)[^\n]*\?\s*\n\s*❯\s*1\.\s*yes/i },
  { key: 'api', label: 'API 오류', en: 'API error', re: /api error: \d{3}/i },
];
// 화면을 먼저 보고, 화면에서 못 찾을 때만 마지막 응답 끝을 본다. 응답 글에 같은 낱말이 있어도 화면의 확인 창이 앞선다.
function stopReason(...texts) {
  for (const text of texts) {
    const r = STOP_REASONS.find(x => x.re.test(text || ''));
    if (r) return { key: r.key, label: r.label, en: r.en };
  }
  return { key: '', label: '', en: 'reason unknown' };
}
const stopCache = new Map(); // 터미널 → { since, reason }. 상태가 바뀌지 않았으면 화면을 다시 읽지 않는다.
const STOP_MIN = 10; // 이 시간(분) 넘게 멈춘 워커만 화면을 읽는다.
const isStale = x => x.role === 'worker' && x.state !== 'working' && x.handle && x.live && x.since && Date.now() - x.since >= STOP_MIN * 60000;
// 시작 확인 창은 1분만 지나도 보인다 (AP-35). 그래서 화면은 1분 넘게 멈춘 워커부터 읽는다.
const START_MIN = 1;
const isQuiet = x => x.role === 'worker' && x.state !== 'working' && x.handle && x.live && x.since && Date.now() - x.since >= START_MIN * 60000;
// 메인에 멈춘 워커로 보이는가: 10분 넘게 멈췄거나, 시작 확인 창에서 멈췄다.
// AP-78(D293 세부 항목 4): Orca가 blocked(권한 확인 창)로 알리는 워커는 STALL_DEFAULTS.blockedMin(2분)부터 멈춘 워커다.
const BLOCKED = { key: 'permission', label: '권한 확인 창', en: 'waiting at a permission prompt' };
const isBlocked = x => x.role === 'worker' && x.state === 'blocked' && x.handle && x.live && x.since && Date.now() - x.since >= stalled.STALL_DEFAULTS.blockedMin * 60000;
const isStuck = x => isStale(x) || isBlocked(x) || (isQuiet(x) && !!x.stop && x.stop.key === 'start');
async function readStopReasons(list) {
  let status = {};
  try { stateWithProgress().projects.forEach(p => p.tasks.forEach(t => { status[t.id] = t.status; })); } catch { status = {}; }
  // 진행 중인 작업의 워커만 읽는다. 끝난 작업의 터미널이 자리를 차지하지 않게 한다.
  const quiet = list.filter(x => isQuiet(x) && status[x.task] === '진행 중');
  // 캐시에 맞는 워커는 화면을 읽지 않으므로 8개 제한에서 뺀다. 10분 넘게 멈춘 워커를 먼저 읽는다 (AP-35).
  // 1분 때 읽은 이유는 10분이 지나면 한 번 다시 읽는다(stale 값이 다르면 캐시를 쓰지 않는다).
  const fresh = [];
  for (const x of quiet) {
    const hit = stopCache.get(x.handle);
    if (hit && hit.since === x.since && hit.stale === !!isStale(x)) x.stop = hit.reason; else fresh.push(x);
  }
  fresh.sort((a, b) => !!isStale(b) - !!isStale(a));
  await Promise.all(fresh.slice(0, 8).map(async x => {
    const stale = !!isStale(x);
    const scr = await orca(['terminal', 'read', '--terminal', x.handle, '--screen', '--limit', '15'], 8000);
    // 시작 확인 창은 화면에서만 판정한다. 마지막 응답 글에 같은 문구가 있어도 확인 창이 아니다 (AP-35).
    const byScreen = stopReason(scr.ok ? scr.out : '');
    let r = byScreen.key ? byScreen : stopReason(x.said.slice(-200));
    if (!byScreen.key && (r.key === 'start' || r.key === 'login')) r = stopReason(''); // AP-78: 로그인 만료도 화면에서만 판정한다.
    // 10분이 안 된 워커는 시작 확인 창일 때만 이유를 붙인다. 다른 이유는 10분부터 보인다.
    x.stop = stale || r.key === 'start' ? r : undefined;
    if (scr.ok) stopCache.set(x.handle, { since: x.since, stale, reason: x.stop }); // 화면을 못 읽었으면 다음에 다시 읽는다.
  }));
}
let sessCache = { at: 0, data: [] };
let sessRaw = []; // AP-78: 마지막으로 읽은 모든 에이전트의 { handle, state, since, live }
let taskByHandle = new Map(); // 터미널 → Orca 탭 제목의 작업 번호. 보고를 마친 워커는 prompt가 바뀌어 위 목록에서 빠지므로 따로 둔다 (AP-24).
// 동시에 들어온 호출은 진행 중인 Orca 조회 하나를 같이 기다린다 (AP-24에서 뒤 갱신이 늘어서 더했다).
let sessBusy = null;
function sessions() {
  if (Date.now() - sessCache.at < 20000) return Promise.resolve(sessCache.data);
  if (!sessBusy) sessBusy = readSessions().finally(() => { sessBusy = null; });
  return sessBusy;
}
async function readSessions() {
  const r = await orca(['worktree', 'ps', '--json', '--limit', '50'], 15000);
  const list = [];
  const byHandle = new Map();
  const raw = []; // AP-78: 역할을 가리지 않은 터미널별 상태. 멈춘 작업 감지는 prompt 글 대신 터미널 핸들로 세션을 찾는다.
  try {
    const orch = orchestratorTerminal();
    const pms = pmTerminals();
    const byTerm = {};
    for (const [name, h] of Object.entries(pms)) byTerm[h] = name;
    for (const w of JSON.parse(r.out).result.worktrees) for (const a of (w.agents || [])) {
      const p = String(a.prompt || '');
      const tid = (`${a.taskTitle || ''} ${a.conversationName || ''}`.match(/[A-Z]{1,6}-\d{1,4}/) || [''])[0];
      if (a.address && tid) byHandle.set(a.address, tid);
      if (a.address) raw.push({ handle: a.address, state: String(a.state || ''), since: a.stateStartedAt || null, live: !!a.hasLivePty });
      const pm = p.match(/^You are the PM for project ([a-z0-9-]{1,40})/);
      let role = '', project = '', task = '';
      if (a.address === orch || p.startsWith('You are the orchestrator')) role = 'orchestrator';
      else if (byTerm[a.address]) { role = 'pm'; project = byTerm[a.address]; }
      else if (pm) { role = 'pm'; project = pm[1]; }
      else if (p.startsWith('You are a worker started by Orca')) { role = 'worker'; task = (`${a.taskTitle || ''} ${a.conversationName || ''}`.match(/[A-Z]{1,6}-\d{1,4}/) || [''])[0]; }
      else continue;
      const working = a.state === 'working';
      const said = String(a.lastAssistantMessage || '').trim();
      list.push({
        handle: a.address || '', role, project, task, title: String(a.taskTitle || '').slice(0, 80),
        state: String(a.state || ''), since: a.stateStartedAt || null,
        // 작업 중일 때의 마지막 글은 도구 출력이 섞여 있어 보여 주지 않는다. 멈춘 세션의 마지막 말만 보낸다.
        said: working ? '' : said.slice(-500),
        doing: working ? String((a.programStatus && a.programStatus.message) || a.toolName || '').slice(0, 120) : '',
        registered: role === 'orchestrator' ? (!orch || a.address === orch) : role === 'pm' ? pms[project] === a.address : true,
        live: !!a.hasLivePty,
      });
    }
  } catch { return sessCache.data; }
  try { await readStopReasons(list); } catch { /* 이유를 못 읽어도 목록은 보인다. */ }
  for (const x of list) if (x.state === 'blocked' && !x.stop) x.stop = BLOCKED; // AP-78: 화면에서 다른 이유를 못 찾았으면 권한 확인 창이다.
  sessCache = { at: Date.now(), data: list };
  sessRaw = raw;
  taskByHandle = byHandle;
  return list;
}
// resources() 안에서는 지역 변수 sessions가 이 함수를 가리므로 다른 이름으로 부른다.
// 처음 한 번만 기다리고, 그 뒤에는 마지막 값을 쓰며 오래됐으면 뒤에서 새로 읽는다.
const agentTasks = async () => { if (!sessCache.at) await sessions(); else if (Date.now() - sessCache.at >= 20000) sessions().catch(() => {}); return taskByHandle; };

// ---- 지표 ----
function dayOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 회고 워커가 runs/metrics.csv에 남긴 줄: id,repo,type,outcome,start_tokens,end_tokens,interventions,rework_count,model,date
// 한 작업에 줄이 여러 개면(저장소별) 가장 큰 값을 쓴다.
function retroRows() {
  const out = {};
  let lines = [];
  try { lines = fs.readFileSync(path.join(ROOT, 'runs', 'metrics.csv'), 'utf8').split(/\r?\n/).slice(1).filter(Boolean); } catch { return out; }
  for (const l of lines) {
    const c = l.split(',');
    if (c.length < 10 || !/^[A-Z]{1,6}-\d{1,4}$/.test(c[0])) continue;
    const date = c[c.length - 1], rework = Number(c[c.length - 3]) || 0, interventions = Number(c[c.length - 4]) || 0;
    const r = out[c[0]] || (out[c[0]] = { rework: 0, interventions: 0, date });
    r.rework = Math.max(r.rework, rework); r.interventions = Math.max(r.interventions, interventions); if (date > r.date) r.date = date;
  }
  return out;
}

const metricsCache = new Map(); // 날짜 → { at, data }
// 'YYYY-MM-DD'를 그날 0시(이 PC 시간대)로 바꾼다. 2026-02-31처럼 없는 날짜는 null이다.
function parseDay(date) {
  if (!DATE_RE.test(date || '')) return null;
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(y, m - 1, d);
  return dayOf(t) === date ? t : null;
}
// 결정을 묻고 답할 때까지 걸린 분. 시각이 없으면 null이다.
function waitMin(d) {
  if (!/\d{2}:\d{2}/.test(d.answered_at || '')) return null;
  let asked = /\d{2}:\d{2}/.test(d.asked_at || '') ? new Date(d.asked_at.replace(' ', 'T')) : null;
  if (!asked) { try { asked = fs.statSync(path.join(ROOT, 'decisions', ...(d.archived ? ['archive'] : []), `${d.id}.md`)).birthtime; } catch { return null; } }
  const min = (new Date(d.answered_at.replace(' ', 'T')) - asked) / 60000;
  return min >= 0 ? min : null;
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor((s.length - 1) / 2)]) : null; };
// 결정 종류. 결정 파일에 kind가 있으면 그 값을 쓰고, 없으면 질문의 첫 문장으로 추정한다.
const KINDS = ['plan', 'merge', 'choice', 'push', 'access', 'contact', 'other'];
function decisionKind(d) {
  if (KINDS.includes(d.kind)) return d.kind;
  const q = ((d.sections && d.sections['질문']) || '').split('?')[0];
  if (/계획.{0,40}승인/.test(q)) return 'plan';
  if (/푸시|push/i.test(q) && /PR/.test(q) && !/머지할|머지하고|배포할/.test(q)) return 'push';
  if (/머지할|머지하고|머지해|배포할|배포를|배포도|재부팅/.test(q)) return 'merge';
  if (/접속해도|접속 경로|읽기 명령|Docker|허용할까요|띄워도/.test(q)) return 'access';
  if (/고객에게|공지/.test(q)) return 'contact';
  if (/어떤|어떻게|무엇|언제|누가|어디까지/.test(q)) return 'choice';
  return 'other';
}

// date: 'YYYY-MM-DD'(호출하는 쪽에서 parseDay로 검사한 값). 토큰·결정·과업 변화는 그날 값이고,
// "7일"과 일별 그래프는 그날까지의 7일(date-6 … date)이다. 작업 상태와 결정 종류는 지금 상태다.
async function metrics(date) {
  if (!parseDay(date)) date = taskState.day();
  const hit = metricsCache.get(date);
  if (hit && hit.data.today === taskState.day() && Date.now() - hit.at < 60000) return hit.data;
  // 토큰 기록 읽기를 기다리지 않는다(AP-112). 첫 읽기가 끝나기 전의 응답은 미확인이므로 캐시에 넣지 않는다.
  const { totals, ready } = await localUsage.snapshot();
  const s = state();
  reconcileRows(s);
  const log = taskHistory(s);
  const tasks = {};
  s.projects.forEach(p => allTasks(p).filter(t => !t.transfer).forEach(t => { tasks[t.status || '없음'] = (tasks[t.status || '없음'] || 0) + 1; }));
  const waits = [];
  const perTask = {};
  for (const d of s.decisions) {
    const k = taskState.key(d.project, d.task);
    perTask[k] = (perTask[k] || 0) + 1;
    if (d.status === 'open' || d.status === 'question') continue;
    const w = waitMin(d);
    if (w != null) waits.push(w);
  }
  const counts = Object.values(perTask);
  const unavailable = { out: null, inp: null, cache: null, calls: null, sessions: null };
  const roles = { orchestrator: unavailable, pm: unavailable, worker: unavailable, collector: unavailable };
  const end = parseDay(date);
  const days7 = Array.from({ length: 7 }, (_, i) => dayOf(new Date(end.getFullYear(), end.getMonth(), end.getDate() - 6 + i)));
  // 그날 답한 결정: answered_at이 그날인 결정. 대기 시간은 묻고 답한 시각이 모두 있는 결정만 센다.
  const answeredOnDay = s.decisions.filter(d => isAnswered(d) && (d.answered_at || '').startsWith(date));
  const dayWaits = answeredOnDay.map(waitMin).filter(w => w != null);
  // 그날 과업 상태 변화: record()가 reports/날짜.jsonl에 남긴 task 줄.
  let events = null;
  try {
    events = fs.readFileSync(path.join(REPORTS, `${date}.jsonl`), 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(e => e && e.kind === 'task');
  } catch { /* 그날 기록 파일이 없다. */ }
  const taskInfo = {};
  s.projects.forEach(p => allTasks(p).forEach(t => { taskInfo[t.id] = { project: p.name, title: t.title || '', status: t.status || '', waiting: t.waiting || '' }; }));
  const retro = retroRows();
  // 외부 대기가 시작된 날: reports/날짜.jsonl의 상태 변화에서 마지막으로 '외부 대기'가 된 날.
  const waitSince = {};
  for (const f of readDir('reports').filter(x => x.endsWith('.jsonl') && DATE_RE.test(x.slice(0, -6))).sort()) {
    let lines = []; try { lines = fs.readFileSync(path.join(REPORTS, f), 'utf8').split('\n').filter(Boolean); } catch { /* 읽지 못한 날은 건너뛴다. */ }
    for (const l of lines) { let e; try { e = JSON.parse(l); } catch { continue; } if (e.kind === 'task' && e.to === '외부 대기') waitSince[e.id] = f.slice(0, -6); }
  }
  const now0 = parseDay(taskState.day()).getTime();
  const waiting = Object.entries(taskInfo).filter(([, t]) => t.status === '외부 대기').map(([id, t]) => {
    const since = waitSince[id] || null;
    return { id, project: t.project, title: t.title, waiting: String(t.waiting).slice(0, 80), since, days: since ? Math.round((now0 - parseDay(since).getTime()) / 86400000) : null };
  }).sort((a, b) => (b.days == null ? 1e9 : b.days) - (a.days == null ? 1e9 : a.days));
  const retroList = Object.entries(retro).map(([id, r]) => ({ id, ...r, title: (taskInfo[id] || {}).title || '' }));
  const avg = (a, f) => a.length ? Math.round(a.reduce((x, y) => x + y[f], 0) / a.length * 10) / 10 : null;
  const data = {
    date,
    today: taskState.day(),
    byTask: null,
    waiting: { total: waiting.length, unknown: waiting.filter(w => w.days == null).length, items: waiting.slice(0, 12) },
    rework: { n: retroList.length, avgRework: avg(retroList, 'rework'), avgInterventions: avg(retroList, 'interventions'),
      top: retroList.filter(r => r.rework > 0 || r.interventions > 0).sort((a, b) => b.rework - a.rework || b.interventions - a.interventions).slice(0, 8) },
    tasks,
    decisions: {
      open: s.decisions.filter(d => d.status === 'open').length,
      question: s.decisions.filter(d => d.status === 'question').length,
      answered: s.decisions.filter(isAnswered).length,
      medianWaitMin: median(waits),
      waitSamples: waits.length,
      kinds: KINDS.map(k => ({ kind: k, count: s.decisions.filter(d => decisionKind(d) === k).length, ids: s.decisions.filter(d => decisionKind(d) === k).map(d => d.id) })),
      perTaskAvg: counts.length ? Math.round(counts.reduce((a, b) => a + b, 0) / counts.length * 10) / 10 : null,
    },
    tokens: { day: roles, week: roles, today: roles, services: localUsage.measured(tokenMetrics(s.projects), days7, totals) },
    daily: days7.map(day => ({ day, hasRecord: false, orchestrator: null, pm: null, worker: null, collector: null })),
    day: {
      hasTokens: false,
      decisionsAnswered: answeredOnDay.length,
      decisionIds: answeredOnDay.map(d => d.id),
      medianWaitMin: median(dayWaits),
      waitSamples: dayWaits.length,
      topSessions: null,
      external: null,
      completed: log.forDay(date).length,
      hasTaskLog: events !== null,
      taskChanges: log.changes.filter(e => e.date === date).map(e => ({ t: e.t || '', id: e.id, project: e.project || '', title: e.title || '', from: e.from || null, to: e.to || '' })),
    },
  };
  for (const [k, v] of metricsCache) if (Date.now() - v.at >= 60000) metricsCache.delete(k);
  if (ready) metricsCache.set(date, { at: Date.now(), data });
  return data;
}

// ---- 데일리 리포트: 작업과 결정의 상태가 바뀐 시각을 reports/날짜.jsonl 에 기록한다 ----
const REPORTS = path.join(ROOT, 'reports');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function hm(d) { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

// silent: 다른 기기에서 받은 변경이다. 줄을 남기지 않고 기준(.snapshot.json)만 다시 잡는다(AP-43).
function record(silent) {
  const s = state();
  markTodoSeen(s); // 페이지를 열지 않아도 30초마다 새 할 일의 시각을 남긴다.
  taskState.record(REPORTS, s, silent);
}

// ---- 하루 정리 (AP-25, D149): 12:30 이후 첫 점검 때 하루 한 번 `tidy.js daily`를 실행한다 ----
// 보관(장부 2일, 결정 30일), runs/<작업>/scratch 압축, 데이터 폴더만 경로를 지정한 git 커밋을 한다.
// reports/.daily-tidy 첫 줄: 성공하면 `YYYY-MM-DD`, 실행 중이면 `YYYY-MM-DD 실행 중`, 실패하면 `YYYY-MM-DD 실패 N`.
// 실패하면 10분 뒤 다시 시도하고, 하루 3번까지 한다. 자동 점검을 끈 시험 서버(SWEEP_MS=0)에서는 실행하지 않는다.
const TIDY_AT = '12:30';
const TIDY_MARK = path.join(REPORTS, '.daily-tidy');
let tidyBusy = false;
function dailyTidy() {
  if (tidyBusy || shutdown.running || hm(new Date()) < TIDY_AT || syncPaused()) return;
  const day = today();
  let last = '', age = Infinity;
  try { last = fs.readFileSync(TIDY_MARK, 'utf8').split(/\r?\n/)[0].trim(); age = Date.now() - fs.statSync(TIDY_MARK).mtimeMs; } catch { /* 처음 실행한다. */ }
  if (last === day) return;
  const fails = last.startsWith(`${day} 실패 `) ? Number(last.split(' ')[2]) || 0 : 0;
  if (fails >= 3 || (fails && age < 10 * 60000)) return;
  if (last === `${day} 실행 중` && age < 20 * 60000) return; // 같은 폴더를 쓰는 다른 서버가 실행 중이다.
  const mark = text => { try { fs.mkdirSync(REPORTS, { recursive: true }); fs.writeFileSync(TIDY_MARK, text, 'utf8'); } catch (e) { console.error('하루 정리 기록 실패:', e.message); } };
  mark(`${day} 실행 중\n${new Date().toISOString()}\n`);
  tidyBusy = true;
  let out = '';
  const done = code => {
    tidyBusy = false;
    mark(`${code === 0 ? day : `${day} 실패 ${fails + 1}`}\n${new Date().toISOString()} 종료 코드 ${code}\n${out.slice(-20000)}`);
  };
  let child;
  try { child = spawn(process.execPath, [path.join(__dirname, 'tidy.js'), 'daily'], { cwd: ROOT, env: { ...process.env, AI_TEAM_ROOT: ROOT }, windowsHide: true, shell: false }); } catch (e) { out = e.message; return done('실행 실패'); }
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  child.on('error', e => { out += e.message; });
  // git이 입력을 기다리며 멈추면 다음 날에도 실행하지 못하므로 15분 뒤 끝낸다.
  const killer = setTimeout(() => { out += '\n15분이 지나 중단함'; try { child.kill(); } catch { /* 이미 끝났다. */ } }, 15 * 60000);
  child.on('close', code => { clearTimeout(killer); done(code); });
}

// ---- 데이터 저장 방식과 기기 간 동기화 (AP-43, D169): platform/sync.js ----
// reports/*.jsonl은 서버만 쓴다. sync.js가 받은 줄과 동기화 기록은 여기서 더한다. CLI가 남긴 settings/sync-events/, settings/sync-pending/도 30초마다 옮긴다.
const SYNC_JSONL_RE = /^reports\/(?:alerts\/)?[^/]+\.jsonl$/;
function appendMissing(rel, lines) {
  if (!SYNC_JSONL_RE.test(rel) || !Array.isArray(lines) || !lines.length) return 0;
  const file = path.join(ROOT, ...rel.split('/'));
  let cur = ''; try { cur = fs.readFileSync(file, 'utf8'); } catch { /* 새 파일이다. */ }
  const have = new Set(cur.split(/\r?\n/).filter(Boolean));
  // 받은 줄은 믿을 수 없는 입력이다. 8,000자 이하의 JSON 객체이고 kind가 글자인 줄만 더한다.
  const okLine = l => { if (typeof l !== 'string' || !l || l.length > 8000 || l.includes('\n')) return false; try { const e = JSON.parse(l); return !!e && typeof e === 'object' && !Array.isArray(e) && typeof e.kind === 'string'; } catch { return false; } };
  const add = [...new Set(lines.filter(l => okLine(l) && !have.has(l)))];
  if (!add.length) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, (cur && !cur.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n', 'utf8');
  return add.length;
}
// 잠금 파일에 적는 실행 중인 세션: 프로젝트, PM/워커, 작업 id만 남긴다(마지막 말, 터미널 주소는 나가지 않는다).
const syncSessions = () => (sessCache.data || []).filter(x => x.role === 'pm' || x.role === 'worker')
  .map(x => ({ project: x.project || '', kind: x.role === 'pm' ? 'PM' : '워커', task: x.task || '' })).slice(0, 50);
let syncing = false;
const syncSvc = LOCAL ? null : require('./sync').create(ROOT, {
  appendJsonl: lines => appendMissing(`reports/${today()}.jsonl`, lines),
  appendJsonlFile: (rel, lines) => appendMissing(rel, lines),
  sessions: syncSessions,
  // 동기화 중에는 30초 기록을 쉰다. 받은 변경을 이 기기의 변경으로 적지 않는다.
  beforeSync: () => { record(); syncing = true; },
  afterSync: () => { syncing = false; record(true); },
});
let syncPausedLast = null;
function syncPaused() {
  let p = !!syncPausedLast; // 읽지 못하면 직전 판정을 따른다(개발 기준 1절 10번).
  try { p = syncSvc.paused(); } catch (e) { console.error('동기화 상태 읽기 실패:', e.message); }
  if (p !== syncPausedLast) { if (syncPausedLast !== null || p) console.log(`동기화: 자동 점검·하루 정리·수집 ${p ? '멈춤' : '다시 시작'}`); syncPausedLast = p; }
  return p;
}
function syncFlush() {
  const dir = n => path.join(ROOT, 'settings', n);
  const files = d => { try { return fs.readdirSync(dir(d)).filter(f => f.endsWith('.json')).sort(); } catch { return []; } };
  for (const f of files('sync-events')) {
    const full = path.join(dir('sync-events'), f);
    try {
      const e = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!e || typeof e !== 'object') { fs.unlinkSync(full); continue; } // 깨진 기록은 버린다.
      const day = DATE_RE.test(e.day || '') ? e.day : today();
      delete e.day;
      if (e && e.kind === 'sync' && typeof e.id === 'string') {
        const file = path.join(REPORTS, `${day}.jsonl`);
        let cur = ''; try { cur = fs.readFileSync(file, 'utf8'); } catch { /* 새 파일 */ }
        if (!cur.includes(`"id":${JSON.stringify(e.id)}`)) appendMissing(`reports/${day}.jsonl`, [JSON.stringify(e)]);
      }
      fs.unlinkSync(full);
    } catch (err) { console.error('동기화 기록 옮기기 실패:', f, err.message); }
  }
  for (const f of files('sync-pending')) {
    const full = path.join(dir('sync-pending'), f);
    try {
      const x = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (x && typeof x.rel === 'string' && Array.isArray(x.lines)) appendMissing(x.rel, x.lines);
      fs.unlinkSync(full);
    } catch (err) { console.error('받은 줄 옮기기 실패:', f, err.message); }
  }
}
function syncView() { if (LOCAL) return null; try { return syncSvc.view(); } catch (e) { console.error('동기화 상태 계산 실패:', e.message); return null; } }
// POST /api/sync. body.act: preview | switch | now | take | release | resolve | ai | ai-cancel | ack | received-ok
async function syncPost(b) {
  const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
  const next = () => ({ mode: str(b.mode, 10), name: b.name === undefined ? undefined : str(b.name, 200), folder: str(b.folder, 500), remote: str(b.remote, 500) });
  const item = () => [str(b.id, 30), Number.isInteger(b.n) ? b.n : NaN];
  switch (b.act) {
    case 'preview': return [200, await syncSvc.preview(next())];
    case 'switch': { const r = await syncSvc.switchMode(next()); return [r.ok === false && !r.backup ? 409 : 200, r]; }
    case 'now': { const r = await syncSvc.syncNow('button'); return [r.ok === false && !r.conflictId ? 409 : 200, r]; }
    case 'take': { const r = await syncSvc.take(b.force === true); return [r.ok === false && !r.conflictId ? 409 : 200, r]; }
    case 'release': { const r = await syncSvc.release(); return [r.ok === false ? 409 : 200, r]; }
    case 'resolve': { const [id, n] = item(); return syncSvc.resolve(id, n, str(b.choice, 10)); }
    case 'ai': { const [id, n] = item(); return syncSvc.aiStart(id, n, ORCA, AGENTS.worker); }
    case 'ai-cancel': { const [id, n] = item(); return syncSvc.aiCancel(id, n); }
    case 'ack': return [200, syncSvc.dismiss()];
    case 'received-ok': return syncSvc.confirmReceived(str(b.path, 300), str(b.sha, 40), Number.isInteger(b.seq) ? b.seq : NaN); // AP-55: 받은 지시 파일 확인(페이지만)
    default: return [400, { error: '알 수 없는 동작입니다.' }];
  }
}

// ---- 알림 브리핑: 수집 세션이 collect.js brief로 reports/alerts/날짜.jsonl에 수집마다 한 줄씩 덧붙인다 ----
const ALERTS = path.join(REPORTS, 'alerts');
function alertDates() {
  try { return fs.readdirSync(ALERTS).filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)).filter(d => DATE_RE.test(d)); } catch { return []; }
}
function alerts(date) {
  if (!DATE_RE.test(date || '')) return [];
  try {
    return fs.readFileSync(path.join(ALERTS, `${date}.jsonl`), 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(b => b && typeof b === 'object');
  } catch { return []; }
}
// 현황 탭 상단 한 줄에 쓰는 가장 최근 브리핑의 요약.
function latestAlert() {
  // 가장 최근 날짜 파일이 비었거나 깨졌으면 그 앞 날짜로 물러난다.
  let d = null, b = null;
  for (const x of alertDates().sort().reverse()) { b = alerts(x).pop(); if (b) { d = x; break; } }
  if (!b) return null;
  return { date: d, at: b.at || '', check: Array.isArray(b.check) ? b.check.length : 0, groups: Array.isArray(b.groups) ? b.groups.length : 0, failed: Array.isArray(b.failed) ? b.failed : [] };
}

// ---- 알림 상태판 (AP-29, D153): 최근 7일 브리핑을 이어 붙여 대상(채널+키)별 지금 상태를 만든다 ----
// 브리핑 한 줄은 수집 구간 하나의 조각이다. 다음 구간에 새 메시지가 없으면 묶음이 빠지므로,
// 대상마다 가장 늦은 브리핑의 묶음을 지금 상태로 쓴다. 장애(ongoing)는 복구 알림이나 확인함이 있을 때까지 남는다.
const ALERT_ACK = path.join(ALERTS, 'ack.json');
const ALERT_DAYS = 7;
const alertKey = g => `${g.channel}|${g.key}`;
const parseAt = s => { const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s || ''); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN; };
const fmtAt = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
function readAcks() {
  try { const o = JSON.parse(fs.readFileSync(ALERT_ACK, 'utf8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
// 마지막 브리핑 뒤 다음 수집 예정 시각(평일, COLLECT_AT). 수집 시각이 꺼져 있으면 24시간 뒤로 본다.
function nextCollectAfter(t) {
  if (!COLLECT_AT.length) return t + 24 * 3600000;
  for (let day = 0; day < 8; day++) {
    const d = new Date(t); d.setDate(d.getDate() + day);
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    for (const hm of COLLECT_AT.slice().sort()) {
      const [h, m] = hm.split(':').map(Number);
      const c = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
      if (c > t + 10 * 60000) return c; // 브리핑은 수집 시작 뒤 몇 분에 기록되므로 같은 회차는 건너뛴다.
    }
  }
  return t + 24 * 3600000;
}
// 상태 등급: bad(장애) warn(주의) ok(정상). 개발 주소의 장애는 주의로 낮춘다.
// 주의는 새 알림이 없어도 정상으로 바꾸지 않는다(계획 5절). 사람이 확인함을 누르거나 다음 브리핑이 복구를 알릴 때까지 남는다.
function alertLevel(g) {
  let lv = g.status === 'ongoing' ? 'bad' : (g.status === 'repeated' || g.status === 'unclear') ? 'warn' : 'ok';
  if (lv === 'bad' && g.env === 'dev') lv = 'warn';
  return lv;
}
// 묶음의 first("MM-DD HH:MM")를 브리핑 시각의 연도로 채운다. 1월 브리핑의 12월 first는 전년도다.
function fullFirst(first, briefAt) {
  const m = /^(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(first || '');
  if (!m) return briefAt;
  const y = +briefAt.slice(0, 4) - (+m[1] > +briefAt.slice(5, 7) ? 1 : 0);
  return `${y}-${m[1]}-${m[2]} ${m[3]}`;
}
function alertBoard(nowT = Date.now()) {
  const dates = alertDates().sort().slice(-(ALERT_DAYS + 1));
  const briefs = [];
  for (const d of dates) for (const b of alerts(d)) { const t = parseAt(b.at); if (!isNaN(t) && nowT - t <= ALERT_DAYS * 86400000) briefs.push({ ...b, t }); }
  briefs.sort((a, b) => a.t - b.t);
  const acks = readAcks();
  // 어제부터 바뀐 것의 기준: 오늘 이전 날짜의 마지막 브리핑(계획 4.2). 그런 브리핑이 없으면 24시간 전이다.
  const todayStr = fmtAt(nowT).slice(0, 10);
  const prevDay = briefs.filter(b => b.at.slice(0, 10) < todayStr).pop();
  const cutoff = prevDay ? prevDay.t : nowT - 24 * 3600000;
  const targets = new Map(), before = new Map();
  const noise = { deploy: [], traffic: [], recovered: [] };
  const latestCheck = new Map(); // 대상 → 그 대상을 가리키는 가장 늦은 확인할 것
  for (const b of briefs) {
    const groups = Array.isArray(b.groups) ? b.groups.filter(g => g && g.channel && g.key) : [];
    for (const g of groups) {
      const k = alertKey(g);
      const prev = targets.get(k);
      const x = { k, channel: g.channel, key: g.key, status: g.status, env: g.env || '', first: g.first || '', last: g.last || '', duration: g.duration || '',
        summary: g.summary || '', tasks: Array.isArray(g.tasks) ? g.tasks : [], link: g.link || '', at: b.at, t: b.t,
        count7: (prev ? prev.count7 : 0) + (Number(g.count) || 0),
        // 문제가 시작된 시각. 앞 브리핑에서도 장애·주의였으면 그 시작 시각을 이어 쓰고, 아니면 이번 묶음의 first다.
        start: prev && alertLevel(prev) !== 'ok' && alertLevel(g) !== 'ok' ? prev.start : fullFirst(g.first, b.at) };
      targets.set(k, x);
      if (b.t <= cutoff) before.set(k, x);
      if (b.t > cutoff) {
        const item = `${g.key} · ${g.count}건`;
        if (g.status === 'normal') (g.channel === 'aws-alerts' ? noise.deploy : noise.traffic).push(item);
        else if (g.status === 'recovered') noise.recovered.push(item + (g.duration ? ` · ${g.duration}` : ''));
      }
    }
    // 확인할 것을 대상에 잇는다: keys 칸이 있으면 그것으로, 없으면(옛 기록) 링크가 같은 묶음으로.
    for (const c of Array.isArray(b.check) ? b.check : []) {
      let keys = Array.isArray(c.keys) && c.keys.length ? groups.filter(g => c.keys.includes(g.key)).map(alertKey) : [];
      if (!keys.length && c.link) keys = groups.filter(g => g.link === c.link).map(alertKey);
      // 링크도 다르면 같은 과업 번호가 붙은 장애·주의 묶음으로 잇는다(확인할 것의 링크는 보통 묶음 링크와 다른 메시지다).
      if (!keys.length && Array.isArray(c.tasks) && c.tasks.length) keys = groups.filter(g => g.status !== 'normal' && g.status !== 'recovered' && (g.tasks || []).some(t => c.tasks.includes(t))).map(alertKey);
      for (const k of keys) latestCheck.set(k, { text: c.text || '', howto: c.howto || '', tasks: c.tasks || [], link: c.link || '', t: b.t });
    }
  }
  const list = [...targets.values()].map(x => {
    const level = alertLevel(x);
    const ack = acks[x.k];
    const acked = level !== 'ok' && ack && parseAt(ack.at) >= x.t ? ack.at : '';
    return { ...x, level, acked };
  });
  // 같은 브리핑에서 상태·요약·과업이 같은 대상은 한 건으로 묶는다(같은 시각에 같은 이유로 멈춘 서비스 여러 개).
  const clusters = new Map();
  for (const x of list.filter(x => x.level !== 'ok')) {
    const ck = [x.at, x.status, x.summary, x.tasks.join(',')].join('\u0001');
    if (!clusters.has(ck)) clusters.set(ck, []);
    clusters.get(ck).push(x);
  }
  const issues = [...clusters.values()].map(xs => {
    const chk = xs.map(x => latestCheck.get(x.k)).filter(c => c && c.t >= xs[0].t).sort((a, b) => b.t - a.t)[0];
    return { keys: xs.map(x => x.k), names: xs.map(x => x.key), channel: xs[0].channel, level: xs.some(x => x.level === 'bad') ? 'bad' : 'warn',
      status: xs[0].status, text: chk ? chk.text : '', howto: chk ? chk.howto : '', summary: xs[0].summary, tasks: [...new Set([...(chk ? chk.tasks : []), ...xs[0].tasks])].slice(0, 5),
      link: (chk && chk.link) || xs[0].link, start: xs.map(x => x.start).sort()[0], at: xs[0].at, env: xs[0].env, acked: xs.every(x => x.acked) ? xs[0].acked : '' };
  }).sort((a, b) => (a.level === 'bad' ? 0 : 1) - (b.level === 'bad' ? 0 : 1) || (a.at < b.at ? 1 : -1));
  // 어제부터 바뀐 것: 24시간 전 상태와 지금 상태를 비교한다.
  const added = [], resolved = [];
  for (const x of list) {
    if (x.t <= cutoff) continue;
    const b0 = before.get(x.k);
    const lv0 = b0 ? alertLevel(b0) : 'none';
    if (x.status === 'normal' && (lv0 === 'none' || lv0 === 'ok')) continue; // 배포·한 번뿐인 경고는 소음 정리로 간다.
    if (x.level !== 'ok' && (lv0 === 'none' || lv0 === 'ok')) added.push(x);
    else if (x.level === 'ok' && (lv0 === 'bad' || lv0 === 'warn')) resolved.push(x);
    else if (lv0 === 'none' && x.status === 'recovered') added.push(x); // 하루 안에 생기고 복구된 것
  }
  const last = briefs[briefs.length - 1] || null;
  const nextAt = last ? nextCollectAfter(last.t) : null;
  const pick = x => ({ k: x.k, channel: x.channel, key: x.key, status: x.status, level: x.level, env: x.env, first: x.first, last: x.last, duration: x.duration,
    summary: x.summary, tasks: x.tasks, link: x.link, at: x.at, count7: x.count7, acked: x.acked || '' });
  const order = { bad: 0, warn: 1, ok: 2 };
  return {
    lastAt: last ? last.at : '', since: last ? last.since || '' : '', failed: last && Array.isArray(last.failed) ? last.failed : [],
    nextAt: nextAt ? fmtAt(nextAt) : '', stale: !last || nowT > nextAt + 3600000,
    issues, open: issues.filter(i => !i.acked).length,
    // 개수는 확인할 것(묶음) 단위다. 같은 이유로 멈춘 서비스 8개는 장애 1건이다.
    counts: { bad: issues.filter(i => i.level === 'bad' && !i.acked).length, warn: issues.filter(i => i.level === 'warn' && !i.acked).length, acked: issues.filter(i => i.acked).length },
    targets: list.sort((a, b) => (a.acked ? 1.5 : order[a.level]) - (b.acked ? 1.5 : order[b.level]) || (a.at < b.at ? 1 : -1)).map(pick),
    added: added.map(pick), resolved: resolved.map(pick), noise, cutoff: fmtAt(cutoff),
    briefDate: last ? last.at.slice(0, 10) : '', briefs: last ? alerts(last.at.slice(0, 10)) : [],
  };
}
// 확인함 표시를 저장한다. keys는 상태판의 대상 키(채널|키)다. on이 false면 지운다.
function alertAck(body) {
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (!keys.length || keys.length > 60 || keys.some(k => typeof k !== 'string' || !/^(health-check|aws-alerts)\|.{1,120}$/.test(k))) return [400, { error: '대상 키가 틀립니다.' }];
  const acks = readAcks();
  for (const k of keys) { if (body.on === false) delete acks[k]; else acks[k] = { at: now() }; }
  // 7일 넘은 표시는 지운다. 그 대상은 상태판에서도 빠졌다.
  for (const [k, v] of Object.entries(acks)) if (!v || Date.now() - parseAt(v.at) > (ALERT_DAYS + 1) * 86400000) delete acks[k];
  fs.mkdirSync(ALERTS, { recursive: true });
  const tmp = `${ALERT_ACK}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(acks, null, 1), 'utf8');
  fs.renameSync(tmp, ALERT_ACK);
  return [200, { ok: true }];
}

function reportSummary(taskId) {
  if (!/^[A-Z]{1,6}-\d{1,4}$/.test(taskId)) return '';
  try {
    const text = fs.readFileSync(path.join(ROOT, 'runs', taskId, 'report.md'), 'utf8');
    const line = text.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#') && !l.startsWith('---'));
    return (line || '').replace(/^[-*]\s+/, '').slice(0, 220);
  } catch { return ''; }
}

// Only closed, matching wait transitions. Count overlapping waits once across tasks.
// This installation has no enabled activity sampler. Never read session or assignment data.
function reportTime(log, date) {
  const result = { collection: 'off', activityMs: null, waitMs: null };
  if (log.failures.length) return result;
  const base = Date.parse(date + 'T00:00:00+09:00'), limit = Math.min(Date.now(), base + 86400000);
  const open = new Map(), spans = [];
  for (const e of log.changes) {
    const key = taskState.key(e.project, e.id);
    const minute = Date.parse(e.date + 'T' + e.t + ':00+09:00');
    const at = e.at == null ? minute : Date.parse(e.at);
    const prior = open.get(key);
    open.delete(key);
    if (!Number.isFinite(at) || at < minute || at >= minute + 60000 || at > Date.now()) continue;
    if (prior && prior.status === e.from && at >= prior.at && at >= base && prior.at < limit &&
        (at > prior.at || (prior.exact && e.at != null))) {
      const start = Math.max(base, prior.at), end = Math.min(limit, at);
      if (end > start || at === prior.at) spans.push([start, end]);
    }
    if (/^(결정|외부|입력|승인|한도|사용자|권한) 대기$/.test(e.to)) {
      open.set(key, { status: e.to, at, exact: e.at != null });
    }
  }
  let until = base;
  for (const [start, end] of spans.sort((a,b) => a[0] - b[0])) {
    result.waitMs = (result.waitMs ?? 0) + Math.max(0, end - Math.max(until, start));
    until = Math.max(until, end);
  }
  return result;
}
function report(date) {
  const dates = readDir('reports').filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)).filter(d => DATE_RE.test(d)).sort().reverse();
  let events = [];
  try {
    // 줄마다 읽는다. 깨진 줄 하나 때문에 그날 기록 전체를 잃지 않는다. 다른 기기에서 받은 줄은 파일 끝에 붙으므로 시각으로 정렬한다(AP-43).
    events = fs.readFileSync(path.join(REPORTS, `${date}.jsonl`), 'utf8').split('\n').filter(Boolean)
      .map(l => { try { const e = JSON.parse(l); return e && typeof e === 'object' ? e : null; } catch { return null; } }).filter(Boolean)
      .sort((a, b) => String(a.t || '').localeCompare(String(b.t || '')));
  } catch { /* 그날 기록이 없다. */ }
  const s = state();
  reconcileRows(s);
  const log = taskHistory(s);
  const completed = log.forDay(date);
  for (const d of log.credits.keys()) if (!dates.includes(d)) dates.push(d);
  events = events.filter(e => e.kind !== 'task').concat(log.changes.filter(e => e.date === date))
    .sort((a, b) => String(a.t || '').localeCompare(String(b.t || '')));
  const nowStatus = new Map();
  s.projects.forEach(p => allTasks(p).forEach(t => nowStatus.set(taskState.key(p.name, t.id), t)));
  const current = (project, id) => nowStatus.get(taskState.key(project, id)) || {};
  // 동기화 기록(AP-43): 기기 이름, 경로, 처리만 보낸다. 폴더 경로와 원격 주소는 줄에 없다.
  const S = v => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).slice(0, 120) : '');
  const syncRows = events.filter(e => e && e.kind === 'sync').map(e => ({ t: S(e.t), act: S(e.act), device: S(e.device), path: S(e.path), note: S(e.note || e.fail || e.choice || e.to || (ipcOnly ? '' : e.from || e.by)), pushed: S(e.pushed), pulled: S(e.pulled), conflicts: S(e.conflicts), ok: e.ok !== false })).sort((a, b) => a.t.localeCompare(b.t)).slice(0, 300); // 다른 기기에서 받은 줄은 파일 끝에 붙으므로 시각으로 정렬한다.
  const rows = new Map();
  const row = (id, e) => {
    const k = taskState.key(e.project, id);
    if (!rows.has(k)) rows.set(k, { id, project: e.project, title: e.title || current(e.project, id).title || '', spans: [], decisions: [], changes: [] });
    return rows.get(k);
  };
  for (const e of completed) {
    const r = row(e.id, e), task = current(e.project, e.id);
    r.completed = true;
    r.reopened = !!task.status && (task.status !== '끝남' || task.doneDay > date);
    r.doneDay = task.doneDay;
  }
  for (const e of events) {
    if (e.kind === 'task') {
      const r = row(e.id, e);
      r.changes.push(`${e.t} ${e.from || '새 작업'} → ${e.to}`);
      if (e.to === '진행 중') r.spans.push({ start: e.t, end: null });
      else if (e.from === '진행 중') { const open = r.spans.find(x => !x.end); if (open) open.end = e.t; else r.spans.push({ start: null, end: e.t }); }
    } else if (e.kind === 'decision' && e.task) {
      const r = row(e.task, e);
      if (e.to === 'open') r.decisions.push(`${e.t} ${e.id} 질문`);
      else if (e.to === 'answered') r.decisions.push(`${e.t} ${e.id} 답함`);
    }
  }
  const list = [...rows.values()].map(r => ({
    ...r,
    owners: current(r.project, r.id).owners || [],
    pendingCount: current(r.project, r.id).pendingCount || 0,
    checks: (current(r.project, r.id).checks || []).filter(c => c.kind === '결과'),
    title: r.title || current(r.project, r.id).title || '',
    project: r.project || current(r.project, r.id).project || '',
    status: current(r.project, r.id).status || '',
    start: (r.spans.find(x => x.start) || {}).start || (r.changes[0] || r.decisions[0] || '').slice(0, 5),
    end: r.spans.length && !r.spans[r.spans.length - 1].end ? '' : ((r.spans[r.spans.length - 1] || {}).end || (r.changes[r.changes.length - 1] || r.decisions[r.decisions.length - 1] || '').slice(0, 5)),
    summary: reportSummary(r.id),
  })).sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  // 사람이나 Claude가 쓴 하루 정리(reports/날짜.md)가 있으면 함께 보낸다.
  const digest = [];
  try {
    let group = '';
    for (const line of fs.readFileSync(path.join(REPORTS, `${date}.md`), 'utf8').split(/\r?\n/)) {
      const h = line.match(/^##\s+(.+)$/);
      if (h) { group = h[1].trim(); continue; }
      const m = line.match(/^-\s(.*)$/);
      if (!m) continue;
      const c = m[1].split(' | ').map(x => x.trim());
      if (c.length >= 5) digest.push({ group, start: c[0], end: c[1], project: c[2], title: c[3], note: c.slice(4).join(' | ') });
      else digest.push({ group, note: m[1].trim() });
    }
  } catch { /* 하루 정리가 없다. */ }
  for (const f of readDir('reports')) { const d = f.slice(0, -3); if (f.endsWith('.md') && DATE_RE.test(d) && !dates.includes(d)) dates.push(d); }
  for (const d of alertDates()) if (!dates.includes(d)) dates.push(d);
  // 그날 답한 결정. 리포트 파일에 옮겨 적지 않고 결정 파일의 answered_at으로 요청마다 모은다.
  const firstLine = x => ((x || '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || '')
    .replace(/^(#+|[-*])\s+/, '').replace(/\*\*/g, '').slice(0, 300);
  const answeredAll = s.decisions.filter(d => isAnswered(d) && DATE_RE.test((d.answered_at || '').slice(0, 10)));
  for (const d of answeredAll) { const day = d.answered_at.slice(0, 10); if (!dates.includes(day)) dates.push(day); }
  const answered = answeredAll.filter(d => d.answered_at.slice(0, 10) === date)
    .sort((a, b) => b.answered_at.localeCompare(a.answered_at) || b.id.localeCompare(a.id))
    .map(d => ({ id: d.id, project: d.project || '', task: d.task || '', taskTitle: current(d.project, d.task).title || '',
      time: d.answered_at.slice(11, 16), question: firstLine(d.sections['질문']), answer: firstLine(d.sections['답']) }));
  dates.sort().reverse();
  const work = date === taskState.day() ? workHours() : null;
  const ledgerNames = s.projects.map(p => p.name);
  const pmOf = reportPmOf([...list.map(x => x.project), ...digest.map(x => x.project)], ledgerNames);
  return { date, dates, time: reportTime(log, date), rows: list, completed: completed.length, excluded: log.excluded, historyFailures: log.failures, eventCount: events.length, digest, answered, pm: pmReports(date), work, digestNote: digestState.note, alerts: alerts(date), pmOf, sync: syncRows };
}

// ---- 은하수 배경 (AP-30, D154): 그날 '끝남'이 된 작업 하나가 별 하나다 ----
// 별의 밝기는 작업이 '진행 중'이었던 시간의 합계(분)다. 그날까지의 reports/날짜.jsonl을 차례로 읽어 구간을 더한다.
// 자정을 넘긴 구간은 날짜를 분으로 바꿔 이어 붙인다. 진행 중 기록이 없으면(이미 끝난 채로 들어온 작업) minutes는 null(모름)이다.
function stars(date) {
  const s = state();
  reconcileRows(s);
  const out = taskHistory(s).forDay(date).map(e => ({
    id: e.id, title: e.title || '', project: e.project, t: e.t || '시각 미확인', minutes: e.minutes ?? null,
  }));
  const pmOf = reportPmOf(out.map(x => x.project), s.projects.map(p => p.name));
  out.forEach(x => { x.pm = pmOf[x.project] || ''; });
  return { date, stars: out };
}

// 하루 리포트를 PM별로 묶으려고(AP-20 3차) 리포트에 적힌 프로젝트 이름을 장부 프로젝트(PM)로 바꾼다. 리포트 파일은 고치지 않는다.
// 장부 이름은 그대로 쓴다. 아니면 projects.md "다루는 범위" 칸의 백틱 토큰을 경로 조각(\ 또는 /로 나눈 것)으로 비교해
// 맞는 프로젝트가 정확히 하나일 때만 붙인다(예: 리포트의 shop-api → 범위에 `D:\workspace\www\shop-api`가 있는 프로젝트, AP-54). 그 밖에는 ''(직접 작업)이다.
// scopeRepos()는 ai-team 경로를 일부러 빼므로 쓰지 않는다.
// 여러 프로젝트에 같이 나오는 폴더 조각은 비교하지 않는다(드라이브 이름 "d:"도 뺀다).
const SCOPE_COMMON = new Set(['workspace', 'www']);
function reportPmOf(names, ledgerNames) {
  const scopes = [];
  try {
    for (const [project,row] of registeredProjects()) {
      if (!ledgerNames.includes(project)) continue;
      const parts = new Set();
      for (const m of row.rawScope.matchAll(/`([^`]+)`/g)) m[1].split(/[\\/]/).map(x => x.trim().toLowerCase()).filter(x => x && !/^[a-z]:$/.test(x) && !SCOPE_COMMON.has(x)).forEach(x => parts.add(x));
      scopes.push({ name: project, parts });
    }
  } catch { /* projects.md가 없으면 장부 이름만 맞춘다. */ }
  const map = {};
  for (const n of new Set(names.filter(Boolean))) {
    if (ledgerNames.includes(n)) { map[n] = n; continue; }
    const hit = scopes.filter(x => x.parts.has(n.toLowerCase()));
    map[n] = hit.length === 1 ? hit[0].name : '';
  }
  return map;
}

// ---- 하루 자료: 세션 원문과 분리된 입력이 없어 근무 시각과 자동 실행 수는 미확인이다. ----
function dayMaterial(date) {
  return {
    date, collection: 'off',
    hours: { firstInput: null, workStart: null, workEnd: null, lunch: '12:00~13:00' },
    sessions: [],
    automated: { count: null, example: '' },
  };
}

// ---- 하루 정리 요청: 퇴근 시각이 지나면 CoS에 하루 정리를 쓰라고 알린다 ----
const digestState = { askedAt: 0, askedFor: '', note: '' };
function hasDigest(date) { return fs.existsSync(path.join(REPORTS, `${date}.md`)); }
function workHours() {
  // 작업 상태나 대기 시간으로 사용자의 출퇴근 시각을 추정하지 않는다.
  return null;
}
async function askDigest(date) {
  if (!NOTIFY) return { sent: false, reason: '알림이 꺼져 있습니다.' };
  const orch = orchestratorTerminal();
  if (!orch) return { sent: false, reason: 'projects.md에 오케스트레이터 터미널이 없습니다.' };
  const r = await tell(orch, 'Daily digest', `Daily digest: ${date}. Follow the "Daily digest" rule in ${path.join(ROOT, 'harness', 'orchestrator.md')}.`);
  if (r.sent) { digestState.askedAt = Date.now(); digestState.askedFor = date; digestState.note = ''; } else digestState.note = r.reason;
  return r;
}
function pmReportFile(date, project) { return path.join(REPORTS, `${date}-${project}.md`); }
function livePms() { return Object.entries(pmTerminals()).filter(([name]) => NAME_RE.test(name) && lifecycle.pms[name] === 'live'); }
async function askPmReports(date) {
  if (!NOTIFY) return 0;
  let n = 0;
  for (const [name, term] of livePms()) {
    const r = await tell(term, 'Daily report', `Daily report: ${date}. Follow the "Daily report" rule in ${path.join(ROOT, 'harness', 'pm.md')}. Write ${pmReportFile(date, name)}.`);
    if (r.sent) n++;
  }
  return n;
}
// 실행 중인 PM의 보고를 먼저 받고(최대 8분 기다린다), 그 뒤 CoS에 하루 정리를 요청한다.
let digestRun = null;
function runDigest(date) {
  if (digestRun) return digestRun;
  digestRun = (async () => {
    const since = Date.now();
    digestState.askedAt = since; // 기다리는 동안 다시 요청하지 않는다.
    const asked = await askPmReports(date);
    const fresh = () => livePms().every(([name]) => { try { return fs.statSync(pmReportFile(date, name)).mtimeMs >= since; } catch { return false; } });
    for (let i = 0; asked && i < 24 && !fresh(); i++) await new Promise(r => setTimeout(r, 20000));
    return { ...(await askDigest(date)), pmAsked: asked };
  })().finally(() => { digestRun = null; });
  return digestRun;
}
function pmReports(date) {
  const out = [];
  for (const f of readDir('reports')) {
    if (!f.startsWith(`${date}-`) || !f.endsWith('.md')) continue;
    const project = f.slice(date.length + 1, -3);
    if (!NAME_RE.test(project)) continue;
    const sections = [];
    try {
      for (const line of fs.readFileSync(path.join(REPORTS, f), 'utf8').split(/\r?\n/)) {
        const h = line.match(/^##\s+(.+)$/);
        if (h) { sections.push({ title: h[1].trim(), items: [] }); continue; }
        const m = line.match(/^-\s+(.*)$/);
        if (m && sections.length) sections[sections.length - 1].items.push(m[1].trim().slice(0, 400));
      }
    } catch { continue; }
    out.push({ project, sections });
  }
  return out.sort((a, b) => a.project.localeCompare(b.project));
}
function freshFile(file, since) { try { return fs.statSync(file).mtimeMs >= since; } catch { return false; } }

// ---- 종료 점검: PC를 끄기 전에 워커를 멈추고, PM과 CoS가 남은 일을 파일에 적게 한다 ----
const shutdown = { running: false, since: 0, date: null, pms: [], orchestratorAsked: false, done: false, note: '' };
const NOTES = path.join(ROOT, 'harness', 'orchestrator-notes.md');
function shutdownStatus() {
  const inProgress = [];
  projectState().projects.forEach(p => p.tasks.filter(t => t.status === '진행 중').forEach(t => inProgress.push({ project: p.name, id: t.id, title: t.title })));
  return {
    running: shutdown.running, done: shutdown.done, date: shutdown.date, note: shutdown.note,
    pms: shutdown.pms.map(name => ({ project: name, done: freshFile(pmReportFile(shutdown.date, name), shutdown.since) })),
    orchestrator: !shutdown.orchestratorAsked ? null : { done: freshFile(NOTES, shutdown.since) },
    inProgress,
  };
}
async function runShutdown() {
  if (shutdown.running) return;
  Object.assign(shutdown, { running: true, since: Date.now(), date: today(), pms: [], orchestratorAsked: false, done: false, note: '' });
  try {
    await sweep().catch(() => {}); // 누가 실행 중인지 다시 확인한다.
    const notes = [];
    for (const [name, term] of livePms()) {
      const r = await tell(term, 'Shutdown', `Shutdown: ${shutdown.date}. The human is about to turn this PC off. Follow the "Shutdown" rule in ${path.join(ROOT, 'harness', 'pm.md')}.`);
      if (r.sent) shutdown.pms.push(name); else notes.push(`${name} PM에 전달하지 못했습니다. ${r.reason || ''}`);
    }
    const wait = async (ok, tries) => { for (let i = 0; i < tries && !ok(); i++) await new Promise(r => setTimeout(r, 10000)); };
    await wait(() => shutdown.pms.every(n => freshFile(pmReportFile(shutdown.date, n), shutdown.since)), 60); // 최대 10분
    const orch = orchestratorTerminal();
    if (orch && lifecycle.orchestrator === 'live') {
      const r = await tell(orch, 'Shutdown', `Shutdown: ${shutdown.date}. The human is about to turn this PC off. Follow the "Shutdown" rule in ${path.join(ROOT, 'harness', 'orchestrator.md')}.`);
      if (r.sent) { shutdown.orchestratorAsked = true; await wait(() => freshFile(NOTES, shutdown.since), 30); } // 최대 5분
      else notes.push(`CoS에 전달하지 못했습니다. ${r.reason || ''}`);
    }
    shutdown.note = notes.join(' ');
  } finally { shutdown.running = false; shutdown.done = true; }
}

async function digestCheck() {
  if (syncPaused()) return;
  const day = today();
  const d = new Date();
  const hours = workHours();
  // 전날까지의 기록 가운데 하루 정리가 없는 날(최근 3일)을 먼저 본다. PC를 일찍 끈 날이 여기 해당한다.
  const past = readDir('reports').filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)).filter(x => DATE_RE.test(x) && x < day).sort().slice(-3);
  const targets = past.filter(x => !hasDigest(x));
  // 퇴근 시각 전에 쓴 하루 정리(낮에 PC를 껐다 켠 날)는 퇴근 시각에 다시 쓴다.
  const endAt = hours ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, hours.endMin).getTime() : 0;
  if (hours && d.getTime() >= endAt && !freshFile(path.join(REPORTS, `${day}.md`), endAt)) targets.push(day);
  if (!targets.length || Date.now() - digestState.askedAt < 30 * 60000) return;
  await runDigest(targets[0]);
}

let loadPrev = { idle: 0, total: 0 };
let loadNow = null;
const cpuHistory = []; // 15초마다 한 점, 최근 30분
let loadTick = 0;

// ---- 리소스: 세션별 CPU와 메모리. 페이지가 요청할 때만 프로세스 목록을 읽는다 ----
let lastSample = null;
let lastResources = null;

// 장부 `- 워커:` 줄에서 ctx마다 끝났는지 읽는다 (AP-24).
// "없음 (...)"으로 시작하면 안의 ctx는 모두 끝난 워커다. 그 밖에는 ctx 뒤부터 다음 ctx 앞까지에 "끝남"이나 "취소"가 있으면 끝난 것으로 본다(괄호 메모는 아래 AP-82).
// "ctx_A, ctx_B 끝남"처럼 ctx 사이에 쉼표·공백만 있으면 뒤 ctx의 판정을 따른다.
// AP-82: ctx 뒤의 닫힌 괄호 메모는 그 ctx의 판정에 넣지 않는다. `ctx_A (… 시작) (이전 14개 끝남, …)`의 A는 살아 있다.
// `ctx_A (review) 끝남`, `ctx_A 회고 끝남`, `중단 ctx_A 2026-12-17 … 중지 끝남`처럼 괄호 밖에 끝남이 있으면 끝난 것이다.
// 괄호 안이 `끝남`이나 `취소` 하나뿐이면(`ctx_A (끝남)`) 끝난 것으로 본다.
// 몇몇 시험이 이 함수의 글을 잘라 쓰므로 도우미는 함수 안에 둔다.
function workerCtxs(field) {
  const ownNote = seg => {
    let s = seg, prev;
    do { prev = s; s = s.replace(/\(([^()]*)\)/g, (m, inner) => /^\s*(끝남|취소)\s*$/.test(inner) ? inner : ' '); } while (s !== prev);
    return s;
  };
  const text = String(field || '');
  const all = /^\s*없음/.test(text);
  const hits = [...text.matchAll(/ctx_[0-9a-f]+/g)];
  const out = hits.map((m, i) => {
    const seg = text.slice(m.index + m[0].length, i + 1 < hits.length ? hits[i + 1].index : text.length);
    return { ctx: m[0], seg, ended: all || /끝남|취소/.test(ownNote(seg)) };
  });
  for (let i = out.length - 2; i >= 0; i--) if (!out[i].ended && /^[\s,·와과및]*$/.test(out[i].seg)) out[i].ended = out[i + 1].ended;
  return out.map(({ ctx, ended }) => ({ ctx, ended }));
}

// Orca가 아는 워커 Dispatch 상태. 보고(worker_done)를 마친 워커는 succeeded/failed가 되지만 터미널은 열린 채 남을 수 있다.
// 터미널이 아직 있는 상태만 묻는다. 읽지 못하면 null을 돌려주고, 페이지는 예전처럼 아이콘을 그린다.
const WORKER_DONE = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'abandoned', 'stopped']);
// 응답을 Orca 호출에 묶지 않는다. 처음 한 번만 기다리고, 그 뒤에는 마지막 값을 돌려주며 20초가 지나면 뒤에서 새로 받는다.
let orcaWorkerCache = { at: 0, data: null, busy: null };
let freshWorkerGeneration = 0;
async function orcaWorkers() {
  const stale = Date.now() - orcaWorkerCache.at >= 20000;
  if (stale && !orcaWorkerCache.busy) orcaWorkerCache.busy = readOrcaWorkers().then(data => { orcaWorkerCache = { at: Date.now(), data, busy: null }; }, () => { orcaWorkerCache.busy = null; });
  if (!orcaWorkerCache.at && orcaWorkerCache.busy) await orcaWorkerCache.busy;
  return orcaWorkerCache.data;
}
// 캐시를 기다리지 않고 지금 읽는다. 읽으면 캐시도 바꾼다. 모두 실패하면 null(모름)이다 (AP-40, sweep의 PM 종료 판정).
async function freshOrcaWorkers(strict = false) {
  // 새 조회가 시작되면 이전 판정을 보류한다. 일반 조회는 재시작 근거가 될 수 없다.
  const generation = ++freshWorkerGeneration;
  orcaWorkerCache.restartVerified = false;
  const data = await readOrcaWorkers({ strict }).catch(() => null);
  if (generation !== freshWorkerGeneration) return strict ? null : data;
  if (data) orcaWorkerCache = { at: Date.now(), data, busy: null, restartVerified: strict === true && !data.queueIncomplete };
  return data;
}
async function readOrcaWorkers({ verifyTerminals = false, strict = false, allowed = () => true } = {}) {
  const states = ['active', 'reclaimable', 'retained', 'release_pending', 'release_unknown'];
  const rs = await Promise.all(states.map(st => allowed() && orca(['orchestration', 'worker-list', '--terminal-state', st, '--limit', '100', '--json'], 15000)));
  // dispatchId는 워커 명령줄의 ctx_... 값과 같다(brief --dispatch ctx_...). 일부 상태만 읽지 못하면 읽은 것만 쓰고, 모두 실패하면 null(모름)이다.
  const map = new Map();
  let okCount = 0;
  const strictHandles = new Set();
  for (const [pageIndex,r] of rs.entries()) {
    try {
      // Mac 리소스는 모든 상태에서 터미널 배정이 일치해야 한다. 공용 캐시는 기존 동작을 유지한다.
      if ((strict || verifyTerminals) && !r.ok) return null;
      const out = r.out.slice(r.out.indexOf('{'));
      const response = JSON.parse(out);
      const workers = response.result.workers;
      if (!r.ok || response.ok !== true || !Array.isArray(workers) || workers.length >= 100 ||
          response.result.scope?.source !== 'all' || response.result.page?.hasMore || response.result.partial === true ||
          workers.some(w => !w?.dispatchId || !w.state || map.has(w.dispatchId))) map.queueIncomplete = true;
      if (verifyTerminals && (response.ok === false || !Array.isArray(workers))) return null;
      if (strict) {
        const { scope, page } = response.result;
        if (response.ok !== true || !Array.isArray(workers) || workers.length >= 100 ||
            scope?.source !== 'all' || page?.limit !== 100 || page.total !== workers.length ||
            page.hasMore !== false) return null;
        for (const part of [response, response.result, scope, page]) {
          if (['total', 'totalCount', 'count'].some(k => k in part && part[k] !== workers.length) ||
              ['truncated', 'hasMore', 'partial'].some(k => k in part && part[k] !== false) ||
              ['complete', 'ok'].some(k => k in part && part[k] !== true) ||
              (part.nextCursor != null && part.nextCursor !== '')) return null;
        }
      }
      for (const w of workers || []) {
        if (strict && (typeof w?.dispatchId!=='string' || !/^ctx_[a-f0-9]{12}$/.test(w.dispatchId) || typeof w.state!=='string' || !w.state.trim() || map.has(w.dispatchId))) return null;
        // A closed legacy state cannot override contradictory display evidence.
        if (strict) {
          const handle = w.agentTerminalHandle ?? w.terminal;
          if (w.terminalState !== states[pageIndex] ||
              (w.resource && (w.resource.ownerDispatchId !== w.dispatchId || !handle || w.resource.terminalHandle !== handle)) ||
              (w.terminal !== undefined && w.terminal !== handle) ||
              (handle && strictHandles.has(handle)) ||
              ['taskId','dispatchId','runId'].some(k => w.projection && Object.hasOwn(w.projection,k) && w.projection[k] !== w[k]) ||
              (WORKER_DONE.has(w.state) && (w.terminalState === 'active' || w.dispatchStatus === 'dispatched' ||
                w.projection?.liveness?.verdict === 'live' || (w.workerState !== undefined && !WORKER_DONE.has(w.workerState))))) return null;
          if (handle) strictHandles.add(handle);
        }
        const prior = map.get(w.dispatchId);
        const terminal = w.terminal || '';
        if (verifyTerminals && prior && (prior.disputed || prior.terminal !== terminal)) {
          // 한 배정이 주장한 터미널을 모두 남겨 다른 배정의 단독 소유로 오인하지 않도록 한다.
          const disputed = prior.disputed || new Set([prior.terminal]);
          disputed.add(terminal);
          map.set(w.dispatchId, { disputed });
        } else {
          map.set(w.dispatchId, { done: WORKER_DONE.has(w.state), state: w.state, terminal });
        }
      }
      okCount += 1;
    } catch { if (strict || verifyTerminals) return null; }
  }
  if (okCount !== states.length) map.queueIncomplete = true;
  return okCount ? map : null;
}
const AGENT_EXES = new Set(Object.values(AGENTS).map(a => `${a}.exe`)); // 세션으로 세는 프로세스 이름

function psList() {
  // Windows 전용 수집기다. macOS에서는 별도로 로컬 Orca 연결을 확인한다.
  // 절대 경로의 PowerShell과 .NET만 쓰는 고정 스크립트로 읽는다. 잘못된 출력이면 null이다(AP-101, ps-list.js).
  if (process.platform !== 'win32') return Promise.resolve(null);
  return require('./ps-list').list({ spawn });
}

function cpuTotals() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { for (const v of Object.values(c.times)) total += v; idle += c.times.idle; }
  return { idle, total };
}

// 동시에 들어온 요청은 진행 중인 측정 하나를 같이 기다린다. 프로세스 목록과 CPU 표본이 겹쳐 읽히지 않는다.
let resourcesBusy = null;
let resourceOwner;
function resources(inventory) {
  if (inventory !== resourceOwner) {
    if (resourcesBusy) return resourcesBusy.then(() => resources(inventory));
    resourceOwner = inventory;
    lastResources = null;
  }
  const age = lastResources && Date.now() - lastResources.atMs;
  if (lastResources && age >= 0 && age < 5000) return Promise.resolve(lastResources);
  if (!resourcesBusy) resourcesBusy = measureResources(inventory).catch(() => {
    // 장부 읽기부터 측정까지 어느 단계에서 실패해도 경로나 오류 원문을 노출하지 않는다.
    lastSample = null;
    lastResources = null;
    const error = process.platform === 'darwin' ? 'Mac 프로세스 또는 Orca 터미널을 조회하지 못했습니다.' : '리소스를 조회하지 못했습니다.';
    return { error, sessions: [] };
  }).finally(() => { resourcesBusy = null; });
  return resourcesBusy;
}
async function measureResources(inventory) {
  const mac = process.platform === 'darwin';
  const list = mac ? [] : await psList();
  if (!list) return { error: process.platform === 'win32' ? '프로세스 목록을 읽지 못했습니다.' : '이 OS에서는 세션별 리소스를 아직 읽지 않습니다.', sessions: [] };
  const at = Date.now();
  const sys = cpuTotals();
  const cores = os.cpus().length;
  let systemCpu = null;
  if (lastSample && sys.total > lastSample.sys.total) {
    systemCpu = Math.round((1 - (sys.idle - lastSample.sys.idle) / (sys.total - lastSample.sys.total)) * 100);
  }
  const s = projectState();
  const byCtx = {};
  // 진행 중인 배정을 우선한다. Mac에서는 서로 다른 활성 작업 중 하나를 임의로 고르지 않는다.
  for (const p of s.projects) for (const t of allTasks(p)) {
    for (const { ctx, ended } of workerCtxs(t.worker)) {
      const prior = byCtx[ctx];
      if (!prior || prior.ended) {
        byCtx[ctx] = { task: t.id, title: t.title, project: p.name, ended };
      } else if (mac && !ended && (prior.task !== t.id || prior.project !== p.name)) {
        byCtx[ctx] = { conflict: true };
      }
    }
  }
  if (mac) {
    const result = await require('./macos-resources').collect({
      agents: AGENTS, orchestrator: orchestratorTerminal(),
      ...(inventory ? { live: inventory.live, workers: () => inventory.workers } :
        { orca: ORCA, workers: () => readOrcaWorkers({ verifyTerminals: true }) }),
      pms: pmTerminals(), byCtx, previous: lastSample, at, cores,
    });
    if (!result) throw new Error('Mac 리소스 수집 실패');
    lastSample = { at, sys, sample: result.sample };
    lastResources = { atMs: at, at: new Date(at).toISOString(), cores, systemCpu,
      totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMB: Math.round(os.freemem() / 1048576),
      sessions: result.sessions, warning: result.warning, others: [] };
    return lastResources;
  }
  const kids = new Map();
  for (const x of list) { if (!kids.has(x.p)) kids.set(x.p, []); kids.get(x.p).push(x); }
  const taskIds = new Map(); s.projects.forEach(p => allTasks(p).forEach(t => taskIds.set(t.id, { title: t.title, project: p.name })));
  const ow = inventory ? inventory.workers : list.some(x => String(x.l || '').includes('You are a worker started by Orca')) ? await orcaWorkers() : null;
  let orcaAgents = inventory?.tasks; // 장부에 없는 워커의 작업 번호를 Orca 탭 제목에서 찾을 때만 읽는다.
  const sessions = [];
  const owned = new Set(); // 세션에 속한 프로세스 id
  for (const x of list) {
    if (!AGENT_EXES.has(String(x.n || '').toLowerCase()) || !x.l) continue;
    let role = null, label = '', task = '', project = '', ctx = '', ledger = '', orcaDone = null;
    if (x.l.includes('You are the orchestrator. Read')) { role = 'orchestrator'; label = 'CoS'; }
    else if (x.l.includes('You are the PM for project')) {
      role = 'pm'; project = ((x.l.match(/You are the PM for project ([a-z0-9-]+)/) || [])[1]) || ''; label = `PM ${project}`;
    } else if (x.l.includes('You are a worker started by Orca')) {
      role = 'worker'; ctx = (x.l.match(/ctx_[0-9a-f]+/) || [])[0] || '';
      const o = ow && ow.get(ctx);
      orcaDone = o ? o.done : null;
      // ledger: ok(장부에 진행 중으로 적힘), ended(장부에 끝남으로 적힘, 작업 노드에 아이콘을 붙이지 않는다), missing(장부에 없음, 장부 갱신 필요)
      const hit = byCtx[ctx];
      if (hit && !hit.ended) { ledger = 'ok'; task = hit.task; project = hit.project; label = `${hit.task} ${hit.title}`; }
      else if (hit) { ledger = 'ended'; project = hit.project; label = `${hit.task} ${hit.title} (장부: 끝남)`; }
      else {
        ledger = 'missing';
        if (o && o.terminal) {
          if (!orcaAgents) orcaAgents = await agentTasks();
          const id = orcaAgents.get(o.terminal) || '';
          const t = taskIds.get(id);
          if (t) { task = id; project = t.project; }
        }
        label = `${task ? task + ' ' : ''}워커 ${ctx} (장부 갱신 필요)`;
      }
    }
    if (!role) continue;
    let cpu = 0, mem = 0, procs = 0;
    const stack = [x]; const seen = owned;
    while (stack.length) {
      const q = stack.pop(); if (seen.has(q.i)) continue; seen.add(q.i);
      cpu += q.c / 1e7; mem += q.w; procs += 1;
      (kids.get(q.i) || []).forEach(k => stack.push(k));
    }
    const model = String(x.n || '').toLowerCase() === 'claude.exe' ? claudeModelOf(x.i) : null;
    sessions.push({ pid: x.i, role, label, task, project, ctx, ledger, orcaDone, model, cpuRaw: cpu, cpuSec: Math.round(cpu), memMB: Math.round(mem / 1048576), procs, cpuPct: null });
  }
  let others = [];
  if (lastSample) {
    const dt = (at - lastSample.at) / 1000;
    for (const ses of sessions) {
      const before = lastSample.cpu[ses.pid];
      if (before != null && dt > 0) ses.cpuPct = Math.max(0, Math.round((ses.cpuRaw - before) / dt / cores * 100));
    }
    // 세션 밖에서 CPU를 많이 쓰는 프로그램을 이름별로 모은다.
    const agg = {};
    for (const x of list) {
      if (owned.has(x.i) || lastSample.all[x.i] == null) continue;
      const d = x.c / 1e7 - lastSample.all[x.i];
      if (d > 0) agg[x.n] = (agg[x.n] || 0) + d;
    }
    others = Object.entries(agg).map(([name, d]) => ({ name, cpuPct: Math.round(d / dt / cores * 100) }))
      .filter(x => x.cpuPct >= 1).sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 6);
  }
  lastSample = { at, sys, cpu: Object.fromEntries(sessions.map(x => [x.pid, x.cpuRaw])), all: Object.fromEntries(list.map(x => [x.i, x.c / 1e7])) };
  sessions.sort((a, b) => (b.cpuPct || 0) - (a.cpuPct || 0) || b.memMB - a.memMB);
  lastResources = { atMs: at, at: new Date(at).toISOString(), cores, systemCpu,
    totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMB: Math.round(os.freemem() / 1048576), sessions, others };
  return lastResources;
}

// ---- 구조: 규칙 파일의 절과 상태 폴더의 현재 크기 ----
function ruleFile(rel) {
  const full = path.join(ROOT, rel);
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  const heads = [];
  lines.forEach((l, i) => { const m = l.match(/^##\s+(.+)$/); if (m) heads.push({ title: m[1].trim(), at: i }); });
  return {
    file: rel, lines: lines.length, mtime: fs.statSync(full).mtimeMs,
    sections: heads.map((h, i) => {
      const body = lines.slice(h.at + 1, i + 1 < heads.length ? heads[i + 1].at : lines.length);
      return { title: h.title, lines: body.filter(x => x.trim()).length, rules: body.filter(x => /^(-|\d+\.)\s/.test(x)).length };
    }),
  };
}
function folderInfo(rel) {
  const full = path.join(ROOT, rel);
  try {
    const st = fs.statSync(full);
    if (st.isFile()) return { path: rel, count: 1, mtime: st.mtimeMs };
    let count = 0, mtime = 0;
    for (const e of fs.readdirSync(full, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      count += 1;
      try { mtime = Math.max(mtime, fs.statSync(path.join(full, e.name)).mtimeMs); } catch { /* 방금 지워진 파일 */ }
    }
    return { path: rel, count, mtime: mtime || null };
  } catch { return { path: rel, count: 0, mtime: null }; }
}
function playbookNames() {
  const dir = path.join(ROOT, 'harness', 'skills');
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-z0-9][a-z0-9_-]*\.md$/.test(entry.name))
      .map(entry => entry.name).sort();
  } catch { return []; }
}
function structure() {
  const safe = f => { try { return f(); } catch { return null; } };
  const state = ['projects.md', 'ledger', 'handover', 'decisions', 'runs', 'reports', 'worktrees'].map(folderInfo);
  if (!safe(() => fs.lstatSync(path.join(ROOT, 'harness')).isDirectory())) {
    return { skills: [], rules: [], stages: [], repos: { path: 'harness/repos', count: 0, mtime: null, names: [] }, state };
  }
  return {
    skills: playbookNames(),
    rules: ['orchestrator', 'pm', 'worker'].map(r => safe(() => ({ role: r, ...ruleFile(`harness/${r}.md`) }))).filter(Boolean),
    stages: readDir('harness/stages').filter(f => f.endsWith('.md')).sort().map(f => safe(() => ({ name: f.slice(0, -3), lines: ruleFile(`harness/stages/${f}`).lines }))).filter(Boolean),
    repos: { ...folderInfo('harness/repos'), names: readDir('harness/repos').filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort() },
    state,
  };
}

// 쓰기 요청 확인 (AP-40, 개발 기준 7절 2번, 보안 기준 2절 3·4번): X-Decision-Page 머리글과 같은 출처를 보고, 본문을 Buffer로 모아 한 번에 UTF-8로 읽는다.
// 조각마다 글자로 바꾸면 조각 경계에 걸친 한글이 깨진다. maxChars는 글자 수 상한이다. 반환: [0, body] 또는 [상태 코드, 오류].
// 모든 쓰기 API가 이 함수를 쓴다(AP-51). 본문은 JSON 객체여야 한다. 배열, 문자열, 숫자, null은 400이다. 빈 본문은 {}로 읽는다.
// ---- 자동 재시작 (AP-66, D263) ----
// 실행 중인 폴더 HEAD에서 서버가 불러온 파일의 커밋이 바뀌고(또는 config.json이 바뀌고), 커밋하지 않은 변경이 없고,
// restartSafety()가 30초 간격으로 두 번 안전이라고 하면 restart.js를 띄우고 종료한다. git 상태는 바꾸지 않는다.
// 주기: restart.js의 autoInterval(). 실제 폴더에서만 기본 10초로 켠다. 서버 사본은 AUTO_RESTART_MS를 주어야 켠다.
const restartHelp = require('./restart');
const AUTO_MS = LOCAL ? 0 : restartHelp.autoInterval({ env: process.env, dataRoot: ROOT, watchRoot: versionMod.watchRoot(), ...restartHelp.gitDirs(versionMod.watchRoot()) });
const AUTO_CONFIRM_MS = Number(process.env.AUTO_RESTART_CONFIRM_MS || 30000);
const WRITE_QUIET_MS = 2 * 60000, PAGE_QUIET_MS = 60000; // 대기 카드 기준(1시간)은 restart.js의 WAIT_CARD_MS
const auto = { state: 'idle', reasons: [], since: 0, safeSince: 0, going: false, checkedAt: null };
let pageEditingAt = 0, pageWriteAt = 0;
const shortHash = h => String(h || '').slice(0, 7);
const autoMode = disk => (disk && disk.autoRestart === 'off' ? 'off' : 'on'); // config.json에 값이 없으면 켬(결정 2번)
// 서버 내부 작업. 페이지의 "지금 재시작해도 되는가"(AP-67)와 자동 재시작이 같은 값을 쓴다.
function serverJobs() {
  let collect = false; try { collect = collectState(true).running || collectStarting; } catch { collect = null; }
  return { sync: syncing, shutdown: shutdown.running, team: teamModule.blocked(ROOT), digest: !!digestRun, tidy: tidyBusy, collect, prs: watching.size > 0 };
}
// 최근 2분 안에 바뀐 장부·보고서·결정 파일이 있는가. 폴더를 읽지 못하면 null(모름).
function recentlyWritten(now) {
  const fresh = p => { try { return now - fs.statSync(p).mtimeMs < WRITE_QUIET_MS; } catch (e) { if (e.code === "ENOENT") return false; throw e; } };
  const inDir = (dir, re) => { try { return fs.readdirSync(path.join(ROOT, dir)).some(f => re.test(f) && fresh(path.join(ROOT, dir, f))); } catch (e) { return e.code === 'ENOENT' ? false : null; } };
  const ledger = inDir('ledger', /\.md$/);
  let reports = false;
  try { reports = fs.readdirSync(path.join(ROOT, 'runs')).some(t => TASK_RE.test(t) && fresh(path.join(ROOT, 'runs', t, 'report.md'))); } catch (e) { reports = e.code === 'ENOENT' ? false : null; }
  return { taskWrite: ledger === null || reports === null ? null : ledger || reports, decisionWrite: inDir('decisions', /\.md$/) };
}
// fresh: 마지막 확인에서만 Orca를 새로 읽는다. 기다리는 동안은 캐시(최대 20초 전)를 쓴다.
async function autoSnapshot(now, fresh) {
  const workers = fresh ? await freshOrcaWorkers(true) : await orcaWorkers();
  let incomplete = false;
  const s = state(null, () => { incomplete = true; });
  const jobs = serverJobs();
  const snap = restartSnapshot(s.projects, s.decisions, workers, jobs, now);
  // 아직 작업 목록에 없는 배정도 포함한다. 조회 실패와 빈 목록을 구분한다.
  if (!workers || workers.queueIncomplete) snap.workers = null;
  else snap.workers = [...workers.values()].filter(w => !w.done).length;
  if (incomplete || Object.values(jobs).some(v => v == null)) throw Error('작업 상태 확인 실패');
  return { ...snap, ...recentlyWritten(now), editing: now - pageEditingAt < PAGE_QUIET_MS, recentRequest: now - pageWriteAt < PAGE_QUIET_MS, syncPaused: syncSvc.paused() };
}
const readFailed = () => restartHelp.readJson(restartHelp.file(ROOT, 'failed'));
function setAuto(state, reasons, now) {
  auto.state = state; auto.reasons = reasons; auto.checkedAt = new Date(now).toISOString();
  if (state === 'idle' || state === 'off') auto.since = 0, auto.safeSince = 0;
  else if (!auto.since) auto.since = now;
  if (state !== 'confirming') auto.safeSince = 0;
}
// 직전 확인이 끝나기 전에 다음 주기가 같은 재시작을 준비하지 않게 한다.
async function autoRestartTick() {
  if (LOCAL || auto.going || auto.checking) return;
  auto.checking = true;
  try { await checkAutoRestart(); }
  finally { auto.checking = false; auto.deciding = false; }
}
async function checkAutoRestart() {
  if (autoMode(diskNow()) === 'off') return setAuto('off', [], Date.now());
  // AP-135: git이 답하지 않으면 재시작하지 않는다. 옛 값으로 "재시작 필요 없음"이나 "안전"이라고 판정하지 않는다.
  let disk;
  try { disk = await diskFresh(); } catch { return setAuto('waiting', ['git이 답하지 않아 상태를 확인하지 못함'], Date.now()); }
  const now = Date.now();
  if (autoMode(disk) === 'off') return setAuto('off', [], now);
  if (RUNNING.git && !disk.head) return setAuto('waiting', ['Git 상태 모름'], now);
  // AP-97: 다른 브랜치, origin/main보다 뒤, 오래된 index.lock. 이 상태에서는 HEAD가 그대로라 재시작이 필요 없다고 판정되므로 그 앞에서 본다.
  const coWarn = checkoutWarnings(disk);
  if (coWarn.length) return setAuto('waiting', coWarn.map(w => w.text), now);
  if (!disk.restart) return setAuto('idle', [], now);
  auto.deciding = true; // 여기부터 재시작을 준비한다. 업데이트 버튼은 이 구간에서만 막힌다(updater.busy).
  if (!RUNNING.git || !disk.git) return setAuto('manual', ['git 기록이 없는 사본이라 자동으로 재시작하지 않습니다.'], now);
  if (restartHelp.failedBefore(readFailed(), disk.head, disk.configHash)) return setAuto('failed', [`이 커밋(${shortHash(disk.head)})은 켜지지 않아 되돌렸습니다. 고친 커밋을 기다립니다.`], now);
  const reasons = [];
  if (disk.configHash === 'missing' || disk.invalidConfig || disk.codeUnknown) reasons.push('설정이나 변경 파일 확인 실패');
  if (disk.dirty === null) reasons.push('커밋하지 않은 변경 상태 모름');
  else if (disk.dirty.length) reasons.push(`커밋하지 않은 변경 ${disk.dirty.length}개 (${disk.dirty.slice(0, 3).join(', ')}${disk.dirty.length > 3 ? ' 등' : ''})`);
  if (disk.gitOp === null) reasons.push('git 작업 상태 모름');
  else if (disk.gitOp) reasons.push(`git ${disk.gitOp} 진행 중`);
  if (reasons.length) return setAuto('waiting', reasons, now); // 커밋하지 않은 변경이 있으면 Orca를 읽지 않는다.
  const confirm = auto.state === 'confirming' && auto.safeSince && now - auto.safeSince >= AUTO_CONFIRM_MS;
  let safety;
  try { safety = restartMod.restartSafety(await autoSnapshot(now, confirm)); }
  catch { return setAuto('waiting', ['재시작 조건 확인 실패'], now); }
  reasons.push(...safety.reasons);
  if (reasons.length) return setAuto('waiting', reasons, now);
  if (auto.state !== 'confirming' || !auto.safeSince) { setAuto('confirming', [], now); auto.safeSince = now; return; }
  if (now - auto.safeSince < AUTO_CONFIRM_MS) return;
  if (confirm && !auto.going) await doAutoRestart(disk, now);
}
// 재시작 직전에 메모리 상태를 남긴다. 새 서버가 30분 안에 읽는다.
function saveServerState() {
  restartHelp.writeJson(restartHelp.file(ROOT, 'state'), { savedAt: new Date().toISOString(), lastSweepKey,
    digestState: { askedAt: digestState.askedAt, askedFor: digestState.askedFor }, lifecycleSentAt: lifecycle.sentAt });
}
function loadServerState() {
  const st = restartHelp.takeState(ROOT);
  if (!st) return;
  if (typeof st.lastSweepKey === 'string') lastSweepKey = st.lastSweepKey;
  if (st.digestState && Number.isFinite(st.digestState.askedAt)) { digestState.askedAt = st.digestState.askedAt; digestState.askedFor = String(st.digestState.askedFor || ''); }
  if (typeof st.lifecycleSentAt === 'string') lifecycle.sentAt = st.lifecycleSentAt;
  console.log('자동 재시작: 이전 서버의 상태를 이어받았습니다.');
}
// restart.js가 남긴 결과를 reports/<날짜>.jsonl에 한 줄로 옮긴다.
function logLastRestart() {
  const p = restartHelp.file(ROOT, 'last');
  const last = restartHelp.readJson(p);
  if (!last) return;
  const at = Number.isFinite(Date.parse(last.at)) ? new Date(last.at) : new Date();
  try { appendMissing(`reports/${dayOf(at)}.jsonl`, [JSON.stringify({ t: at.toISOString(), kind: 'restart', id: `restart-${String(last.id || '').slice(0, 40)}`, from: shortHash(last.from), to: shortHash(last.to), result: String(last.result || '').slice(0, 20) })]); } catch (e) { console.error('재시작 기록 실패:', e.message); }
  restartHelp.remove(p);
}
// 실패 기록을 CoS에 한 번 알린다. 되돌린 서버(또는 도우미가 응답하지 않아 그대로 남은 서버)가 보낸다.
async function notifyRestartFailed() {
  const p = restartHelp.file(ROOT, 'failed');
  const f = restartHelp.readJson(p);
  if (!f || f.notified || !NOTIFY) return;
  const orch = orchestratorTerminal();
  if (!orch) return; // CoS가 꺼져 있으면 tell이 실패하고 1분 뒤 다시 시도한다.
  const sent = await tell(orch, 'Page server auto-restart failed', `Page server auto-restart failed: commit ${shortHash(f.commit)} did not start${f.prev ? `; running ${shortHash(f.prev)} again` : ''}. Read ${p} and give the fix to the ai-team-platform PM.`);
  if (sent.sent) { f.notified = true; restartHelp.writeJson(p, f); }
}
async function doAutoRestart(disk, now) {
  auto.going = true;
  const fail = msg => { auto.going = false; setAuto('waiting', [msg], Date.now()); console.error(`자동 재시작: ${msg}`); };
  try {
    const codeRoot = versionMod.watchRoot();
    // 이미 이전 버전 폴더에서 실행 중이면(되돌린 서버) 그 폴더가 이전 버전이다.
    let prevDir = path.resolve(versionMod.CODE_DIR);
    if (prevDir.toLowerCase() === path.resolve(codeRoot).toLowerCase()) {
      const a = await restartHelp.archivePrev(codeRoot, RUNNING.head);
      if (!a.ok) return fail(`이전 버전 폴더를 만들지 못했습니다. ${a.reason || ''}`.trim());
      prevDir = a.dir;
      // AP-135: 폴더를 만드는 동안 요청을 계속 받았다. 그사이 저장, 새 워커, 새 커밋이 생겼는지 새 값으로 다시 본다.
      const again = await diskFresh();
      if (again.head !== disk.head || again.configHash !== disk.configHash || !again.restart || autoMode(again) === 'off' || !again.dirty || again.dirty.length || again.gitOp !== '' || checkoutWarnings(again).length)
        return fail('재시작을 준비하는 동안 코드나 설정이 바뀌어 다시 확인합니다.');
      const safety = restartMod.restartSafety(await autoSnapshot(Date.now(), true));
      if (!safety.safe) return fail(safety.reasons.join(' · '));
    }
    saveServerState();
    const env = {};
    for (const k of restartHelp.PASS_ENV) if (process.env[k]) env[k] = process.env[k];
    const req = { id: `${Date.now().toString(36)}-${process.pid}`, at: new Date(now).toISOString(), from: RUNNING.head, to: disk.head, configHash: disk.configHash,
      port: PORT, root: ROOT, codeRoot, prevDir, oldTerm: SELF, serverPid: process.pid, env };
    const reqFile = restartHelp.file(ROOT, 'request');
    restartHelp.writeJson(reqFile, req);
    restartHelp.remove(restartHelp.file(ROOT, 'status'));
    const child = spawn(process.execPath, [path.join(codeRoot, 'platform', 'restart.js'), reqFile], { cwd: codeRoot, detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    child.on('error', () => {});
    child.unref();
    let acked = false;
    for (let i = 0; i < 30 && !acked; i++) { await new Promise(r => setTimeout(r, 500)); const st = restartHelp.readJson(restartHelp.file(ROOT, 'status')); acked = !!(st && st.id === req.id); }
    if (!acked) {
      try { child.kill(); } catch { /* 이미 끝났다. */ }
      restartHelp.remove(restartHelp.file(ROOT, 'state'));
      restartHelp.writeJson(restartHelp.file(ROOT, 'failed'), { at: new Date().toISOString(), commit: disk.head, configHash: disk.configHash, prev: '', reason: '재시작 도우미(restart.js)가 15초 안에 응답하지 않았습니다. 서버는 그대로 실행 중입니다.', output: '', prevFailed: false, notified: false });
      notifyRestartFailed().catch(() => {});
      return fail('재시작 도우미가 응답하지 않았습니다.');
    }
    console.log(`자동 재시작: ${shortHash(RUNNING.head)} → ${shortHash(disk.head)}. 서버를 종료합니다.`);
    pageServer.close();
    setTimeout(() => process.exit(0), 300);
  } catch (e) { fail(`재시작 준비 중 오류: ${e.message}`); }
}
// 페이지가 보이는 자동 재시작 상태. /api/version에 넣는다.
function autoRestartView(disk) {
  const f = readFailed();
  // HEAD가 실패한 커밋에서 벗어나면 배너를 내린다. 기록은 남는다(같은 커밋으로 돌아오면 다시 시도하지 않는다).
  const show = f && !f.dismissed && (f.prevFailed || (!!disk && disk.head === f.commit && f.commit !== RUNNING.head));
  return { mode: autoMode(disk), state: auto.state, reasons: auto.reasons, since: auto.since ? new Date(auto.since).toISOString() : null,
    waitCard: restartHelp.waitCardDue(auto.state, auto.since, Date.now()),
    failed: show ? { at: f.at, commit: shortHash(f.commit), prev: shortHash(f.prev), reason: String(f.reason || '').slice(0, 300), prevFailed: !!f.prevFailed,
      reset: updateMod.resetHint(updater.lastUpdate(), f.commit, versionMod.watchRoot()) } : null }; // AP-94 7-A: 업데이트 버튼으로 바꾼 커밋이면 되돌리는 명령
}
// ---- 새 버전 알림과 업데이트 (AP-94, D307 1번) ----
// 확인: 서버를 켜고 20초 뒤, 그 뒤 6시간마다, 설정의 "지금 확인". 업데이트: 화면에 보인 커밋으로만 fast-forward하고, 새 서버는 자동 재시작이 켠다.
const updateMod = require('./update');
const updater = updateMod.createUpdater({
  enabled: installation && RUNNING.git, root: () => versionMod.watchRoot(), dataRoot: ROOT,
  safety: async fresh => manualSafety(fresh),
  failed: () => readFailed(), busy: () => auto.going || !!auto.deciding,
});
function setUpdateCheck(mode) {
  const p = path.join(versionMod.watchRoot(), 'platform', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return [409, { error: 'config.json을 읽지 못했습니다. 파일을 직접 확인하세요.' }]; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [409, { error: 'config.json 형식이 틀립니다.' }];
  cfg.updateCheck = mode;
  const tmp = `${p}.tmp`; fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, p);
  return [200, updater.status()];
}
// POST /api/update. action: check(지금 확인), seen(팝업을 본 버전), on/off(확인 켜기·끄기), apply(업데이트, commit 필요).
async function updateAction(body,authorize) {
  const a = body.action;
  if (a === 'check') return [200, await updater.check()];
  if (a === 'seen') return updater.markSeen(body.version);
  if (a === 'on' || a === 'off') return setUpdateCheck(a);
  if (a === 'apply') {
    const service=backupService, commit=body.commit;
    return beforeUpdate(service, async finish=>{
      const out = await updater.apply(commit,(root,target)=>
        root===ROOT && target===commit && body.commit===commit && service===backupService && finish());
      diskFresh().catch(() => {});
      return out;
    },authorize);
  }
  return [400, { error: 'action이 틀립니다.' }];
}
// 설정 > 버전과 재시작의 켜기/끄기. 실제 폴더의 platform/config.json의 autoRestart만 바꾼다. 이 값은 재시작 판정에서 빠진다.
function setAutoRestart(body) {
  const mode = body && body.mode;
  if (mode !== 'on' && mode !== 'off') return [400, { error: 'mode는 on 또는 off입니다.' }];
  const p = path.join(versionMod.watchRoot(), 'platform', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return [409, { error: 'config.json을 읽지 못했습니다. 파일을 직접 확인하세요.' }]; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [409, { error: 'config.json 형식이 틀립니다.' }];
  cfg.autoRestart = mode;
  const tmp = `${p}.tmp`; fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, p);
  return [200, { ok: true, mode }];
}
function dismissRestartFailed() {
  const p = restartHelp.file(ROOT, 'failed');
  const f = restartHelp.readJson(p);
  if (f) { f.dismissed = true; restartHelp.writeJson(p, f); } // 실패 기록은 남긴다. 같은 커밋으로 다시 시도하지 않는 데 쓴다.
  return [200, { ok: true }];
}

// ---- 화면 확인 카드 (AP-66 4절) ----
// 장부의 `- 화면 확인: <볼 것> (커밋 <해시>)` 줄을 모은다. 실행 중인 커밋에 들어간 줄만 보인다.
// 자동 재시작이 꺼져 있으면 디스크 HEAD에만 들어간 줄도 "먼저 서버를 재시작하세요"와 함께 보인다.
// 두 커밋의 관계는 바뀌지 않으므로 답(0, 1)은 계속 쓴다. 그 밖의 실패(없는 커밋 등)는 1분, 시간 초과는 10초 뒤에 다시 묻는다.
const ancestorCache = new Map(); // key → { v: true|false|null, until, busy }. null은 아직 모름이다.
function askAncestor(commit, head) {
  const key = `${commit}:${head}`;
  let c = ancestorCache.get(key);
  if (!c) {
    if (ancestorCache.size > 500) ancestorCache.clear();
    ancestorCache.set(key, c = { v: null, until: 0, busy: null });
  }
  if (!c.busy && Date.now() >= c.until) {
    c.busy = runChild.readGit(versionMod.watchRoot(), ['merge-base', '--is-ancestor', commit, head])
      .then(r => { c.v = r.status === 0; c.until = r.status === 0 || r.status === 1 ? Infinity : Date.now() + 60000; },
        () => { c.v = null; c.until = Date.now() + 10000; })
      .then(() => { c.busy = null; });
  }
  return c;
}
// AP-135: 기다리지 않는다. 모르면 null이고, 뒤에서 읽은 값을 다음 요청이 받는다.
function isAncestor(commit, head) { return head ? askAncestor(commit, head).v : false; }
function screenChecks(projects) {
  const disk = diskNow();
  const off = autoMode(disk) === 'off';
  const items = [];
  let unknown = 0; // 실행 중인 커밋에 들어갔는지 아직 모르는 줄
  for (const p of projects || []) {
    if (!NAME_RE.test(p.name || '')) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(ROOT, 'ledger', `${p.name}.md`), 'utf8'); } catch { continue; }
    for (const l of restartHelp.screenLines(text)) {
      if (doneTexts(l.task).has(`화면 확인: ${l.what}`)) continue;
      const live = isAncestor(l.commit, RUNNING.head);
      if (live === null) { unknown++; continue; }
      const onDisk = !live && off && isAncestor(l.commit, disk.head);
      if (onDisk === null) { unknown++; continue; }
      if (live || onDisk) items.push({ project: p.name, task: l.task, what: l.what, commit: shortHash(l.commit), live });
      if (items.length >= 50) break;
    }
  }
  return { items, restartFirst: items.some(x => !x.live), unknown };
}
// 완료 한 번으로 각 작업의 user-done.md에 한 줄씩 쓰고 각 PM에 알린다(지금의 User done 규칙).
async function screenChecksDone() {
  // AP-135: 모르는 줄을 빼고 처리하지 않는다. 읽는 중인 확인을 기다리고, 그래도 모르면 거절한다.
  let checks = screenChecks(state().projects);
  if (checks.unknown) {
    await Promise.all([...ancestorCache.values()].map(c => c.busy));
    checks = screenChecks(state().projects);
  }
  if (checks.unknown) return [503, { error: 'git이 답하지 않아 화면 확인 목록을 읽지 못했습니다. 잠시 뒤 다시 누르세요.' }];
  const list = checks.items.filter(x => x.live);
  if (!list.length) return [409, { error: '확인할 화면이 없습니다. PM이 이미 지웠을 수 있습니다.' }];
  const results = [];
  for (const x of list) {
    const dir = path.join(ROOT, 'runs', x.task);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'user-done.md');
    fs.appendFileSync(file, `- ${now()} | 화면 확인: ${x.what.replace(/\|/g, '/')}\n`, 'utf8');
    const terminal = pmTerminals()[x.project];
    let notify;
    if (!NOTIFY) notify = { sent: false, reason: '알림이 꺼져 있습니다.' };
    else if (!terminal || lifecycle.pms[x.project] !== 'live') notify = { sent: false, reason: 'PM이 꺼져 있습니다. 자동 점검이 PM을 다시 시작하게 합니다.' };
    else notify = await tell(terminal, `User done for ${x.task}`, `User done for ${x.task}. Read ${file} and follow the User done rule in pm.md.`);
    results.push({ task: x.task, notify });
  }
  return [200, { ok: true, results }];
}

async function readWriteBody(req, maxChars, { uniqueKeys = false } = {}) {
  const maxBytes = maxChars * 4; // UTF-8 한 글자는 4바이트를 넘지 않는다. 글자 수는 읽은 뒤 다시 센다.
  const origin = req.headers.origin;
  if (req.headers['x-decision-page'] !== '1' || (origin && !HOSTS.has(origin.replace(/^https?:\/\//, '')))) return [403, { error: 'forbidden' }];
  const parts = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) return [413, { error: '너무 깁니다.' }]; parts.push(chunk); }
  let raw;
  try { raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)); }
  catch { return [400,{error:'UTF-8 형식이 틀립니다.'}]; }
  if (raw.length > maxChars) return [413, { error: '너무 깁니다.' }];
  let body; try { body = JSON.parse(raw || '{}'); } catch { return [400, { error: 'JSON 형식이 틀립니다.' }]; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [400, { error: 'JSON 형식이 틀립니다.' }];
  // Settings writes may arrive directly or in a managed data envelope.
  if ((uniqueKeys || body.route==='settings/tabs') &&
      !tabSettings.uniqueKeys(raw,body)) return [400,{error:'중복된 설정 키가 있습니다.'}];
  return [0, body];
}
function send(res, code, obj, invalidate, decisions) {
  // Keep the full response byte-for-byte while avoiding a second large UTF-16 string.
  const encode=()=>{
    if(!decisions || !res.socket) return JSON.stringify(obj);
    const {projects,decisions:rows,...rest}=obj;
    return [Buffer.from('{"projects":'+JSON.stringify(projects)+',"decisions":'),
      decisions,Buffer.from(','+JSON.stringify(rest).slice(1))];
  };
  let data = encode();
  // 한 번에 적어도 한 수치를 지운다. 다시 인코딩한 응답도 헤더 전 검증한다.
  while (invalidate?.()) data = encode();
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  if(Array.isArray(data)){
    res.write(data[0]);
    res.write(data[1]);
    return res.end(data[2]);
  }
  res.end(data);
}

const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

// Queue, history and lead calculations still need the original assignments.
function publicProjects(projects) {
  const projectTask = ({ worker, lead, ...task }) => task;
  return projects.map(p => ({
    ...p, tasks: p.tasks.map(projectTask), doneArchived: p.doneArchived.map(projectTask),
  }));
}

const display = LOCAL ? read => read(null) : require('./terminal-display').createDisplay({ root: ROOT, orca, workerCtxs, stopReason });

const beforeUpdate=stateAPI.updateGate();
let backupService, updateOwner, backupSpace;
function configureBackup(options){
  if(LOCAL || ROOT!==path.resolve(__dirname,'..') || backupService) throw Error('forbidden');
  const service=require('./backup').createBackupService({...options,root:ROOT});
  backupService=stateAPI.protectedBackup({...service,backup(...args){
    if(!teamModule.blocked(ROOT)) recoverPublications();
    return service.backup(...args);
  }},options.vault);
  // Only an already held exclusive grant may be supplied by the trusted configurator.
  updateOwner=options.updateOwner;
  backupSpace=options.workspaceId;
  return backupService;
}
const notices=stateAPI.notices(ROOT);
const source=()=>require('./terminal-display').books(ROOT);
const activity=stateAPI.collector({
  enabled:!LOCAL && process.env.STATE_COLLECTION!=='off',
  source:()=>!teamModule.blocked(ROOT) && source(),
  async sample(allowed=()=>!teamModule.blocked(ROOT)){
    const inventory={};
    const [result,workers]=await Promise.all([
      display(snapshot=>projectState(snapshot),allowed,inventory),readOrcaWorkers({strict:true,allowed})
    ]);
    return {...result,workers,inventory:{...inventory,workers}};
  }
});
async function readSnapshot(){
  if(teamModule.blocked(ROOT)) throw Error('blocked');
  const key=source(), [registry,ledgers]=JSON.parse(key);
  const s=stateWithProgress({registry,ledgers},true,true);
  if(s.dependencies.failures.length || source()!==key || teamModule.blocked(ROOT)) throw Error('incomplete');
  return stateAPI.projectSnapshot(s,[ROOT,localPrefix,key]);
}
let queries;
function workspaceQueries(){
  return queries??=require('./workspace-queries').createQueries({
    root:ROOT,readSnapshot,sqlite:!LOCAL && process.env.WORKSPACE_SQLITE==='1'
  });
}
function summarize({last,sections,...d},revisions){
  if(['open','question','draft'].includes(d.status)){
    // Match the parsed source before the filename id and archive flag are added.
    return {...d,sections,expected:revisions.get(d.id)};
  }
  return {...d,sections:{'질문':(sections['질문']||'').split(/\r?\n/)[0]}};
}

async function teamActivity(project) {
  const reg=teamModule.registry(ROOT);
  if(!reg.rows.has(project)) return null;
  const books=new Map();
  for(const name of reg.rows.keys()){
    const book=guides.snapshot(ROOT,'ledger/'+name+'.md');
    if(book.text===null) return null;
    books.set(name,book);
  }
  const workerMap=await freshOrcaWorkers(true);
  const out={design:[],dev:[],security:[],checks:{design:[],dev:[],security:[]}};
  const keys={디자인:'design',개발:'dev',보안:'security'};
  const seen=new Set();
  let unknown=!workerMap || guides.snapshot(ROOT,'projects.md').key!==reg.table.key;
  // Recheck every registered source across the asynchronous inventory read.
  for(const [name,book] of books){
    if(guides.snapshot(ROOT,book.rel).key!==book.key) unknown=true;
    const tasks=parseLedger(book.text);
    let headers=0, leads=0, workers=0;
    for(const {line,assignment} of ledgerLines(book.text)){
      if(!line.trim()) continue;
      if(/^\s*##(?:\s|$)/.test(line)) headers++;
      if(/^- 팀장:\s*\S/.test(line)) { leads++; continue; }
      if(/^- 워커:\s*\S/.test(line)) { workers++; continue; }
      // 해제 시에는 PR 표시와 별개로 불확실한 배정도 계속 차단한다.
      const bare=line.replace(/^[^\p{L}\p{N}]+/u,'');
      if(assignment || /^팀(?:$|[\s:：])/.test(bare) ||
         /(?:디자인|개발|보안)[^\p{L}\p{N}]*ctx_/u.test(line) ||
         /^\s*(?:[·,>*+-]\s*)?(?:디자인|개발|보안)\s+.*ctx_/.test(line) ||
         (!/^- [^:]+:/.test(line) && /ctx_/.test(line))) unknown=true;
    }
    if(!tasks.length || new Set(tasks.map(t=>t.id)).size!==tasks.length ||
       headers!==tasks.length || leads!==tasks.filter(t=>t.lead).length ||
       workers!==tasks.filter(t=>t.worker).length) unknown=true;
    for(const t of tasks){
      if(name===project) for(const c of t.checks) out.checks[keys[c.role]].push({task:t.id,kind:c.kind,state:c.state});
      for(const field of ['worker','lead']){
        const value=t[field];
        if(!value || value==='없음') continue;
        const syntax=field==='worker' ? /^()(ctx_[a-f0-9]{12})(?:\s+(끝남|취소))?$/ :
          /^(디자인|개발|보안)\s+(ctx_[a-f0-9]{12})(?:\s+(끝남|취소))?$/;
        for(const entry of value.split(/[,·]/)){
          const parsed=syntax.exec(entry.trim());
          if(!parsed){unknown=true;continue;}
          const [,role,ctx,ended]=parsed;
          if(seen.has(ctx)) unknown=true;
          seen.add(ctx);
          if(name!==project || field!=='lead') continue;
          const worker=workerMap?.get(ctx);
          if((!ended && !worker) || (ended && worker && !worker.done)) unknown=true;
          else if(!ended && !worker.done) out[keys[role]].push(t.id);
        }
      }
    }
  }
  if(unknown) out.design=out.dev=out.security=null;
  return out;
}
const teamModule=require('./project-team');
const team=teamModule.create({root:ROOT,activity:teamActivity});

const manager=!LOCAL && ROOT===path.resolve(__dirname,'..') ? require('./workspace-session').create(internal,send) : null;
async function internal(call,authorize) {
  if(!require('./workspace-session').allowed(call,LOCAL)) throw Error('forbidden');
  const {method,route,query,body}=call;
  const host='127.0.0.1:'+PORT;
  const search=new URLSearchParams(query).toString();
  const req={method,authorize,url:localPrefix+'/api/'+route+(search?'?'+search:''),
    headers:{host,origin:'http://'+host,'x-decision-page':'1','content-type':'application/json','sec-fetch-site':'same-origin'},
    async *[Symbol.asyncIterator]() { if(body) yield Buffer.from(JSON.stringify(body)); }};
  let code,value;
  await handlePage(req,{setHeader(){},writeHead(c){code=c;},end(data){value=JSON.parse(data);}});
  if(!code) throw Error('incomplete');
  const result={code,value};
  if(code===200 && req.validateRead) Object.defineProperty(result,'validateRead',{value:req.validateRead});
  return result;
}
async function handlePage(req,res,retryRead=true) {
  try {
    if (!HOSTS.has(req.headers.host || '')) return send(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.headers.origin && req.headers.origin!=='http://'+req.headers.host && url.pathname.endsWith('/api/state'))
      return send(res,403,{error:'forbidden'});
    if(req.method==='POST' && !url.pathname.startsWith('/api/workspaces/') && url.pathname!=='/api/page/editing'){
      if(res.once) res.once('finish',notices.dirty);
      else notices.dirty();
    }
    const action=req.url.match(/^\/api\/workspaces\/([a-z]+)$/);
    if(action) {
      res.setHeader('Referrer-Policy','no-referrer');
      return manager?manager.handle(req,res,action[1],readWriteBody):send(res,403,{error:'forbidden'});
    }
    if(Object.keys(req.headers).some(k=>/^x-(workspace|access|run|generation|recovery|trust|write)$/.test(k)))
      return send(res,403,{error:'forbidden'});
    if(manager && req.method==='GET' && req.url==='/' && req.headers['sec-fetch-mode']==='navigate' &&
      req.headers['sec-fetch-dest']==='document' && req.socket.remoteAddress==='127.0.0.1')
      return manager.page(req,res);
    if (url.pathname === '/api/update' && !installation) return send(res,403,{error:'forbidden'});
    if (!LOCAL && req.method === 'POST' && url.pathname !== '/api/page/editing') pageWriteAt = Date.now(); // AP-66: 쓰기 요청 직후에는 자동 재시작하지 않는다
    if (LOCAL) {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) return send(res, 403, { error:'forbidden' });
      // 기존 시작 명령의 포트 점검에는 자료 없이 로컬 실행 여부만 알린다.
      if (req.method === 'GET' && url.pathname === '/api/load') return send(res, 200, { localProfile:true });
      if (url.pathname.startsWith(localPrefix + '/api/')) url.pathname = url.pathname.slice(localPrefix.length);
      else if (url.pathname !== '/' && !url.pathname.startsWith('/assets/')) {
        return send(res, 409, { error: '실행이 바뀌었습니다. 이 탭을 닫고 폴더와 주소를 다시 확인하세요.' });
      }
      // 외부 서비스와 자동화에 연결되지 않는 조회 및 탭 저장만 허용한다.
      const read = req.method === 'GET' && (url.pathname.startsWith('/assets/') ||
        ['/', '/api/state', '/api/load', '/api/version', '/api/doc', '/api/structure', '/api/report', '/api/integrations'].includes(url.pathname));
      const save = req.method === 'POST' && url.pathname === '/api/settings/tabs';
      if (!read && !save) return send(res, 403, { error: '로컬 프로필에서 사용할 수 없는 기능입니다.' });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      });
      const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      const page = workspace ? html.replace('<head>', '<head><meta name="workspace" content="' + workspace.id + '">') : html;
      return res.end(LOCAL ? page.replace('<html lang="ko">', '<html lang="ko" data-local="' + localPrefix + '">') : html);
    }
    // 페이지 배경 그림(platform/assets/*.webp)과 인박스 아이콘(*.svg, AP-36). 이름은 글자·숫자·하이픈만 받아 폴더 밖을 읽지 못한다.
    const asset = req.method === 'GET' && url.pathname.match(/^\/assets\/([a-z0-9-]+\.(webp|svg))$/);
    if (asset) {
      // 폴더 목록에 있는 이름만 읽는다. Windows 장치 이름(con.webp 등)을 열지 않게 한다.
      let buf; try { if (!fs.readdirSync(path.join(__dirname, 'assets')).includes(asset[1])) throw 0; buf = fs.readFileSync(path.join(__dirname, 'assets', asset[1])); } catch { return send(res, 404, { error: 'not found' }); }
      // SVG는 <img>로만 쓴다. 주소를 직접 열어도 스크립트가 돌지 않게 CSP로 막는다.
      res.writeHead(200, { 'Content-Type': asset[2] === 'svg' ? 'image/svg+xml' : 'image/webp', 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff',
        ...(asset[2] === 'svg' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}) });
      return res.end(buf);
    }
    if (url.pathname === '/api/project-ops') {
      const ops = require('./project-ops');
      if (req.method === 'GET') return send(res,200,ops.view(ROOT));
      if (req.method !== 'POST') return send(res,405,{error:'method'});
      if (req.url !== '/api/project-ops' || req.headers.origin !== 'http://'+req.headers.host ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
        return send(res,403,{error:'forbidden'});
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || ''))
        return send(res,415,{error:'json'});
      const [bad,body] = await readWriteBody(req,8000);
      if (bad) return send(res,bad,body);
      const code = ops.save(ROOT,body);
      return send(res,code,code===200 ? {ok:true} : {error:'save'});
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (url.searchParams.has('workspaces')) {
        if (LOCAL || ROOT !== path.resolve(__dirname,'..')) return send(res,403,{error:'forbidden'});
        // AP-91: Windows 확인은 PowerShell을 실행하므로 비동기로 읽어 서버가 멈추지 않게 한다(D310).
        try { return send(res,200,{entries:await require('./workspaces').listAsync()}); }
        catch(e) { return send(res,e.status===503?503:409,{error:'작업 공간 목록을 읽을 수 없습니다.'}); }
      }
      try {
        if (teamModule.blocked(ROOT)) return send(res,409,{error:'팀 변경 또는 복구 확인 중입니다. PM에게 확인하세요.'});
        const stamp = req.headers['x-state-read'];
        if (/^[a-f0-9-]{36}$/.test(stamp || '')) res.setHeader('X-State-Read', stamp);
        if(url.searchParams.has('kind')){
          const kind=url.searchParams.get('kind'),q=url.searchParams.get('q');
          if(url.searchParams.size!==2 || !['task','decision','doneLog'].includes(kind) ||
             q===null || q.length>256) return send(res,400,{error:'query'});
          let version=notices.version();
          try {
            const {rows,counts,backend,total,revision}=await workspaceQueries().query({kind,q});
            // Unrelated watcher events can arrive while SQLite opens. Revalidate the
            // authorized source and keep the final generation fence, never reuse changed rows.
            if(version!==notices.version()){
              version=notices.version();
              if((await readSnapshot()).revision!==revision) throw Error('changed');
            }
            if(teamModule.blocked(ROOT) || version!==notices.version()) throw Error('changed');
            return send(res,200,{rows,counts,backend,total,version});
          } catch {return send(res,503,{error:'검색 결과를 확인하지 못했습니다.'});}
        }
        const cards=!LOCAL && url.searchParams.get('view')==='cards';
        const view=cards?'home':url.searchParams.get('view'), id=url.searchParams.get('decision');
        const known=url.searchParams.get('known');
        const delta=view==='home' && url.searchParams.size===2 && /^[a-zA-Z0-9_-]{43}$/.test(known||'');
        if(!delta && url.searchParams.size && (url.searchParams.size!==1 ||
            !(view==='summary'||view==='home'||view==='version'||ID_RE.test(id||'')))) return send(res,400,{error:'invalid state view'});
        const version=notices.version();
        if(view==='version') return send(res,200,{version});
        let key;
        try { key=source(); } catch { activity.invalidate(); }
        const [registry,ledgers]=key?JSON.parse(key):[];
        let before=access();
        const {state:s,generation,reused}=await decisionStore.read(!LOCAL && !!key && retryRead,
          current=>stateWithProgress(key?{registry,ledgers}:null,true,false,current));
        const validate=()=>{
          if(teamModule.blocked(ROOT) || (key && key!==source())) throw Error('changed');
        };
        const stale=Error('stale generation');
        const validateGeneration=()=>{
          validate();
          if(access()!==before || !decisionStore.valid(generation)) throw stale;
        };
        if(req.authorize) req.validateRead=validateGeneration;
        if(!key) activity.invalidate();
        function respond(value,check,bytes,code=200){
          try {
            return send(res,code,value,()=>{
              validateGeneration();
              return check?.();
            },bytes);
          } catch(e){
            if(res.headersSent) throw e;
            if(e===stale && reused && retryRead) return handlePage(req,res,false);
            return send(res,409,{error:'상태가 바뀌었습니다.'});
          }
        }
        try { validate(); }
        catch { return send(res,409,{error:'상태가 바뀌었습니다.'}); }
        if(id){
          const decision=s.decisions.find(d=>d.id===id);
          return decision ? respond({version,decision,expected:generation.revisions.get(id)}) : respond({error:'결정을 찾지 못했습니다.'},null,null,404);
        }
        if(!registry || !registeredProjects(registry).size) activity.invalidate();
        const {workers,...session}=activity.read(key);
        Object.assign(s,session);
        let invalidate;
        const page={
          ...s,
          profileKind: ROOT === path.resolve(__dirname, '..') ? 'personal' : LOCAL ? 'company' : 'unknown',
          ...(LOCAL && { localProfile:true, localRoot:ROOT, workspace }), roleDefaults, projects: withStall(publicProjects(s.projects)), myPrs: myPrsView(s.projects, registry), deploy: deployView(s.projects), integrations: integ.view(ROOT,LOCAL),
          tabs: tabSettings.load(ROOT), leads: leadView(s.projects, registry,workers), queue: queueView(s.projects, check=>{invalidate=check;},{data:workers,at:s.checkedAt}),
          lifecycle, trustGaps: LOCAL ? null : trustGaps(), restart: LOCAL || !workers ? null : restartNow(s, workers), screenChecks: LOCAL ? null : (() => { try { return screenChecks(s.projects); } catch { return null; } })(),
          ...(all => ({ requests: all.filter(r => r.status === 'new' || r.status === 'handled').slice(0, 5), requestLog: all.filter(r => r.status === 'new' || r.status === 'handled'), drafts: all.filter(r => r.status === 'draft') }))(requests()), collect: collectState(), sync: syncView(), alertBrief: latestAlert(), alertBoard: (() => { try { return alertBoard(); } catch (e) { console.error('alertBoard 계산 실패:', e && e.message); return null; } })()
        };
        const check = () => {
          const changed = invalidate?.();
          if (before && access()!==before) {
            before = access();
            for (const p of page.projects) for (const t of [...p.tasks,...p.doneArchived]) {
              t.progress = taskProgress(t,s.decisions,p.name,true,false);
              delete t.review; delete t.prReq; delete t.prReview; delete t.teamShare;
              t.prStates = []; t.prs = [];
            }
            page.deploy = page.myPrs = null;
            page.integrations = integ.view(ROOT,LOCAL);
            page.tabs = tabSettings.load(ROOT);
            return true;
          }
          return changed;
        };
        check();
        if (!page.integrations.features.prTab)
          for (const p of page.projects) for (const t of [...p.tasks,...p.doneArchived]) t.prs = [];
        if(view==='summary'||view==='home'){
          page.version=version;
          if(view==='home' && !LOCAL){
            page.historyRevision=stateAPI.projectSnapshot(s,[ROOT,localPrefix,generation.digest]).revision;
            page.closedIds=s.decisions.filter(d=>!UNANSWERED.includes(d.status)).map(d=>d.id);
            page.decisions=s.decisions.filter(d=>UNANSWERED.includes(d.status)).map(d=>summarize(d,generation.revisions));
            require('./decision-view').compact(page,known,[ROOT,localPrefix],cards);
          } else {
            page.historyRevision=stateAPI.projectSnapshot(s,[ROOT,localPrefix,s.decisions]).revision;
            page.decisions=s.decisions.map(d=>summarize(d,generation.revisions));
          }
        }
        return respond(page,invalidate,!view && generation.bytes);
      } catch { return send(res, 500, { error: '상태를 확인하지 못했습니다.' }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/metrics') {
      const currentDay = taskState.day();
      const date = url.searchParams.get('date') || currentDay;
      if (!parseDay(date)) return send(res, 400, { error: '날짜 형식이 틀립니다.' });
      if (date > currentDay) return send(res, 400, { error: '오늘 뒤의 날짜는 볼 수 없습니다.' });
      return send(res, 200, await metrics(date));
    }
    if (req.method === 'GET' && url.pathname === '/api/load') return send(res, 200, { cpu: loadNow, ...(LOCAL && { localProfile:true }) });
    if (req.method === 'GET' && url.pathname === '/api/restart-safety') return send(res, 200, await manualSafety(true)); // AP-67: Orca를 새로 읽는다
    if (req.method === 'GET' && url.pathname === '/api/version') {
      // git을 쓰지 않는 사본(로컬 프로필)은 읽기가 곧바로 끝난다. 첫 요청만 한 차례 양보하고, git은 기다리지 않는다.
      if (!diskState.info) { diskNow(); await new Promise(r => setImmediate(r)); }
      return send(res, 200, versionState());
    }
    if (req.method === 'POST' && ['/api/page/editing', '/api/auto-restart', '/api/restart-failed/dismiss', '/api/screen-check/done'].includes(url.pathname)) { // AP-66
      const [bad, body] = await readWriteBody(req, 1000);
      if (bad) return send(res, bad, body);
      if (url.pathname === '/api/page/editing') { pageEditingAt = Date.now(); return send(res, 200, { ok: true }); }
      const [code, out] = url.pathname === '/api/auto-restart' ? setAutoRestart(body) : url.pathname === '/api/screen-check/done' ? await screenChecksDone() : dismissRestartFailed();
      return send(res, code, out);
    }
    if (url.pathname === '/api/update') { // AP-94: 새 버전 알림과 업데이트
      if (req.method === 'GET' && !['/api/update','/api/update?blocks=1'].includes(req.url)) return send(res,400,{error:'query'});
      if (req.method === 'GET') return send(res, 200, url.searchParams.get('blocks') === '1' ? await updater.view() : updater.status());
      if (req.method !== 'POST') return send(res, 405, { error: 'method' });
      // 코드를 받아 실행하는 요청이라 /api/project-ops와 같은 엄격한 출처 검사를 한다(보안 6번).
      if (req.url !== '/api/update' || req.headers.origin !== 'http://' + req.headers.host ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
        return send(res, 403, { error: 'forbidden' });
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json' });
      const [bad, body] = await readWriteBody(req, 1000);
      if (bad) return send(res, bad, body);
      if (!require('./workspace-session').allowed({method:'POST',route:'update',query:{},body},false))
        return send(res,400,{error:'업데이트 요청을 확인하세요.'});
      const authorize=async()=>{
        if(req.authorize) await req.authorize();
        if(req.aborted || res.destroyed || LOCAL || !installation || teamModule.blocked(ROOT)) throw Error('forbidden');
      };
      if(body.action==='apply') {
        const denied=()=>send(res,503,{error:'업데이트 권한을 확인하지 못했습니다.'});
        const source=req.authorize, target=body.commit;
        let grant, owner, teamKey;
        const current=()=>req.authorize===source && grant()===true &&
          updateOwner()===owner && owner.exclusive===true && owner.root===ROOT &&
          owner.workspaceId===backupSpace && owner.commit===target && body.commit===target &&
          teamModule.registry(ROOT).table.key===teamKey && teamModule.blocked(ROOT)===false &&
          !req.aborted && !res.destroyed && !LOCAL && installation;
        try {
          if(!backupService || typeof source!=='function') return denied();
          owner=updateOwner();
          teamKey=teamModule.registry(ROOT).table.key;
          if(!owner || typeof owner!=='object' || !Object.isFrozen(owner) ||
             typeof teamKey!=='string' || !teamKey) return denied();
          grant=await req.authorize();
          if(!current()) return denied();
        } catch {return denied();}
        const [code,out]=await updateAction(body,async()=>{
          if(req.authorize!==source || await req.authorize()!==grant) throw Error('forbidden');
          return current;
        });
        return send(res,code,out);
      }
      await authorize();
      const [code, out] = await updateAction(body,authorize);
      return send(res, code, out);
    }
    if (req.method === 'GET' && url.pathname === '/api/resources') {
      const current=()=>{
        try {
          if(!LOCAL && !teamModule.blocked(ROOT)) return activity.resources(source());
        } catch { /* Never reuse assignments after an unreadable source. */ }
        activity.invalidate();
        return null;
      };
      const inventory=current();
      if(!inventory?.live || !inventory.tasks)
        return send(res,200,{error:'Orca 연결과 배정을 확인하지 못했습니다.',sessions:[],cpuHistory});
      const result=await resources(inventory);
      const validate=()=>{if(current()!==inventory) throw Error('changed');};
      if(req.authorize) req.validateRead=validate;
      try { return send(res,200,{...result,cpuHistory},validate); }
      catch { return send(res,409,{error:'리소스 정보가 바뀌었습니다.'}); }
    }
    if (req.method === 'GET' && url.pathname === '/api/report') {
      const date = url.searchParams.get('date') || taskState.day();
      if (!taskState.valid(date)) return send(res, 400, { error: '날짜 형식이 틀립니다.' });
      return send(res, 200, report(date));
    }
    if (req.method === 'GET' && url.pathname === '/api/stars') { // AP-30: 은하수 배경
      const date = url.searchParams.get('date') || taskState.day();
      if (!taskState.valid(date)) return send(res, 400, { error: '날짜 형식이 틀립니다.' });
      return send(res, 200, stars(date));
    }
    if (req.method === 'GET' && url.pathname === '/api/doc') { const [code, out] = readDoc(url.searchParams.get('path')); return send(res, code, out); }
    if (req.method === 'GET' && url.pathname === '/api/structure') return send(res, 200, structure());
    if (req.method === 'GET' && url.pathname === '/api/shutdown') return send(res, 200, shutdownStatus());
    if (req.method === 'GET' && url.pathname === '/api/day') {
      const date = url.searchParams.get('date') || today();
      if (!DATE_RE.test(date)) return send(res, 400, { error: '날짜 형식이 틀립니다.' });
      return send(res, 200, dayMaterial(date));
    }
    if (['/api/team','/api/team/operation','/api/team/preview','/api/team/apply','/api/guides','/api/guide','/api/guide/save','/api/guide/ask'].includes(url.pathname)) {
      try {
        const route=url.pathname.split('/').pop();
        const read=['team','operation','guide','guides'].includes(route);
        if(req.method!==(read?'GET':'POST'))return send(res,405,{error:'메서드를 확인하세요.'});
        if(req.headers.origin && req.headers.origin!=='http://'+req.headers.host)return send(res,403,{error:'forbidden'});
        if(route==='operation')return send(res,200,team.operation(url.searchParams.get('id')));
        const project=url.searchParams.get('project')||'';
        if(route==='team')return send(res,200,await team.view(project));
        if(read){
          if(teamModule.blocked(ROOT))guides.fail(409,'동기화 또는 복구 확인 중입니다. PM에게 확인하세요.');
          const rel=url.searchParams.get('path')||'';
          const p=route==='guide'?(rel.startsWith('standards/')?rel.split('/')[1]:''):project;
          if(p&&!teamModule.registry(ROOT).rows.has(p))guides.fail(404,'등록 정보를 확인하세요.');
          const [code,out]=route==='guide'?guides.read(ROOT,rel):guides.list(ROOT,url.searchParams.has('project')?project:guides.platformProject(ROOT)||Object.keys(leadRoles()).find(p=>leadRoles()[p].length)||'');
          return send(res,code,out);
        }
        if(!req.headers.origin)return send(res,403,{error:'forbidden'});
        const [bad,body]=await readWriteBody(req,20000);
        if(bad)return send(res,bad,body);
        return send(res,200,route==='preview'?await team.preview(body):await team.apply(body,route));
      }catch(e){
        return send(res,e.status||500,{error:e.status?e.message:'처리하지 못했습니다. 이력과 복구 상태를 확인하세요.',done:e.done,operation:e.operation});
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/queue/first') { // AP-49: 먼저 하기
      const [bad, body] = await readWriteBody(req, 1000);
      if (bad) return send(res, bad, body);
      const [code, out] = await queueFirst(body);
      return send(res, code, out);
    }
    if (req.method === 'GET' && url.pathname === '/api/sync') { const v = syncView(); return send(res, v ? 200 : 500, v || { error: '동기화 상태를 읽지 못했습니다.' }); } // AP-43
    if (req.method === 'GET' && url.pathname === '/api/sync/received') { const [code, out] = syncSvc.receivedFile(url.searchParams.get('path') || ''); return send(res, code, out); } // AP-55: 확인 대기 파일 내용(목록에 있는 경로만)
    if (req.method === 'GET' && url.pathname === '/api/sync/conflict') { const [code, out] = syncSvc.detail(url.searchParams.get('id') || '', Number(url.searchParams.get('n'))); return send(res, code, out); }
    if (req.method === 'POST' && url.pathname === '/api/sync') { // AP-43: 저장 방식, 지금 동기화, 넘겨주기·넘겨받기, 충돌 고르기. AP-51: 객체 확인은 readWriteBody가 한다
      const [bad, body] = await readWriteBody(req, 4000);
      if (bad) return send(res, bad, body);
      const [code, out] = await syncPost(body);
      return send(res, code, out);
    }
    if (req.method === 'GET' && url.pathname === '/api/integrations') { access(); return send(res, 200, integ.view(ROOT,LOCAL)); }
    if (req.method === 'POST' && url.pathname === '/api/integrations') { // AP-37: 연동 설정 저장
      const [bad, body] = await readWriteBody(req, 4000, { uniqueKeys: true }); // AP-51: 공용 확인 함수
      if (bad) return send(res, bad, body);
      const [code, out] = integ.save(ROOT, body); access(); return send(res, code, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/settings/tabs') { // AP-37 추가 범위: 탭 설정 저장
      const [bad, body] = await readWriteBody(req, 4000, { uniqueKeys: true }); // AP-51: 공용 확인 함수
      if (bad) return send(res, bad, body);
      const [code, out] = tabSettings.save(ROOT, body); access(); return send(res, code, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/deploy/mark') { // AP-33: workflow가 없는 저장소의 "배포함"
      const [bad, body] = await readWriteBody(req, 4000); // AP-51: 공용 확인 함수
      if (bad) return send(res, bad, body);
      const deploy = deployment();
      if (!deploy) return send(res,...denied);
      const [code, out] = deploy.mark(body); return send(res, code, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/alerts/ack') { // AP-29: 알림 상태판의 확인함
      const [bad, body] = await readWriteBody(req, 20000); // AP-51: 공용 확인 함수
      if (bad) return send(res, bad, body);
      const [code, out] = alertAck(body); return send(res, code, out);
    }
    const m = url.pathname.match(/^\/api\/decisions\/([^/]+)\/answer$/);
    const makeDigest = url.pathname === '/api/report/digest';
    const stop = url.pathname === '/api/shutdown';
    const todo = url.pathname === '/api/todo/done';
    const skip = url.pathname === '/api/review/skip';
    const ask = url.pathname === '/api/request';
    const draftDo = (url.pathname.match(/^\/api\/request\/(approve|drop)$/) || [])[1];
    const collect = url.pathname === '/api/collect';
    const prAct = url.pathname === '/api/pr/request';
    const todoQ = url.pathname === '/api/todo/ask';
    const stopped = url.pathname === '/api/worker/stopped';
    if (req.method === 'POST' && (m || makeDigest || stop || todo || skip || ask || draftDo || collect || prAct || todoQ || stopped)) {
      // 다른 사이트가 보낸 요청을 막는다: 브라우저는 이 헤더를 다른 출처에서 사전 허가 없이 붙이지 못한다. AP-51: 공용 확인 함수로 모았다.
      const [bad, body] = await readWriteBody(req, 20000);
      if (bad) return send(res, bad, body);
      if (req.authorize && (ask || draftDo || m)) {
        try {await req.authorize();} catch {return send(res,403,{error:'forbidden'});}
      }
      if (ask) { const [code, out] = await newRequest(body,req.authorize); return send(res, code, out); }
      if (draftDo) { const [code, out] = draftDo === 'approve' ? await approveDraft(body) : dropDraft(body); return send(res, code, out); }
      if (collect) return send(res, 200, await startCollect());
      if (todo) { const [code, out] = await todoDone(body); return send(res, code, out); }
      if (todoQ) { const [code, out] = await todoAsk(body); return send(res, code, out); }
      if (stopped) { const [code, out] = await workerStopped(body); return send(res, code, out); }
      if (skip) { const [code, out] = await skipReview(body); return send(res, code, out); }
      if (prAct) { const [code, out] = await prRequest(body); return send(res, code, out); }
      if (stop) {
        if (!NOTIFY) return send(res, 200, { started: false, reason: '알림이 꺼져 있습니다.' });
        runShutdown().catch(e => { shutdown.note = e.message; });
        return send(res, 200, { started: true });
      }
      if (makeDigest) {
        const date = String(body.date || today());
        if (!DATE_RE.test(date) || date > today()) return send(res, 400, { error: '날짜 형식이 틀립니다.' });
        if (livePms().length) { // PM 보고를 기다리는 동안 응답을 붙잡지 않는다.
          runDigest(date).catch(() => {});
          return send(res, 200, { sent: true, pmFirst: livePms().length });
        }
        return send(res, 200, await askDigest(date));
      }
      const [code, out] = await answer(m[1], body);
      return send(res, code, out);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}
const ipcOnly=LOCAL && process.send && require.main?.filename===path.join(__dirname,'workspace-session.js');
module.exports={internal,configureBackup,readSnapshot,workspaceQueries};
const pageServer=ipcOnly?null:http.createServer(handlePage);
if(manager) pageServer.on('close',()=>manager.close());
notices.start();
if(pageServer) pageServer.on('close',()=>{notices.close();activity.invalidate();queries?.close();});
if(pageServer) pageServer.listen(PORT, '127.0.0.1', () => {
  if (LOCAL) {
    console.log(`로컬 프로필 http://127.0.0.1:${PORT}  (폴더: ${ROOT}, 자동화·동기화 꺼짐, 종료 Ctrl+C)`);
    return;
  }
  console.log(`판단 대기 페이지: http://127.0.0.1:${PORT}  (폴더: ${ROOT}, PM 알림: ${NOTIFY ? '켬' : '끔'}, 자동 점검: ${SWEEP_MS ? SWEEP_MS / 1000 + '초' : '끔'}, 전달 방식: ${SELF ? 'Orca 메시지' : '터미널 입력'})`);
  const collectActivity=()=>activity.tick()?.then(notices.dirty);
  collectActivity();
  const sampler=setInterval(collectActivity,20000);
  sampler.unref();
  pageServer.once('close',()=>clearInterval(sampler));
  setInterval(() => { // 워커가 무거운 명령 전에 묻는 PC 전체 CPU. 5초 평균이다.
    const c = cpuTotals(); const d = c.total - loadPrev.total;
    if (d > 0) loadNow = Math.round((1 - (c.idle - loadPrev.idle) / d) * 100);
    loadPrev = c;
    if (loadNow != null && ++loadTick % 3 === 0) { cpuHistory.push({ t: Date.now(), cpu: loadNow }); if (cpuHistory.length > 120) cpuHistory.shift(); }
  }, 5000);
  const tick = () => {
    try { if (!syncing) record(); } catch (e) { console.error('기록 실패:', e.message); }
    try { syncFlush(); } catch (e) { console.error('동기화 기록 옮기기 실패:', e.message); }
    syncSvc.tick().then(() => { try { syncFlush(); } catch { /* 다음 점검에 옮긴다. */ } syncPaused(); }).catch(e => console.error('주기 동기화 실패:', e.message));
  };
  diskNow(); // 첫 요청 전에 디스크 버전을 읽기 시작한다
  tick(); setInterval(tick, 30000);
  if (SWEEP_MS) { setTimeout(() => checkPrs().catch(() => {}), 1000); setInterval(() => checkPrs().catch(() => {}), SWEEP_MS); }
  if (SWEEP_MS) { setTimeout(() => sweep().catch(() => {}), 15000); setInterval(() => sweep().catch(() => {}), SWEEP_MS); }
  if (SWEEP_MS) { setTimeout(() => digestCheck().catch(() => {}), 20000); setInterval(() => digestCheck().catch(() => {}), SWEEP_MS); }
  if (SWEEP_MS) { setTimeout(dailyTidy, 60000); setInterval(dailyTidy, 60000); }
  // AP-66: 자동 재시작
  try { loadServerState(); logLastRestart(); } catch (e) { console.error('재시작 상태 읽기 실패:', e.message); }
  // restart.js는 새 서버가 응답한 뒤에 결과 파일을 쓴다. 그래서 시작 뒤에도 몇 번 더 본다.
  const restartFollowUp = () => { try { logLastRestart(); } catch { /* 다음에 다시 본다. */ } notifyRestartFailed().catch(() => {}); };
  setTimeout(restartFollowUp, 30000); setInterval(restartFollowUp, 60000);
  if (AUTO_MS > 0) setInterval(() => autoRestartTick().catch(e => console.error('자동 재시작 판정 실패:', e.message)), AUTO_MS);
  // AP-94 5-A: 새 버전 확인. 설정에서 끄면 check()가 fetch하지 않는다.
  if (installation && RUNNING.git) { const upd = () => updater.check().catch(e => console.error('새 버전 확인 실패:', e.message)); setTimeout(upd, 20000); setInterval(upd, updateMod.CHECK_EVERY_MS); }
  console.log(AUTO_MS > 0 ? `자동 재시작: ${AUTO_MS / 1000}초마다 판정합니다.` : '자동 재시작: 이 서버에서는 꺼져 있습니다(start.sh로 켠 실제 폴더 서버가 아님).');
});
