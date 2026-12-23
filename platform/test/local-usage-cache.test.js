'use strict';
// AP-115: 파일별 캐시를 써도 합계가 전체 읽기와 같은지, 바뀌지 않은 파일은 다시 읽지 않는지 검사한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { scan, usage } = require('../local-usage');

const day = 24 * 3600000;
const claude = (time, n) => JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'assistant',
  message: { usage: { input_tokens: n, output_tokens: 1, cache_read_input_tokens: 2 } } });
const codex = (time, total, last) => JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total, output_tokens: 0 },
    last_token_usage: last == null ? undefined : { input_tokens: last, output_tokens: 0 } } } });
const gemini = (time, n) => JSON.stringify({ messages: [{ timestamp: new Date(time).toISOString(), type: 'gemini',
  tokens: { input: n, output: 1, thoughts: 1 } }] });

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap115-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cache = path.join(home, 'cache-dir', 'usage-cache.json');
  const put = (rel, text) => {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  return { home, cache, put };
}
const uuid = i => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}.jsonl`;
const t0 = Date.parse('2025-03-01T00:00:00Z');

test('캐시를 쓴 합계는 추가·변경·삭제·중복·미래 기록이 있어도 전체 읽기와 같다', t => {
  const { home, cache, put } = setup(t);
  const a = put('.claude/projects/p1/' + uuid(1), [claude(t0, 10), claude(t0 + 1000, 20)].join('\n'));
  // 이어 쓴 세션: 같은 기록이 다른 파일에 다시 나온다. 파일을 넘는 중복 제거가 캐시에서도 같아야 한다.
  put('.claude/projects/p2/' + uuid(2), [claude(t0, 10), claude(t0 + day, 5)].join('\n'));
  // Codex는 키가 누적값이라 어느 파일이 먼저인지에 따라 합계가 달라진다.
  put('.codex/sessions/2025/03/01/rollout-a.jsonl', [codex(t0, 100), codex(t0 + 1000, 130, 7)].join('\n'));
  put('.codex/sessions/2025/03/01/rollout-b.jsonl', [codex(t0, 100), codex(t0 + 1000, 130, 30)].join('\n'));
  put('.gemini/tmp/x/chats/session-a.json', gemini(t0, 3));
  // 아직 오지 않은 시각의 기록이 있는 파일은 캐시하지 않는다.
  const soon = Date.now() + 3600000;
  put('.claude/projects/p3/' + uuid(3), [claude(t0, 1), claude(soon, 4)].join('\n'));

  const check = label => {
    const stats = {};
    const cached = scan(home, { cache, stats });
    assert.deepEqual(cached, scan(home), label);
    return { cached, stats };
  };
  const first = check('처음 읽기');
  assert.equal(first.stats.read, 6);
  assert.ok(fs.existsSync(cache));
  assert.ok(first.cached.Claude['2025-03-01'] > 0 && first.cached.Codex['2025-03-01'] > 0 && first.cached.Gemini['2025-03-01'] > 0);
  const again = check('바뀐 것이 없을 때');
  assert.deepEqual(again.stats, { cached: 5, read: 1 }, '미래 기록이 있는 파일만 다시 읽어야 한다');

  fs.appendFileSync(a, '\n' + claude(t0 + 2 * day, 7));
  check('파일에 기록을 더한 뒤');
  put('.claude/projects/p1/' + uuid(4), claude(t0 + 3 * day, 9));
  put('.codex/sessions/2025/03/02/rollout-c.jsonl', [codex(t0 + day, 200), codex(t0 + day + 1000, 260)].join('\n'));
  check('파일을 추가한 뒤');
  fs.rmSync(path.join(home, '.codex/sessions/2025/03/01/rollout-a.jsonl'));
  const removed = check('파일을 지운 뒤');
  // 크기는 같고 수정 시각만 다른 경우도 다시 읽는다.
  const text = fs.readFileSync(a, 'utf8').replace('"input_tokens":10', '"input_tokens":11');
  fs.writeFileSync(a, text);
  fs.utimesSync(a, new Date(t0), new Date(t0 + 5000));
  const edited = check('같은 크기로 고친 뒤');
  assert.equal(edited.stats.read, 2);
  assert.notDeepEqual(edited.cached, removed.cached);

  const saved = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(Object.keys(saved.files).length, 6, '지운 파일과 미래 기록 파일은 캐시에 남지 않아야 한다');
  assert.ok(!JSON.stringify(saved).includes(home.replace(/\\/g, '\\\\')) && !JSON.stringify(saved).includes('p1'), '캐시에 경로가 그대로 남았다');

  // 깨진 캐시나 다른 버전은 버리고 전부 다시 읽는다.
  fs.writeFileSync(cache, '{"version":1,"home":');
  assert.equal(check('깨진 캐시').stats.read, 7);
  fs.writeFileSync(cache, JSON.stringify({ ...saved, version: 0 }));
  assert.equal(check('다른 버전').stats.read, 7);
});

test('바뀌지 않은 파일은 다시 읽지 않는다', t => {
  const { home, cache, put } = setup(t);
  const files = Array.from({ length: 20 }, (_, i) =>
    put(`.claude/projects/p${i % 3}/${uuid(i)}`, Array.from({ length: 50 }, (_, j) => claude(t0 + (i * 100 + j) * 1000, 1)).join('\n')));
  scan(home, { cache });

  const changed = files[7];
  fs.appendFileSync(changed, '\n' + claude(t0 + 9 * day, 2));
  const readSync = fs.readSync, read = new Map();
  const fdPath = new Map(), openSync = fs.openSync, closeSync = fs.closeSync;
  fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); fdPath.set(fd, path.resolve(String(p))); return fd; };
  fs.closeSync = fd => { closeSync(fd); };
  fs.readSync = (fd, ...a) => { const n = readSync(fd, ...a); const p = fdPath.get(fd) ?? '?'; read.set(p, (read.get(p) ?? 0) + n); return n; };
  let result;
  try { result = scan(home, { cache }); } finally { Object.assign(fs, { readSync, openSync, closeSync }); }

  // 내용을 읽은 기록 파일은 바뀐 파일 하나뿐이고, 그 파일의 전체 크기만큼 읽었다.
  const sessions = [...read.keys()].filter(p => p.endsWith('.jsonl'));
  assert.deepEqual(sessions, [path.resolve(changed)]);
  assert.equal(read.get(path.resolve(changed)), fs.statSync(changed).size);
  assert.equal(result.Claude['2025-03-10'], 2 + 2 + 1);
  assert.deepEqual(result, scan(home));
});

test('서버용 읽기(Worker)도 캐시 파일을 만들고 같은 합계를 돌려준다', async t => {
  const { home, cache, put } = setup(t);
  put('.claude/projects/p1/' + uuid(1), [claude(t0, 10), claude(t0 + 1000, 20)].join('\n'));
  const u = usage({ home, cache, wait: 0, ttl: 0, timeout: 60000 });
  await u.snapshot();
  await u.idle();
  const first = await u.snapshot();
  await u.idle();
  assert.equal(first.ready, true);
  assert.deepEqual(first.totals, scan(home));
  assert.ok(fs.existsSync(cache), 'Worker가 캐시 파일을 만들지 않았다');
  assert.deepEqual((await u.snapshot()).totals, first.totals);
  await u.idle();
});
