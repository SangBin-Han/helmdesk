'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');

const DAY = 86400;
const kstDay = sec => new Date((sec + 9 * 3600) * 1000).toISOString().slice(0, 10);
const startOf = day => Date.parse(day + 'T00:00:00+09:00') / 1000;
const waiting = /^(?:결정|외부|입력|승인|한도|사용자|권한) 대기$/;
const running = '진행 중';
const zero = () => ({ work: 0, wait: 0, unknown: 0, elapsed: 0, worker: 0 });

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').flatMap(line => {
      try { const x = JSON.parse(line); return x && typeof x === 'object' ? [x] : []; } catch { return []; }
    });
  } catch { return []; }
}

// 전원 요청 시각은 실제 깨어난 시각이 아니다. 종료가 확인되지 않은 잠자기도 추정하지 않는다.
function sleepIntervals(text) {
  const spans = [];
  let start;
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d{4})\s+(Sleep\s+Entering|DarkWake\b|Wake\s+(?:Wake|DarkWake)\b)/.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1] + 'T' + m[2] + m[3]) / 1000;
    if (m[4].startsWith('Sleep')) start = at;
    else {
      if (start < at) spans.push({ start, end: at });
      start = undefined;
    }
  }
  return spans;
}

let power, expires = 0;
function localSleep() {
  if (process.platform !== 'darwin') return [];
  if (Date.now() >= expires) {
    expires = Date.now() + 60000;
    power = new Promise(resolve => {
      execFile('/usr/bin/pmset', ['-g', 'log'], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 },
        (err, text) => resolve(err ? [] : sleepIntervals(text)));
    });
  }
  return power;
}

// 도구 인수와 응답은 판정에만 쓴다. 작업 번호·워커의 익명 키·구간·분류만 남긴다.
function observe(a) {
  if (!a.hasLivePty || !a.address || a.interrupted ||
      !/^You are (?:a worker started by Orca|working inside Orca, a multi-agent IDE\.[\s\S]{0,100}Your task ID is:)/.test(a.prompt)) return null;
  const id = /^#?\s*([A-Z]{1,6}-\d{1,4})\b/.exec(a.taskTitle || a.conversationName || '')?.[1];
  if (!id) return null;
  const state = [a.state, a.programStatus?.state, a.programStatus?.message, a.toolName].join(' ').replace(/[_-]/g, ' ');
  const command = String(a.toolInput || '').slice(0, 512);
  const blocked = /waiting(?: for)? (?:user|input|permission|approval|confirmation|quota)|askuserquestion|request user input|usage limit|quota exceeded|rate limit|입력 대기|승인 대기|사용 한도/i;
  const paused = blocked.test(state) || /^(?:waiting|blocked|permission|approval|needs_input)$/.test(a.state)
    || /(?:^|[;&|]\s*|["'])\s*(?:sleep|start-sleep|orca orchestration ask)\b/i.test(command)
    || blocked.test(command.slice(0, 50)) || (a.state !== 'working' && blocked.test(String(a.lastAssistantMessage || '').slice(-200)));
  const tool = a.toolName && !/^(?:wait|sleep|idle|unknown)$/i.test(a.toolName);
  const active = a.state === 'working' && (tool || /\b(?:building|testing|running (?:tests|build))\b/i.test(state));
  if (!paused && !active) return null;
  return { id, worker: createHash('sha256').update(a.address).digest('hex').slice(0, 16), kind: paused ? 'wait' : 'work' };
}

// 인접한 두 표본이 일치할 때만 그 사이를 센다. 재시작, 조회 실패와 긴 공백은 이어 붙이지 않는다.
function sampler(dir) {
  const folder = path.join(dir, '.activity');
  let previous = new Map();
  return (agents, now = Math.floor(Date.now() / 1000)) => {
    const next = new Map(), byDay = new Map();
    for (const agent of agents) {
      const obs = observe(agent);
      if (!obs) continue;
      const last = previous.get(obs.worker);
      next.set(obs.worker, { ...obs, at: now });
      if (!last || last.id !== obs.id || last.kind !== obs.kind || now <= last.at || now - last.at > 60) continue;
      for (let start = last.at; start < now;) {
        const day = kstDay(start), end = Math.min(now, startOf(day) + DAY);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(JSON.stringify({ ...obs, start, end }));
        start = end;
      }
    }
    previous = next;
    if (byDay.size) fs.mkdirSync(folder, { recursive: true });
    for (const [day, lines] of byDay) fs.appendFileSync(path.join(folder, day + '.jsonl'), lines.join('\n') + '\n');
  };
}

function periodsFor(dir, date, events, limit) {
  const current = new Map(), result = new Map();
  const changes = rows => rows.filter(e => e.kind === 'task' && typeof e.id === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(e.t))
    .sort((a, b) => a.t.localeCompare(b.t));
  // 오늘 변화가 없는 작업도 전날의 마지막 상태를 이어받는다.
  for (const file of fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f) && f.slice(0, 10) < date).sort()) {
    for (const e of changes(readLines(path.join(dir, file)))) current.set(e.id, { e, status: e.to, start: 0 });
  }
  function close({ e, status, start }, end) {
    if (start >= end || (status !== running && !waiting.test(status))) return;
    if (!result.has(e.id)) result.set(e.id, { e, periods: [] });
    result.get(e.id).periods.push({ start, end, status });
  }
  for (const e of changes(events)) {
    const at = Math.min(limit, Number(e.t.slice(0, 2)) * 3600 + Number(e.t.slice(3)) * 60);
    const prev = current.get(e.id) || { e, start: 0, status: e.from };
    if (prev.status === e.to && current.has(e.id)) continue;
    close(prev, at);
    current.set(e.id, { e, status: e.to, start: at });
  }
  for (const entry of current.values()) close(entry, limit);
  return result;
}

// 경계마다 실행 중인 워커 집합을 갱신한다. 동일 워커의 중복 관측은 한 번만 센다.
// 잠자기와 장부의 명시적 대기는 해당 과업 전체에, 입력 대기는 해당 워커에만 적용한다.
function measure(ranges, segments) {
  const points = [];
  for (const r of ranges) {
    if (r.start >= r.end) continue;
    points.push({ at: r.start, r, delta: 1 }, { at: r.end, r, delta: -1 });
  }
  points.sort((a, b) => a.at - b.at);
  const sum = zero(), counts = new Map();
  let prev = 0;
  for (const { at, r, delta } of points) {
    const seconds = at - prev;
    if (seconds && counts.size) {
      const workers = [...counts.keys()].filter(k => k.startsWith('work:') && !counts.has('wait:' + k.slice(5)));
      const kind = counts.has('blocked') ? 'wait' : workers.length ? 'work'
        : [...counts.keys()].some(k => k.startsWith('wait:')) ? 'wait' : 'unknown';
      sum.elapsed += seconds;
      sum[kind] += seconds;
      if (kind === 'work') sum.worker += seconds * workers.length;
      if (segments) {
        const last = segments.at(-1);
        if (last && last.end === prev && last.kind === kind) last.end = at;
        else segments.push({ start: prev, end: at, kind });
      }
    }
    const key = r.kind + (r.worker ? ':' + r.worker : '');
    const n = (counts.get(key) || 0) + delta;
    if (n) counts.set(key, n); else counts.delete(key);
    prev = at;
  }
  return sum;
}

function daily(dir, date, events, now, power) {
  const base = startOf(date), limit = Math.min(DAY, Math.max(0, now - base));
  const tasks = new Map(), all = [];
  if (!Number.isFinite(base) || !fs.existsSync(dir)) return { tasks, totals: zero() };
  const evidence = new Map();
  for (const x of readLines(path.join(dir, '.activity', date + '.jsonl'))) {
    if (!['work', 'wait'].includes(x.kind) || !/^[a-f0-9]{16}$/.test(x.worker) ||
        !Number.isInteger(x.start) || !Number.isInteger(x.end) || x.end - x.start > 60) continue;
    if (!evidence.has(x.id)) evidence.set(x.id, []);
    evidence.get(x.id).push(x);
  }
  const sleep = power.filter(x => x.start < base + limit && x.end > base);
  for (const [id, { e, periods }] of periodsFor(dir, date, events, limit)) {
    const segments = [], time = { ...zero(), periods, segments };
    for (const p of periods) {
      const ranges = [{ ...p, kind: p.status === running ? 'unknown' : 'blocked' }];
      for (const x of [...sleep, ...(evidence.get(id) || [])]) {
        const start = Math.max(p.start, x.start - base), end = Math.min(p.end, x.end - base);
        if (start < end) ranges.push({ start, end, kind: x.kind || 'blocked', worker: x.worker });
      }
      const total = measure(ranges, segments);
      Object.assign(p, total);
      for (const key of Object.keys(total)) time[key] += total[key];
      // 합계에서는 다른 과업이 대기 중이어도 동시 작업을 인정한다.
      for (const x of ranges) {
        if (x.kind === 'work' && p.status !== running) continue;
        all.push(x.kind === 'blocked' && x.status ? { ...x, kind: 'wait:task' } : x);
      }
    }
    tasks.set(id, { ...time, project: e.project, title: e.title });
  }
  return { tasks, totals: measure(all) };
}

module.exports = { daily, sleepIntervals, localSleep, sampler, observe, kstDay };
