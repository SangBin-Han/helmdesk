'use strict';
const { key } = require('./task-state');

const services = ['Codex', 'Claude', 'Gemini'];

// 한 기간의 검증된 프로젝트·작업·실제 서비스별 합계만 받는다.
// 일계와 주계는 독립된 스냅샷이다. 입력에는 캐시, 출력에는 추론이 이미 포함된다.
// 설치본에는 이 계약을 충족하는 출처가 없어 기본값은 수집 안 함이다.
function tokenMetrics(projects, snapshots = {}) {
  const tasks = new Map();
  const names = new Set(), repeated = new Set();
  for (const p of projects) {
    if (names.has(p.name)) repeated.add(p.name);
    names.add(p.name);
  }
  for (const p of projects) {
    for (const t of p.tasks.concat(p.archived || [])) {
      const id = key(p.name, t.id);
      const ambiguous = repeated.has(p.name) || tasks.has(id) || t.transfer || t.dateIssue || p.conflicts?.has(t.id);
      tasks.set(id, ambiguous ? null : t.status);
    }
  }
  const day = summarize(snapshots.day, tasks);
  const week = summarize(snapshots.week, tasks);
  return services.map(service => ({ service, day: day.get(service), week: week.get(service) }));
}

function summarize(snapshot, tasks) {
  const rows = snapshot?.rows || [];
  const samples = new Map(), groups = new Map();
  const group = r => key(key(r.project, r.task), r.actualService);
  for (const r of rows) {
    samples.set(r.sample, (samples.get(r.sample) || 0) + 1);
    groups.set(group(r), (groups.get(group(r)) || 0) + 1);
  }
  const result = new Map();
  for (const service of services) {
    let partial = rows.some(r => !services.includes(r.actualService));
    const completed = [];
    let total = 0, measured = false;
    for (const r of rows) {
      if (r.actualService !== service) continue;
      const status = tasks.get(key(r.project, r.task));
      if (!status || !r.project || !r.task || !r.sample || samples.get(r.sample) !== 1 ||
          groups.get(group(r)) !== 1 || r.complete !== true ||
          ![r.input, r.output].every(n => Number.isSafeInteger(n) && n >= 0) ||
          !Number.isSafeInteger(r.input + r.output)) {
        partial = true;
        continue;
      }
      const value = r.input + r.output;
      total += value;
      measured = true;
      if (status === '끝남') completed.push(value);
    }
    completed.sort((a, b) => a - b);
    const n = completed.length, mid = Math.floor(n / 2);
    const median = !n ? null : n % 2 ? completed[mid] : (completed[mid - 1] + completed[mid]) / 2;
    const known = measured && Number.isSafeInteger(total);
    const state = !snapshot ? 'off' : !measured ? 'unknown' :
      partial || !known || snapshot.complete !== true ? 'partial' : 'ok';
    result.set(service, { state, usage: known ? total : null, median, n: measured ? n : null });
  }
  return result;
}

module.exports = { tokenMetrics };
