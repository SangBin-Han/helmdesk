'use strict';
// 멈춘 작업 감지 (AP-78, D293). 페이지 서버의 자동 점검(sweep)이 데이터를 모아 넘기고, 이 파일은 판정만 한다.
// 서버는 PM과 CoS에 알리고 작업 카드에 "멈춤 의심"을 단다. 세션을 다시 시작하거나 끄거나 워커를 다시 보내지 않는다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 기본값. settings/stalled.json(기기별 값, git에 넣지 않음)이 없거나 값이 범위를 벗어나면 이 값을 쓴다.
// reportMin: (a) 보고 뒤 장부가 그대로인 분, noWorkerMin: (b) 워커 없이 장부가 그대로인 분,
// idleHours: (c) 할 수 있음으로 놀고 있는 시간, blockedMin: (d) Orca 상태 blocked가 이어진 분.
const STALL_DEFAULTS = Object.freeze({ enabled: true, notifyPm: true, reportMin: 30, noWorkerMin: 15, idleHours: 6, blockedMin: 2 });
const STALL_RANGES = Object.freeze({ reportMin: [5, 1440], noWorkerMin: [5, 1440], idleHours: [1, 168], blockedMin: [1, 60] });
// 카드에 보이는 한국어 고정 문구. 터미널 화면 글은 페이지로 보내지 않는다(AP-34와 같은 규칙).
const STALL_LABELS = Object.freeze({ report: '보고 후 장부 그대로', noworker: '워커 없음', idle: '오래 대기', login: '로그인 만료', blocked: '확인 창 대기' });
// Claude 로그인이 끊긴 터미널의 화면 문구(요청서, 2026-12-17 18:20 사례). 화면에서만 찾고 응답 글은 보지 않는다.
const LOGIN_RE = /Login reached its time limit/i;

// 설정을 읽는다. 키마다 따로 확인해서 틀린 값 하나 때문에 나머지 값을 버리지 않는다.
function settings(root) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(root, 'settings', 'stalled.json'), 'utf8')) || {}; } catch { raw = {}; }
  const out = { ...STALL_DEFAULTS };
  for (const k of ['enabled', 'notifyPm']) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  for (const [k, [lo, hi]] of Object.entries(STALL_RANGES)) {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  return out;
}

// 장부 글을 작업 묶음(`## <id>`부터 다음 `##` 앞까지)으로 나누어 묶음마다 해시를 구한다. 같은 id가 두 번 나오면 그 id는 뺀다.
function blocks(text) {
  const out = new Map(), dup = new Set();
  let id = null, buf = [];
  const flush = () => {
    if (!id) return;
    if (out.has(id)) dup.add(id);
    out.set(id, crypto.createHash('sha1').update(buf.join('\n')).digest('hex'));
  };
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    const h = line.match(/^##\s+(\S+)/);
    if (h) { flush(); id = h[1]; buf = [line]; } else if (/^#\s/.test(line)) { flush(); id = null; buf = []; } else if (id) buf.push(line);
  }
  flush();
  for (const d of dup) out.delete(d);
  return out;
}

// 작업 줄 묶음의 마지막 변경 시각. 장부에는 작업별 수정 시각이 없어서 서버 메모리에 기록한다(계획 1.1).
// 처음 보는 작업은 장부 파일의 수정 시각을 쓴다. 실제 변경 시각보다 늦거나 같으므로 알림이 늦어질 수는 있어도 잘못 나가지는 않는다.
function createTracker() {
  const seen = new Map(); // `프로젝트\0작업` → { hash, at }
  return {
    update(project, text, fileMs, now) {
      const hs = blocks(text);
      for (const [id, hash] of hs) {
        const k = project + '\0' + id, old = seen.get(k);
        if (!old) seen.set(k, { hash, at: Math.min(fileMs, now) });
        else if (old.hash !== hash) seen.set(k, { hash, at: now });
      }
      for (const k of [...seen.keys()]) if (k.startsWith(project + '\0') && !hs.has(k.slice(project.length + 1))) seen.delete(k);
    },
    get: (project, id) => seen.get(project + '\0' + id),
  };
}

// (d)의 터미널 판정. 세션 하나에 사유 하나다. login은 화면 읽기 결과(screens)로만 정한다.
function terminalReason(x, screens, cfg, now) {
  if (!x || !x.handle || x.state === 'working') return null;
  if (screens && screens.get(x.handle) === 'login') return { key: 'login', since: x.since || now };
  if (x.state === 'blocked' && x.since && now - x.since >= cfg.blockedMin * 60000) return { key: 'blocked', since: x.since };
  return null;
}

// 기다리는 대상이 사용자의 행동을 적었는지 본다(pm.md Stalled 3번). `사용자`로 시작하면 사용자를 기다린다.
const humanWait = w => /^사용자/.test(String(w || '').trim());
// 기다리는 대상에 적힌 ctx 가운데 Orca에서 실행 중인 것이 있는지 본다. 장부에는 ctx가 줄여 적히기도 해서(`ctx_c0c0c0c0c0c0…`) 앞부분으로 맞춘다.
function liveWaitCtx(w, ow) {
  if (!ow) return false;
  for (const m of String(w || '').match(/ctx_[0-9a-f]{8,}/g) || []) for (const [k, v] of ow) if (k.startsWith(m) && !v.done) return true;
  return false;
}

const minutes = ms => Math.max(0, Math.floor(ms / 60000));
function taskText(key, role, id, ms) {
  if (key === 'report') return `worker report is in runs/${id}/report.md but the ledger has not changed for ${minutes(ms)} min`;
  if (key === 'noworker') return `in progress but no worker or lead is running (ledger unchanged for ${minutes(ms)} min)`;
  if (key === 'idle') return `can start, nothing to wait on, and no worker for ${Math.floor(ms / 3600000)} h`;
  if (key === 'login') return `${role} terminal stopped: login expired`;
  return `${role} terminal waiting at a permission prompt (Orca: blocked)`;
}
const pmText = key => key === 'login' ? 'login expired' : 'waiting at a permission prompt';

// 판정. 입력은 모두 값이나 읽기 함수로 받는다. 파일과 Orca를 직접 읽지 않는다.
// in.projects: [{ name, pm: 'live'|'dead'|'none', limit, tasks: [{ id, status, waiting, worker, lead }], moved: Set }]
// in.ow: Orca 워커 상태 Map(ctx → { done, terminal }) 또는 null(모름). queueIncomplete면 (a)(b)(c)를 판정하지 않는다(개발 기준 1절 10번).
// in.sessions: [{ handle, role, project, state, since }], in.screens: Map(터미널 → 'login'), in.pmTerms: { 프로젝트: 터미널 }, in.orchTerm
// in.changed(project, id) → { hash, at } | undefined, in.reportMs(id) → ms | null, in.readyMs(project, id) → ms | null
// in.workerCtxs, in.leadCtxs: 서버의 장부 읽기 함수.
// in.prev: 지난 판정 결과, in.unread: 이번에 화면을 읽지 못한 터미널 Set. 이번에 판정하지 못한 종류는 지난 결과를 그대로 둔다(carried).
function judge(input) {
  const { now, cfg, ow, workerCtxs, leadCtxs } = input;
  const result = { tasks: [], pms: [], cos: null };
  const bySession = new Map();
  for (const x of input.sessions || []) {
    const r = terminalReason(x, input.screens, cfg, now);
    if (r) bySession.set(x.handle, { ...r, role: x.role });
  }
  const orch = input.orchTerm && bySession.get(input.orchTerm);
  if (orch) result.cos = { key: orch.key, since: orch.since };
  const live = list => list.filter(x => !x.ended && ow && ow.has(x.ctx) && !ow.get(x.ctx).done);
  const known = !!ow && !ow.queueIncomplete;
  for (const p of input.projects || []) {
    const pmStop = p.pm === 'live' && input.pmTerms && bySession.get(input.pmTerms[p.name]);
    if (pmStop) result.pms.push({ project: p.name, key: pmStop.key, since: pmStop.since, text: pmText(pmStop.key), handle: input.pmTerms[p.name] });
    const wl = known ? new Set(p.tasks.flatMap(t => live(workerCtxs(t.worker))).map(x => x.ctx)).size : null;
    for (const t of p.tasks) {
      if (t.status === '끝남' || (p.moved && p.moved.has(t.id))) continue;
      const ws = live(workerCtxs(t.worker)), ls = live(leadCtxs(t.lead));
      const hit = (key, since, notify, role, extra) => result.tasks.push({ project: p.name, task: t.id, key, since, notify,
        text: notify ? taskText(key, role, t.id, extra) : '', stamp: '' });
      // (d) 이 작업의 실행 중인 워커·팀장 터미널이 로그인 만료이거나 확인 창에서 멈췄다. 터미널은 Orca가 알려 준 ctx의 터미널로 찾는다.
      let d = null;
      for (const [x, role] of [...ws.map(x => [x, 'worker']), ...ls.map(x => [x, 'lead'])]) {
        const r = bySession.get(ow.get(x.ctx).terminal);
        if (r) { d = { ...r, role, handle: ow.get(x.ctx).terminal }; break; }
      }
      if (d) { hit(d.key, d.since, true, d.role); result.tasks[result.tasks.length - 1].stamp = `term\0${d.handle}\0${d.since}`; continue; }
      // PM 터미널이 멈췄으면 그 프로젝트의 진행 중 작업에 표시만 단다. 멈춘 PM은 메시지를 받지 못한다.
      if (pmStop && t.status === '진행 중') { hit(pmStop.key, pmStop.since, false); continue; }
      if (!known) continue;
      const ch = input.changed(p.name, t.id);
      if (!ch) continue;
      const stamp = `task\0${ch.hash}`;
      const idle = !ws.length && !ls.length;
      // 진행 중 작업이 실행 중인 ctx(다른 작업 줄에 적힌 병합 워커 등)를 기다리면 워커가 있는 것으로 본다.
      if (t.status === '진행 중' && idle && !liveWaitCtx(t.waiting, ow)) {
        const rep = input.reportMs(t.id);
        // (a) 보고서가 장부의 마지막 변경보다 나중이고, 둘 중 늦은 쪽부터 reportMin이 지났다.
        if (rep && rep > ch.at) {
          if (now - rep > cfg.reportMin * 60000) { hit('report', rep, true, 'worker', now - ch.at); result.tasks[result.tasks.length - 1].stamp = stamp; }
          continue;
        }
        // (b) 실행 중인 워커·팀장 없이 장부가 noWorkerMin 넘게 그대로다. 기다리는 대상이 사람의 행동이면 보지 않는다.
        if (humanWait(t.waiting)) continue;
        if (now - ch.at > cfg.noWorkerMin * 60000) { hit('noworker', ch.at, true, 'worker', now - ch.at); result.tasks[result.tasks.length - 1].stamp = stamp; }
        continue;
      }
      // (c) 기다리는 대상 없이 할 수 있음으로 idleHours 넘게 놀고 있다. PM이 실행 중이고 워커 수 제한(WORKER_LIMIT)에 걸리지 않을 때만 본다.
      if (t.status === '할 수 있음' && idle && /^(?:없음(?:[\s.(,;:].*)?)?$/s.test(String(t.waiting || '').trim()) &&
          p.pm === 'live' && !pmStop && wl !== null && wl < p.limit) {
        const since = input.readyMs(p.name, t.id) || ch.at;
        if (now - since > cfg.idleHours * 3600000) { hit('idle', since, true, 'worker', now - since); result.tasks[result.tasks.length - 1].stamp = stamp; }
      }
    }
  }
  carry(input, result, known);
  return result;
}

// 이번 점검에서 판정하지 못한 종류의 지난 결과를 이어 붙인다(개발 기준 1절 10번: 모르는 상태를 "풀렸다"로 보지 않는다).
// 작업 사유(report, noworker, idle)는 Orca 워커 목록을 다 읽지 못했을 때, 터미널 사유(login, blocked)는 그때와
// 그 터미널 화면을 읽지 못했을 때 이어 붙인다. 끝났거나 장부 묶음이 바뀐 작업은 이어 붙이지 않는다. 이어 붙인 항목은 다시 보내지 않는다.
function carry(input, result, known) {
  const prev = input.prev, unread = input.unread || new Set();
  if (!prev) return;
  const open = new Map();
  for (const p of input.projects || []) for (const t of p.tasks) if (t.status !== '끝남' && !(p.moved && p.moved.has(t.id))) open.set(p.name + '\0' + t.id, true);
  const have = new Set(result.tasks.map(f => f.project + '\0' + f.task));
  for (const f of prev.tasks || []) {
    const k = f.project + '\0' + f.task, s = f.stamp || '';
    if (have.has(k) || !open.has(k)) continue;
    let keep = false;
    if (s.startsWith('task\0')) { const ch = input.changed(f.project, f.task); keep = !known && !!ch && s === `task\0${ch.hash}`; }
    else if (s.startsWith('term\0')) keep = !known || unread.has(s.split('\0')[1]);
    if (keep) { result.tasks.push({ ...f, carried: true }); have.add(k); }
  }
  const pms = new Set(result.pms.map(f => f.project));
  for (const f of prev.pms || []) if (!pms.has(f.project) && f.handle && unread.has(f.handle) && input.pmTerms && input.pmTerms[f.project] === f.handle) result.pms.push({ ...f, carried: true });
}

// 보낸 기록(계획 3절). 같은 작업·같은 사유·같은 장부 묶음(또는 같은 터미널 상태)이면 다시 보내지 않는다.
// 이번 점검에서 찾지 못한 기록, 장부가 바뀐 기록은 지운다. judge가 이어 붙인(carried) 항목도 findings에 넣어야 그 기록이 남는다. 그 뒤 조건이 다시 맞으면 한 번 더 보낸다. 메모리에만 둔다.
function createNotices() {
  const sent = { pm: new Map(), cos: new Map() };
  const id = f => f.task ? `${f.project}\0${f.task}\0${f.key}` : `PM\0${f.project}\0${f.key}`;
  const stampOf = f => f.stamp || `pm\0${f.handle || ''}\0${f.since}`;
  return {
    // 이번 점검의 결과로 기록을 정리한다. 사라졌거나 바뀐 항목의 기록을 지운다.
    prune(findings) {
      const now = new Map(findings.map(f => [id(f), stampOf(f)]));
      for (const m of Object.values(sent)) for (const [k, v] of [...m]) if (now.get(k) !== v) m.delete(k);
    },
    due: (kind, f) => sent[kind].get(id(f)) !== stampOf(f),
    mark: (kind, f) => { sent[kind].set(id(f), stampOf(f)); },
  };
}

// PM 한 명에게 보내는 한 줄. 작업이 여러 개면 `; `로 잇는다.
const pmMessage = list => `Stalled: ${list.map(f => `${f.task} ${f.text}`).join('; ')}. Follow the Stalled rule in pm.md.`;
// CoS sweep 줄의 항목.
const cosItem = f => f.task ? `stalled ${f.task} (${f.project}): ${f.key}` : `stalled PM ${f.project}: ${f.text}`;

module.exports = { STALL_DEFAULTS, STALL_RANGES, STALL_LABELS, LOGIN_RE, settings, blocks, createTracker, judge, createNotices, pmMessage, cosItem };
