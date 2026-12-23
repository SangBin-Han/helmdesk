'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Worker, parentPort, workerData } = require('node:worker_threads');

// 키와 구분자는 고정된 값과 바이트 단위로만 대조한다. 본문과 모델명은 저장하지 않는다.
const pair = { input_tokens: 'input', output_tokens: 'output' };
const schemas = {
  Codex: { timestamp: 'time', type: '=event_msg', payload: { type: '=token_count',
    info: { total_token_usage: pair, last_token_usage: { input_tokens: 'lastIn', output_tokens: 'lastOut' } } } },
  Claude: { timestamp: 'time', type: '=assistant', message: { usage: { ...pair,
    cache_creation_input_tokens: 'create', cache_read_input_tokens: 'read' } } },
  Gemini: { messages: [{ timestamp: 'time', type: '=gemini',
    tokens: { input: 'input', output: 'output', thoughts: 'thoughts' } }] },
};
const invalid = () => { throw new Error('invalid record'); };

// JSONL 한 행 또는 Gemini 문서가 끝까지 유효해야 반영한다. 문자열과 숫자는 청크 경계를 넘을 수 있다.
function parser(service, accept) {
  const multi = service === 'Gemini';
  let stack, row, pending, mode, escape, hex, choices, pos, value, field, root, bad;
  function reset() {
    stack = []; row = {}; pending = []; mode = ''; root = bad = false;
  }
  reset();
  function commit() {
    if (!bad && root && !stack.length && !mode) {
      if (multi) pending.forEach(accept);
      else accept(row);
    }
    reset();
  }
  function scalar() {
    if (mode === 'number' && !/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(value)) invalid();
    if (field) {
      if (mode === 'number' && /^\d+$/.test(value) && Number.isSafeInteger(+value)) row[field] = +value;
      else invalid();
    }
    mode = '';
  }
  function step(c) {
    const top = stack.at(-1);
    if (mode === 'string') {
      if (hex) {
        if (!/[a-fA-F0-9]/.test(String.fromCharCode(c))) invalid();
        hex--; return;
      }
      if (escape) {
        if (c === 117) hex = 4;
        else if (![34,47,92,98,102,110,114,116].includes(c)) invalid();
        escape = false; return;
      }
      if (c < 32) invalid();
      if (c === 34) {
        mode = '';
        const key = choices?.find(k => k.length === pos);
        if (top.state === 'key') {
          if (key && top.seen.has(key)) invalid();
          if (key) top.seen.add(key);
          top.next = key ? top.schema[key] : null;
          top.state = 'colon';
        } else if (field === 'time') row.time = value;
        else if (field && key) row[field] = true;
        return;
      }
      if (c === 92) {
        if (field || (top.schema && top.state === 'key')) invalid();
        escape = true;
      }
      if (choices?.length) choices = choices.filter(k => k.charCodeAt(pos) === c);
      if (field === 'time') {
        if (pos >= 40 || !'0123456789.TZ:+-'.includes(String.fromCharCode(c))) invalid();
        value += String.fromCharCode(c);
      }
      pos++; return;
    }
    if (mode === 'number') {
      if (c > 32 && ![44,93,125].includes(c)) {
        if (value.length >= 64 || !'0123456789eE+-.trufalsn'.includes(String.fromCharCode(c))) invalid();
        // 범위 밖 숫자는 문법만 검사하고 자릿값은 버린다.
        value += !field && c >= 49 && c <= 57 ? '1' : String.fromCharCode(c); return;
      }
      scalar();
    }
    if ([9,10,13,32].includes(c)) return;
    if (c === 125 || c === 93) {
      if (!top || top.close !== c || !['first','comma'].includes(top.state)) invalid();
      if (top.schema === schemas.Gemini.messages[0]) pending.push(row);
      stack.pop(); return;
    }
    if (top?.state === 'comma') {
      if (c !== 44) invalid();
      top.state = 'more'; return;
    }
    if (top?.state === 'colon') {
      if (c !== 58) invalid();
      top.state = 'value'; return;
    }
    field = null; value = ''; choices = null; pos = hex = 0; escape = false;
    if (top?.close === 125 && top.state !== 'value') {
      if (c !== 34) invalid();
      top.state = 'key'; mode = 'string';
      if (top.schema) choices = Object.keys(top.schema);
      return;
    }
    if (!top && (root || c !== 123)) invalid();
    const schema = !top ? schemas[service] : top.close === 93 ? top.schema?.[0] : top.next;
    root = true;
    if (top) top.state = 'comma';
    if (c === 123 || c === 91) {
      if (stack.length >= 96 || (schema && (typeof schema !== 'object' || Array.isArray(schema) !== (c === 91)))) invalid();
      if (schema === schemas.Gemini.messages[0]) row = {};
      stack.push({ close: c + 2, state: 'first', schema, seen: schema && new Set() });
    } else if (c === 34) {
      mode = 'string'; field = schema;
      if (field && field !== 'time') {
        if (typeof field !== 'string' || !field.startsWith('=')) invalid();
        choices = [field.slice(1)];
      }
    } else {
      if (schema && (typeof schema !== 'string' || schema === 'time' || schema.startsWith('='))) invalid();
      mode = 'number'; field = schema;
      step(c);
    }
  }
  return {
    write(buf) {
      for (let i = 0; i < buf.length; i++) {
        const c = buf[i];
        if (!bad && mode === "string" && !choices?.length && field !== "time" && !hex && !escape && c >= 32 && c !== 34 && c !== 92) { pos++; continue; }
        if (!multi && c === 10) commit();
        else if (!bad) {
          try { step(c); } catch { bad = true; }
        }
      }
    },
    end: commit,
  };
}

function add(days, date, n) {
  days[date] = (days[date] ?? 0) + n;
}
// 한 파일의 유효한 기록을 중복 제거 전에 emit(time, input, output, keyUsage, usage)로 넘긴다.
// 중복 판정은 파일을 넘어서 하므로(같은 기록이 이어 쓴 세션에 다시 나온다) apply()가 따로 한다.
// 아직 오지 않은 시각의 기록은 건너뛰고 future()로 알린다. 그런 파일은 시간이 지나면 결과가 바뀌므로 캐시하지 않는다.
function records(service, emit, future = () => {}) {
  let previous;
  return parser(service, r => {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(r.time)) return;
    const time = Date.parse(r.time);
    if (Number.isFinite(time) && time > Date.now()) { future(); return; }
    if (!Number.isFinite(time) ||
        new Date(r.time.slice(0, 10)).toISOString().slice(0,10) !== r.time.slice(0,10)) return;
    const total = r.input + r.output;
    if (!Number.isSafeInteger(total)) return;
    let usage;
    if (service === 'Codex') {
      if (!r['=event_msg'] || !r['=token_count']) return;
      const last = r.lastIn + r.lastOut;
      // 누적값이 그대로인 한도 갱신은 제외한다. 첫 기록의 과거 누적분은 이 날짜에 넣지 않는다.
      const delta = previous == null ? null : total - previous;
      if (delta != null && delta <= 0) return;
      previous = total;
      usage = Number.isSafeInteger(last) ? last : delta;
      if (usage > total || (delta != null && usage > delta)) return;
    } else if (service === 'Claude') {
      if (!r['=assistant']) return;
      usage = total + (r.create ?? 0) + (r.read ?? 0);
    } else {
      if (!r['=gemini']) return;
      usage = total + (r.thoughts ?? 0);
    }
    if (!Number.isSafeInteger(usage)) return;
    emit(time, r.input, r.output, service === 'Codex' ? total : usage, usage);
  });
}
function apply(days, seen, time, input, output, keyUsage, usage) {
  const key = [time, input, output, keyUsage].join('/');
  if (seen.has(key)) return;
  seen.add(key);
  add(days, new Date(time + 9 * 3600000).toISOString().slice(0,10), usage);
}
function reader(service, days, seen) {
  return records(service, (...r) => apply(days, seen, ...r));
}

// 고정된 폴더 깊이와 파일 형식만 허용한다. 링크와 특수 파일은 건너뛴다.
function* files(dir, [match, ...rest]) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!match.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (rest.length && entry.isDirectory()) yield* files(file, rest);
      if (!rest.length && entry.isFile()) yield file;
    }
  } catch { /* 이 폴더는 미확인 */ }
}
// 파일별 결과 캐시(AP-115). 경로 + 크기 + 수정 시각이 같으면 파일을 다시 읽지 않고 저장해 둔 기록을 쓴다.
// 기록은 중복 제거 전 값(파일마다 [time, input, output, keyUsage, usage]를 이어 붙인 숫자 배열)이라 합계는 전체 읽기와 같다.
// 경로와 홈 폴더는 해시로만 저장한다. 캐시가 없거나 깨졌거나 버전이 다르면 전부 다시 읽는다. 쓰기 실패는 무시한다.
const CACHE_VERSION = 1;
const digest = s => require('node:crypto').createHash('sha256').update(s).digest('hex');
function loadCache(file, home) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c?.version === CACHE_VERSION && c.home === digest(home) && c.files && typeof c.files === 'object') return c.files;
  } catch { /* 캐시 없음 */ }
  return {};
}
function saveCache(file, home, entries) {
  const tmp = `${file}.${process.pid}.${require('node:worker_threads').threadId}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, home: digest(home), files: entries }));
    fs.renameSync(tmp, file);
  } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* 무시 */ } }
}
const usable = (hit, stat) => hit && typeof hit === 'object' && hit.s === stat.size && hit.m === stat.mtimeMs &&
  Array.isArray(hit.r) && hit.r.length % 5 === 0 && hit.r.every(Number.isSafeInteger);

// opts.cache: 캐시 파일 경로(없으면 캐시를 쓰지 않는다). opts.stats: 넘기면 읽은 파일 수(read)와 캐시로 넘긴 파일 수(cached)를 센다.
function scan(home, { cache, stats } = {}) {
  const old = cache ? loadCache(cache, home) : {}, kept = {};
  let changed = false;
  const result = {};
  const patterns = {
    Codex: [/^\.codex$/, /^sessions$/, /^\d{4}$/, /^\d\d$/, /^\d\d$/, /^rollout-.*\.jsonl$/],
    Claude: [/^\.claude$/, /^projects$/, /./, /^[a-f0-9-]{36}\.jsonl$/i],
    Gemini: [/^\.gemini$/, /^tmp$/, /./, /^chats$/, /^session-.*\.json$/],
  };
  const buf = Buffer.alloc(65536);
  for (const [service, pattern] of Object.entries(patterns)) {
    const days = result[service] = {}, seen = new Set();
    for (const file of files(home, pattern)) {
      let fd, rows = [];
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        const key = cache && digest(file), hit = cache && Object.hasOwn(old, key) ? old[key] : null;
        if (usable(hit, stat)) {
          rows = hit.r;
          kept[key] = hit;
          if (stats) stats.cached = (stats.cached ?? 0) + 1;
          continue;
        }
        if (stats) stats.read = (stats.read ?? 0) + 1;
        changed = true;
        let future = false;
        const stream = records(service, (...r) => rows.push(...r), () => { future = true; });
        let left = stat.size;
        while (left > 0) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, left));
          if (!n) break;
          stream.write(buf.subarray(0, n));
          left -= n;
        }
        if (!left) {
          stream.end();
          if (cache && !future) kept[key] = { s: stat.size, m: stat.mtimeMs, r: rows };
        }
      } catch { /* 파일명과 오류 내용은 내보내지 않는다. */ }
      finally {
        if (fd !== undefined) fs.closeSync(fd);
        // 읽다가 실패해도 그때까지 받은 기록은 전체 읽기처럼 반영한다. 순서도 전체 읽기와 같다.
        for (let i = 0; i < rows.length; i += 5) apply(days, seen, rows[i], rows[i + 1], rows[i + 2], rows[i + 3], rows[i + 4]);
      }
    }
  }
  buf.fill(0);
  // 지워진 파일의 항목은 kept에 들어가지 않아 빠진다. 바뀐 것이 없으면 다시 쓰지 않는다.
  if (cache && (changed || Object.keys(old).length !== Object.keys(kept).length)) saveCache(cache, home, kept);
  return result;
}

// 읽기는 Worker에서 하고 요청은 기다리지 않는다(AP-112). 직전 결과를 바로 돌려주고, 오래됐으면 뒤에서 다시 읽는다.
// 아직 한 번도 읽지 못했으면 wait 밀리초만 기다리고 빈 결과(ready: false)를 돌려준다. 화면에는 미확인으로 보인다.
// 다시 읽기는 한 번에 하나만 하고, timeout을 넘기면 Worker를 끝낸다. 실패해도 직전 결과는 그대로 둔다.
const num = (v, d) => (v != null && v !== '' && Number.isFinite(+v) && +v >= 0 ? +v : d);
// 설정은 읽을 때마다 opts에서 가져온다. 없는 값은 환경 변수(USAGE_*_MS), 그다음 기본값을 쓴다.
function usage(opts = {}) {
  const env = process.env;
  const ttl = () => num(opts.ttl ?? env.USAGE_TTL_MS, 300000);
  const wait = () => num(opts.wait ?? env.USAGE_WAIT_MS, 1000);
  const timeout = () => num(opts.timeout ?? env.USAGE_TIMEOUT_MS, 600000);
  // 파일별 캐시 경로(AP-115). 지정하지 않으면 캐시 없이 전부 읽는다.
  const cache = () => { const c = opts.cache ?? env.USAGE_CACHE_FILE; return typeof c === 'string' && c ? c : null; };
  let last = null, tried = -Infinity, running = null;
  function refresh() {
    tried = Date.now();
    running = new Promise(resolve => {
      let done = false, timer;
      const finish = r => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      // Worker를 만들지 못하면(권한 모델, 복제할 수 없는 값) 실패로 처리하고 다음 읽기를 막지 않는다.
      try {
        const worker = new Worker(__filename, { workerData: { usage: opts.home ?? require('node:os').homedir(), cache: cache() } });
        timer = setTimeout(() => { finish(null); worker.terminate().catch(() => {}); }, timeout());
        worker.once('message', r => finish(r && typeof r === 'object' ? r : null));
        worker.once('error', () => finish(null));
        worker.once('exit', () => finish(null));
      } catch { finish(null); }
    }).then(r => {
      if (r) last = r;
      tried = Date.now(); // 다음 읽기는 이번 읽기가 끝난 뒤 ttl이 지나야 시작한다.
      running = null;
    });
    return running;
  }
  function snapshot() {
    if (!running && Date.now() - tried >= ttl()) refresh();
    if (last) return Promise.resolve({ totals: last, ready: true });
    if (!running) return Promise.resolve({ totals: {}, ready: false });
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ totals: {}, ready: false }), wait());
      running.then(() => { clearTimeout(timer); resolve(last ? { totals: last, ready: true } : { totals: {}, ready: false }); });
    });
  }
  return { snapshot, idle: () => running || Promise.resolve() };
}
// 서버가 쓰는 읽기는 캐시를 <루트>/runtime/usage-cache.json에 둔다. runtime/은 git과 배포 zip에서 빠진다.
const shared = usage({ get cache() {
  return process.env.USAGE_CACHE_FILE || path.join(path.resolve(process.env.AI_TEAM_ROOT || path.join(__dirname, '..')), 'runtime', 'usage-cache.json');
} });
const snapshot = () => shared.snapshot();
function measured(rows, dates, totals) {
  return rows.map(({ service }) => {
    function period(range) {
      const values = range.map(day => totals[service]?.[day]).filter(n => n != null);
      const sum = values.reduce((a,b) => a+b, 0);
      const known = values.length && Number.isSafeInteger(sum);
      return { state: known ? 'partial' : 'unknown', usage: known ? sum : null, median: null, n: null };
    }
    return { service, day: period(dates.slice(-1)), week: period(dates) };
  });
}
if (parentPort && typeof workerData?.usage === 'string') parentPort.postMessage(scan(workerData.usage, { cache: typeof workerData.cache === 'string' ? workerData.cache : null }));
module.exports = { snapshot, usage, measured, reader, scan };
