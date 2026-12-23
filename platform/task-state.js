'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const key = (project, id) => JSON.stringify([project, id]);
const clock = now => new Date(now.getTime() + 9 * 3600000).toISOString();
const day = (now = new Date()) => clock(now).slice(0, 10);
const valid = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
function parse(raw) {
  const m = /^끝남\s*\((\d{4}-\d\d-\d\d)\)$/.exec(raw);
  return m && valid(m[1]) ? { status: '끝남', statedDay: m[1] } : { status: raw };
}

function owners(t, project, decisions) {
  const labels = { open: '사용자 답변 대기', question: 'PM 답변 대기', answered: '팀 처리 대기' };
  const pending = decisions.filter(d => d.project === project && d.task === t.id && Object.hasOwn(labels, d.status)
      && !(d.status === 'open' && d.sections && !d.sections['질문']?.trim()))
    .sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open'));
  const lines = pending.map(d => d.id + ' ' + labels[d.status]);
  if (t.status === '외부 대기') lines.push('외부 대기 · ' + (t.waiting || '대상 미확인'));
  if (t.status === '결정 대기' && !pending.length) lines.push('담당자 미확인');
  if (t.status === '끝남' && pending.length) lines.push('완료와 미해결 결정 확인 필요');
  return { owners: lines, pendingCount: pending.length };
}

// 같은 분의 전환도 직전 ID를 따라 복원한다. 연결이 끊기거나 갈라진 이력은 보관 근거로 쓰지 않는다.
function ordered(rows) {
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.t.localeCompare(b.t));
  const ids = new Map(), next = new Map(), out = [], seen = new Set();
  const blocked = new Set();
  for (const e of rows) {
    if (!e.eventId) continue;
    const prior = ids.get(e.eventId);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(e)) blocked.add(e.eventId);
      continue;
    }
    ids.set(e.eventId, e);
    if (e.previousEventId) {
      if (next.has(e.previousEventId)) blocked.add(next.get(e.previousEventId).eventId);
      else next.set(e.previousEventId, e);
    }
  }
  for (const e of rows) {
    // 불완전한 뒤쪽 기록이 먼저 도착해도 연결의 시작점은 모두 찾는다.
    if (e.previousEventId) continue;
    let item = e;
    while (item && (!item.eventId || !seen.has(item.eventId))) {
      if (blocked.has(item.eventId)) break;
      out.push(item);
      if (!item.eventId) break;
      seen.add(item.eventId);
      item = next.get(item.eventId);
    }
  }
  return { out, uncertain: seen.size !== ids.size };
}

function history(dir, asOf = day()) {
  const groups = new Map(), last = new Map(), issues = new Set(), changes = [], credits = new Map();
  const failures = [];
  let files = [];
  try { files = fs.readdirSync(dir); } catch (err) { if (err.code !== 'ENOENT') failures.push(asOf); }
  for (const file of files.sort()) {
    const date = file.slice(0, 10);
    if (file !== date + '.jsonl' || !valid(date) || date > asOf) continue;
    let lines;
    try { lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n'); }
    catch { failures.push(date); continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { failures.push(date); continue; }
      if (e?.kind !== 'task' || !e.project || !e.id) continue;
      const k = key(e.project, e.id);
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(e.t) || typeof e.to !== 'string') { issues.add(k); continue; }
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push({ ...e, date });
    }
  }
  const inherited = new Map();
  function credit(e) {
    const k = key(e.project, e.id);
    if (!e.from && inherited.get(k) === e.doneDay) return;
    if (!credits.has(e.doneDay)) credits.set(e.doneDay, new Map());
    credits.get(e.doneDay).set(k, e);
  }
  for (const [k, rows] of groups) {
    const { out, uncertain } = ordered(rows);
    if (uncertain) issues.add(k);
    let prev, start, minutes = null;
    for (const raw of out) {
      const to = parse(raw.to), from = parse(raw.from).status;
      const e = { ...raw, from, to: to.status };
      // 서버의 첫 기준 상태가 날짜를 적은 완료라면 재개 이후에도 그 근거를 보존한다.
      if (from === '끝남' && !prev?.doneDay && valid(raw.previousDoneDay) && raw.previousDoneDay <= e.date) {
        credit({ id: e.id, title: e.title, project: e.project, doneDay: raw.previousDoneDay, minutes: null, t: '' });
      }
      const at = Date.parse(e.date + 'T' + e.t + ':00Z') / 60000;
      if (start != null && e.to !== '진행 중') { minutes += Math.max(0, at - start); start = null; }
      if (start == null && e.to === '진행 중') { start = at; minutes ??= 0; }
      // 보관 후 복원, 스냅샷 갱신, 날짜 표기만 바뀐 경우는 새 완료가 아니다.
      if (prev?.to === e.to || (!prev && from === e.to)) {
        if (prev && e.eventId) last.set(k, { ...prev, eventId: e.eventId });
        continue;
      }
      if (e.to === '끝남') {
        e.doneDay = e.transferFrom ? e.inheritedDay : to.statedDay || e.statedDay || e.date;
        e.minutes = minutes;
        if (!e.transfer && !e.transferFrom) {
          if (e.doneDay > asOf || !valid(e.doneDay)) issues.add(k);
          else credit(e);
        }
      }
      changes.push(e);
      prev = e;
      last.set(k, e);
    }
  }
  function resolve(project, t) {
    const k = key(project, t.id), e = last.get(k);
    const proven = e?.to === '끝남' ? e.doneDay : null;
    let reason = '';
    if (failures.some(d => !e || d >= e.date)) reason = '이력 읽기 실패 · 새로고침 후 다시 확인';
    else if (issues.has(k)) reason = '이력 확인 필요';
    else if (t.statedDay && (t.statedDay > asOf || (proven && proven !== t.statedDay) || (e && !proven && t.statedDay < e.date))) reason = '완료일 근거 충돌';
    else if (!t.statedDay && !proven) reason = '완료일과 전환 기록 없음';
    return { doneDay: reason ? null : t.statedDay || proven, doneFrom: reason ? '' : t.statedDay ? 'ledger' : 'reports', dateIssue: reason };
  }
  const excluded = [];
  function reconcile(project, t) {
    const k = key(project, t.id), e = last.get(k);
    if (t.transfer) {
      // 전환 기록보다 먼저 작성된 장부의 명시적인 완료일도 이관 뒤 원래 프로젝트에 남긴다.
      if ((!e || (e.transfer && !e.from)) && valid(t.statedDay) && t.statedDay <= asOf && !issues.has(k) && !failures.length) {
        credit({ project, id: t.id, title: t.title, doneDay: t.statedDay, t: '', minutes: null });
      }
      // 최초 기동·구버전 스냅샷에서는 이관 이벤트가 없을 수 있다. 프로젝트를 읽는
      // 순서와 무관하게 복사된 장부 날짜만 제외하고 받는 쪽의 실제 전환은 보존한다.
      const date = e?.doneDay || t.statedDay, daily = credits.get(date);
      if (daily?.has(k)) {
        const dest = key(t.transfer, t.id);
        inherited.set(dest, date);
        if (!daily.get(dest)?.from) daily.delete(dest);
      }
      return;
    }
    if (t.status !== '끝남') return;
    Object.assign(t, resolve(project, t));
    if (t.dateIssue) {
      if (e?.doneDay && t.dateIssue === '완료일 근거 충돌') credits.get(e.doneDay)?.delete(k);
      excluded.push({ project, id: t.id, title: t.title, reason: t.dateIssue });
    } else if (!e?.doneDay && !e?.transferFrom) {
      credit({ project, id: t.id, title: t.title, doneDay: t.doneDay, t: '', minutes: null });
    }
  }
  return { last, changes, failures: [...new Set(failures)], excluded, resolve, reconcile, credits,
    forDay: date => [...(credits.get(date)?.values() || [])] };
}

// 기준 상태와 추가할 줄을 함께 보관한다. 중단 후에는 같은 ID와 같은 날짜로 이어 쓴다.
function atomic(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, file);
}
function read(file, fallback) {
  try {
    if (!fs.lstatSync(file).isFile()) throw Error('일반 파일이 아닙니다.');
    return fs.readFileSync(file, 'utf8');
  } catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}
function record(dir, state, silent, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw Error('기록 폴더를 확인하세요.');
  const snap = path.join(dir, '.snapshot.json'), pending = path.join(dir, '.task-pending.json');
  function finish({ date, events, current }) {
    if (!valid(date) || !current?.tasks || !Array.isArray(events)) throw Error('복구 기록 확인 필요');
    const file = path.join(dir, date + '.jsonl');
    const text = read(file, ''), ids = new Map();
    for (const line of text.split(/\r?\n/)) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.eventId) ids.set(e.eventId, line);
    }
    const add = [];
    for (const e of events) {
      const line = JSON.stringify(e);
      if (!e.eventId || (ids.has(e.eventId) && ids.get(e.eventId) !== line)) throw Error('전환 번호 충돌');
      if (!ids.has(e.eventId)) add.push(line);
    }
    if (add.length) fs.appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n');
    atomic(snap, current);
    fs.unlinkSync(pending);
  }
  const recovery = read(pending, '');
  if (recovery) finish(JSON.parse(recovery));
  const previous = JSON.parse(read(snap, 'null'));
  const current = { tasks: {}, decisions: {} }, events = [];
  const iso = clock(now), date = iso.slice(0, 10), t = iso.slice(11, 16);
  const sources = new Map();
  for (const p of state.projects) for (const task of p.tasks.concat(p.archived || [])) {
    if (task.transfer) sources.set(key(task.transfer, task.id), p.name);
  }
  let log;
  for (const p of state.projects) for (const task of p.tasks.concat(p.archived || [])) {
    const { id, title, status, statedDay, transfer } = task, project = p.name, k = key(project, id);
    const old = previous?.tasks[k] || (previous?.tasks[id]?.project === project ? previous.tasks[id] : null);
    const item = current.tasks[k] = { project, id, title, status, statedDay, transfer, eventId: old?.eventId };
    const prior = parse(old?.status);
    if (prior.status === status && old?.transferFrom) item.transferFrom = old.transferFrom;
    if (silent) {
      // 동기화로 들어온 전환을 다시 쓰지 않고 다음 전환의 연결 기준만 갱신한다.
      log ??= history(dir, date);
      const received = log.last.get(k);
      if (received?.to === status) item.eventId = received.eventId;
      continue;
    }
    if (!previous || prior.status === status || p.archived?.includes(task)) continue;
    log ??= history(dir, date);
    const last = log.last.get(k);
    // 스냅샷의 직전 전환을 읽을 수 없으면 과거의 같은 상태로 새 전환을 대체하지 않는다.
    if (last?.to === status && !old) {
      item.eventId = last.eventId;
      continue;
    }
    item.eventId = randomUUID();
    // 이관된 완료를 받는 쪽에 한 번 더 적립하지 않는다. 이후 실제 재완료는 별도 전환이다.
    const transferFrom = !old && status === '끝남' ? sources.get(k) : undefined;
    const inheritedDay = transferFrom ? log.last.get(key(transferFrom, id))?.doneDay ||
      previous.tasks[key(transferFrom, id)]?.statedDay || statedDay : undefined;
    if (transferFrom) item.transferFrom = transferFrom;
    const previousDoneDay = !old?.transfer && !old?.transferFrom && prior.status === '끝남' ? (old.statedDay || prior.statedDay) : undefined;
    events.push({ t, kind: 'task', id, project, title, from: prior.status || last?.to || null, previousDoneDay,
      to: status, statedDay, transfer, transferFrom, inheritedDay, eventId: item.eventId,
      previousEventId: old?.eventId || last?.eventId || null, at: now.toISOString() });
  }
  for (const { id, task, project, status } of state.decisions) {
    current.decisions[id] = { status, task, project };
    const old = previous?.decisions[id];
    if (previous && !silent && old?.status !== status) events.push({ t, kind: 'decision', id, task, project,
      from: old?.status || null, to: status, eventId: randomUUID() });
  }
  if (events.length) {
    const batch = { date, events, current };
    atomic(pending, batch);
    finish(batch);
  } else if (JSON.stringify(previous) !== JSON.stringify(current)) atomic(snap, current);
}
module.exports = { key, day, valid, parse, owners, history, record };
