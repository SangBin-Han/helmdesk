'use strict';
const fs = require('node:fs'),
  crypto = require('node:crypto'),
  path = require('node:path');
const { safe, snapshot, received, fail, lineDiff, RULE_RE } = require('./guides');
const names = { design: '디자인', dev: '개발', security: '보안' },
  roles = Object.keys(names);
const launch = { design: 'worker', dev: 'review', security: 'security' };
const approved = {
  design: '49f9e4fcfd8df9cf360f28ca5b95b1d0a5679ef02ca7726ce74881e31d89773f',
  dev: '0fa3a292664c5ffffcdd8468c730a537e6bf104a05fd492192e392b116e9919a',
  security: '2936ae2a40f62e1138e60ad2aaf0710c76025b2ca9b76e9e1ee42a047487afae',
};
const legacy = {
  design: '412f6e5e9a59a20978bf3b740fa451e111795fed1cb0fe38673365a856677604',
  dev: '2c41dbc1b02652f0df1edc649accd2a6b4f46476fb922321e1eab06551a2c272',
  security: '6650fc86b29724ca3517a94669c8aea7e3042eaa1ad02074aacb073ef6e91960',
};
const hash = (x) => crypto.createHash('sha256').update(x).digest('hex');
const id = () => crypto.randomBytes(16).toString('hex');
const validId = (x) => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
const validName = (x) =>
  typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(x) && !/^(con|prn|aux|nul|com\d|lpt\d)(-|$)/i.test(x);
const conflict = () => fail(409, '대상이나 내용이 달라졌습니다. 다시 조회하고 확인하세요.');
function field(x, max = 2000) {
  if (typeof x !== 'string' || !x.isWellFormed() || x.includes('\0')) fail(400, '입력 형식을 확인하세요.');
  if (x.length > max) fail(413, '입력 길이를 줄여 주세요.');
  return x;
}
function registry(root) {
  const table = snapshot(root, 'projects.md'),
    rows = new Map();
  if (table.text === null) fail(503, '등록 정보를 읽지 못했습니다.');
  const lines = table.text.split(/(?<=\n)/);
  let owner = '',
    header = false,
    separator = false;
  lines.forEach((line, i) => {
    if (!line.includes('|')) return;
    if (!line.startsWith('|')) conflict();
    const cells = line.trimEnd().split('|'),
      [, project, ledger, scope, , , lead = ''] = cells.map((s) => s.trim());
    if (project === '프로젝트') {
      if (
        header ||
        rows.size ||
        !['장부', '작업 목록'].includes(ledger) ||
        cells.map((s) => s.trim()).join('|') !== `|프로젝트|${ledger}|다루는 범위|PM 터미널|PM 상태|팀장|`
      )
        conflict();
      header = true;
      return;
    }
    if (/^-+$/.test(project)) {
      if (
        !header ||
        separator ||
        rows.size ||
        cells.length !== 8 ||
        cells.at(-1) !== '' ||
        cells.slice(1, -1).some((s) => !/^:?-{3,}:?$/.test(s.trim()))
      )
        conflict();
      separator = true;
      return;
    }
    if (header && !separator) conflict();
    if (
      !validName(project) ||
      rows.has(project) ||
      ![7, 8].includes(cells.length) ||
      cells.at(-1) !== '' ||
      !['ledger/' + project + '.md', '`ledger/' + project + '.md`'].includes(ledger)
    )
      fail(409, '등록 행 형식 또는 중복을 확인하세요.');
    const on = !lead || lead === '없음' ? [] : lead.split('·').map((s) => s.trim());
    if (on.some((x) => !Object.values(names).includes(x)) || new Set(on).size !== on.length)
      fail(409, '등록된 팀장 칸을 확인하세요.');
    if (!owner && scope.includes('`harness/`')) owner = project;
    rows.set(project, {
      terminal: cells[4].trim(),
      pmState: cells[5].trim(),
      rawScope: scope,
      scope: scope
        .replace(/`[^`]*`/g, '')
        .replace(/(?:[A-Za-z]:)?[\\/]\S+/g, '')
        .trim(),
      on,
      updated(enabled) {
        const value =
          roles
            .filter((r) => enabled.has(names[r]))
            .map((r) => names[r])
            .join('·') || '없음';
        const copy = lines.slice();
        cells.splice(6, cells.length === 7 ? 0 : 1, ' ' + value + ' ');
        copy[i] = cells.join('|') + line.slice(line.trimEnd().length);
        return copy.join('');
      },
    });
  });
  if (header && !separator) conflict();
  return { table, rows, owner };
}
function settings(role) {
  try {
    const args = require('./config').launchArgs(launch[role]);
    return { model: args[3] || '서비스 기본값', effort: args[5] || '서비스 기본값' };
  } catch {
    return { model: '설정 오류', effort: '설정 오류' };
  }
}
function inspect(root, reg, project, role) {
  if (!validName(project) || !roles.includes(role)) fail(400, '프로젝트와 역할을 확인하세요.');
  const row = reg.rows.get(project);
  if (!row) fail(404, '등록된 프로젝트가 없습니다.');
  const enabled = row.on.includes(names[role]),
    base = 'standards/' + project + '/' + role;
  const standard = base + '.md',
    log = base + '-log.md',
    rule = 'harness/' + role + '-lead.md';
  const pending = received(root);
  const doc = snapshot(root, standard),
    record = snapshot(root, log),
    guide = snapshot(root, rule);
  const waiting = [standard, log, rule, 'projects.md'].some((x) => pending.has(x));
  const state = waiting ? 'pending' : doc.text?.trim() ? 'ready' : 'missing';
  // AP-81: 승인된 해시는 LF 기준이다. Windows의 git은 규칙 파일을 CRLF로 내려받을 수 있어 줄바꿈을 맞춘 뒤 비교한다.
  const guideHash = guide.text == null ? null : hash(guide.text.replace(/\r\n/g, '\n'));
  const compatible =
    !waiting && (guideHash === approved[role] || (project === 'mission-control' && guideHash === legacy[role]));
  const reason = waiting
    ? '수신 확인 대기'
    : !compatible
    ? '기준과 기록 경로가 맞지 않습니다. 다른 프로젝트와 역할을 선택하세요.'
    : !enabled
    ? '팀장이 꺼져 있습니다.'
    : state !== 'ready'
    ? '기준이 없습니다.'
    : '';
  const version = hash(JSON.stringify([project, role, reg.table.key, doc.key, record.key, guide.key, waiting]));
  return {
    doc,
    guide,
    record,
    info: {
      role,
      enabled,
      state,
      compatible,
      reason,
      version,
      standard,
      log,
      documentHash: doc.hash,
      logHash: record.hash,
      pendingPaths: [standard, log, rule, 'projects.md'].filter((rel) => pending.has(rel)),
      mtime: doc.mtime ?? null,
      ...settings(role),
    },
  };
}
function mkdir(root, rel) {
  const dir = safe(root, rel, true);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return safe(root, rel, true);
}
function exclusive(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    return fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function acquire(root, rel, op) {
  const stat = exclusive(safe(root, rel), op);
  const key = [stat.dev, stat.ino, stat.mtimeMs, hash(op)].join('/');
  if (snapshot(root, rel).key !== key) conflict();
  return key;
}
const ops = 'settings/team-operations/';
function journal(root, op, phase, value = {}) {
  exclusive(safe(root, ops + op + '/' + phase), JSON.stringify(value));
}
const fence = 'settings/team-publish.run';
function blocked(root) {
  return [fence, 'settings/sync.run'].some((rel) => fs.existsSync(safe(root, rel)));
}
function dirKey(root, rel) {
  const st = fs.lstatSync(rel ? safe(root, rel, true) : root, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) conflict();
  return st ? [st.dev, st.ino, st.birthtimeMs].join('/') : null;
}
// Pin the complete authorization set, including absent parents. Only our own
// verified creations may advance the expected identities during a batch.
function dependencies(root, reg, change) {
  const docs = [reg.table],
    { b } = change;
  if (b.enabled === false) {
    // Assignment ownership depends on every registered ledger read by teamActivity.
    for (const project of reg.rows.keys()) docs.push(snapshot(root, 'ledger/' + project + '.md'));
  }
  for (const state of [change, change.from, ...(change.missing || [])]) {
    if (!state) continue;
    docs.push(state.doc, state.record, state.guide, state.source);
  }
  if (b.action === 'recover') docs.push(...change.evidence);
  const files = new Map(),
    dirs = new Map([['', dirKey(root, '')]]);
  for (const doc of docs.filter(Boolean)) {
    files.set(doc.rel, doc.key);
    const parts = doc.rel.split('/');
    parts.pop();
    if (b.action === 'ask' && doc.rel === change.doc.rel) parts.push('requests');
    for (let n = 1; n <= parts.length; n++) {
      const rel = parts.slice(0, n).join('/');
      dirs.set(rel, dirKey(root, rel));
    }
  }
  return { files, dirs };
}
function guardBatch(root, entries, op) {
  const files = new Map(),
    dirs = new Map();
  for (const entry of entries) {
    for (const [m, items] of [
      [files, entry.files],
      [dirs, entry.dirs],
    ]) {
      for (const [rel, key] of items) {
        if (m.has(rel) && m.get(rel) !== key) conflict();
        m.set(rel, key);
      }
    }
  }
  const checkDirs = () => {
    for (const [rel, key] of dirs) if (dirKey(root, rel) !== key) conflict();
  };
  function check(moved) {
    checkDirs();
    const pending = received(root);
    for (const [rel, key] of files) {
      if (pending.has(rel.toLowerCase())) conflict();
      if (rel === moved) {
        if (snapshot(root, rel).key !== null) conflict();
      } else if (snapshot(root, rel).key !== key) conflict();
    }
  }
  function prepare(rel) {
    check();
    const parts = rel.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (!dirs.has(parent)) conflict();
      if (dirs.get(parent) === null) {
        checkDirs();
        fs.mkdirSync(safe(root, parent, true), { mode: 0o700 });
        dirs.set(parent, dirKey(root, parent));
      }
    }
  }
  function lock(key) {
    const rel = ops + op;
    dirs.set(rel, dirKey(root, rel));
    const held = snapshot(root, 'settings/sync.run');
    if (held.key !== key) conflict();
    files.set(held.rel, held.key);
    check();
  }
  return { check, checkDirs, lock, prepare, files };
}
// A separate durable fence survives process loss even if the sync lock is aged.
async function publish(root, op, before, text, label, hook, guard, finish) {
  const rel = before.rel,
    dir = ops + op + '/',
    stage = dir + label + '.new',
    backup = dir + label + '.old';
  const old = safe(root, backup),
    tmp = safe(root, stage),
    dest = safe(root, rel);
  exclusive(tmp, text);
  const staged = snapshot(root, stage);
  if (staged.hash !== hash(text)) conflict();
  const intent = { operation: op, rel, key: before.key, hash: staged.hash, staged: staged.key };
  if (label === 'ask') {
    intent.digest = immutable(text);
    journal(root, op, 'receipt', { ...guard.receipt, digest: intent.digest, staged: staged.key });
    const metadata = snapshot(root, dir + 'receipt');
    guard.files.set(metadata.rel, metadata.key);
  }
  if (guard.plan) intent.plan = guard.plan;
  journal(root, op, label + '.intent', intent);
  const intentFile = snapshot(root, dir + label + '.intent');
  function verify(moved = false) {
    guard.check(moved ? rel : undefined);
    if (
      snapshot(root, intentFile.rel).key !== intentFile.key ||
      snapshot(root, stage).key !== staged.key ||
      snapshot(root, backup).key !== (moved ? before.key : null) ||
      received(root).has(rel.toLowerCase()) ||
      snapshot(root, rel).key !== (moved ? null : before.key)
    )
      conflict();
  }
  hook?.('beforeMove', rel);
  verify();
  guard.prepare(rel);
  // Prove exclusive hard-link support in the destination directory before displacement.
  if (before.key) {
    const probe = safe(root, path.posix.join(path.posix.dirname(rel), 'mc13-' + id() + '.probe'));
    fs.linkSync(tmp, probe);
    fs.unlinkSync(probe);
  }
  verify();
  const mark = safe(root, fence);
  const fenceKey = acquire(root, fence, op);
  const checkLocks = () => {
    if (snapshot(root, fence).key !== fenceKey ||
        snapshot(root, 'settings/sync.run').key !== guard.files.get('settings/sync.run')) conflict();
  };
  const release = () => {
    checkLocks();
    fs.unlinkSync(mark);
  };
  let moved = false,
    linked = false;
  try {
    if (before.key) {
      verify();
      checkLocks();
      fs.renameSync(dest, old);
      moved = true;
      hook?.('afterMove', rel);
    }
    verify(moved);
    checkLocks();
    fs.linkSync(tmp, dest);
    linked = true;
    fs.unlinkSync(tmp);
    guard.files.set(rel, staged.key);
    const confirm = () => {
      guard.check();
      if (
        snapshot(root, rel).key !== staged.key ||
        snapshot(root, backup).key !== before.key ||
        snapshot(root, intentFile.rel).key !== intentFile.key
      )
        conflict();
    };
    confirm();
    const proof = { key: staged.key, intent: intentFile.hash };
    journal(root, op, label + '.done', proof);
    const doneFile = snapshot(root, dir + label + '.done');
    if (doneFile.text !== JSON.stringify(proof)) conflict();
    guard.files.set(doneFile.rel, doneFile.key);
    if (roles.includes(label) || label === 'settings') {
      // A missing group of publication files must not look like a skipped action.
      const receipt = { plan: guard.plan, proof: doneFile.hash };
      journal(root, op, label + '.applied', receipt);
      const saved = snapshot(root, dir + label + '.applied');
      if (saved.text !== JSON.stringify(receipt)) conflict();
      guard.files.set(saved.rel, saved.key);
    }
    guard.files.set(intentFile.rel, intentFile.key);
    guard.files.set(backup, before.key);
    // Simulated response loss after a proven commit still leaves usable evidence.
    try {
      hook?.('published', rel);
    } finally {
      confirm();
      // Close the last verified log while still fenced, even if the reply was lost.
      finish?.();
      release();
    }
  } catch (error) {
    if (!linked) {
      try {
        if (moved) {
          guard.checkDirs();
          const copy = snapshot(root, backup);
          checkLocks();
          if (copy.key !== before.key || snapshot(root, rel).key !== null) conflict();
          fs.linkSync(old, safe(root, rel));
          fs.unlinkSync(old);
          if (snapshot(root, rel).key !== copy.key) conflict();
        }
        release();
      } catch {
        fail(409, '교체를 중단했습니다. PM이 원본과 경쟁 파일을 대조할 때까지 변경과 동기화를 보류합니다.');
      }
    }
    if (error.code === 'EEXIST') conflict();
    throw error;
  }
}

function receiptFields(text, project, role, doc, op) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(text);
  if (
    !m ||
    text.includes('\0') ||
    !/^\n?## 문서 부분\n(?:> [^\n]*\n)+\n## 의견\n> \S[^\n]*(?:\n> [^\n]*)*\n?$/.test(m[2])
  )
    return null;
  const fields = Object.create(null);
  for (const line of m[1].split('\n')) {
    const part = /^(status|role|doc|asked_at|decision|operation):[ \t]*(.*)$/.exec(line);
    if (!part || Object.hasOwn(fields, part[1])) return null;
    fields[part[1]] = part[2].trim();
  }
  const { status, asked_at: at, decision, operation } = fields;
  if (
    !['new', 'proposed', 'handled'].includes(status) ||
    fields.role !== names[role] ||
    fields.doc !== doc ||
    !validName(project) ||
    decision === undefined ||
    (status === 'new' && decision !== '') ||
    (decision && !/^D\d+$/.test(decision)) ||
    operation !== op ||
    (op !== undefined && !validId(op)) ||
    !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(at) ||
    !Number.isFinite(Date.parse(at.slice(0, 10))) ||
    new Date(at.slice(0, 10)).toISOString().slice(0, 10) !== at.slice(0, 10)
  )
    return null;
  return fields;
}
function operations(root) {
  const dir = safe(root, 'settings/team-operations', true);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(validId) : [];
}
// Index both independent claims once per scan. A damaged header cannot downgrade
// an already claimed number to a legacy request.
function receiptClaims(root) {
  const claims = new Map();
  for (const op of operations(root)) {
    const dir = ops + op + '/';
    const meta = snapshot(root, dir + 'receipt'), intent = snapshot(root, dir + 'ask.intent');
    if (!meta.key && !intent.key) {
      if (snapshot(root, dir + 'ask.done').key) conflict();
      continue;
    }
    const keys = new Set();
    try {
      const { project, number } = JSON.parse(meta.text);
      if (validName(project) && /^S\d{8}-\d{6}-[a-z0-9]{3}$/.test(number))
        keys.add('standards/' + project + '/requests/' + number + '.md');
    } catch { /* Recover the target from the intent if available. */ }
    try {
      const { rel } = JSON.parse(intent.text);
      if (/^standards\/[a-z0-9-]+\/requests\/S\d{8}-\d{6}-[a-z0-9]{3}\.md$/.test(rel)) keys.add(rel);
    } catch { /* A receipt by itself still reserves its number. */ }
    if (!keys.size) conflict();
    for (const key of keys) claims.set(key, claims.has(key) ? null : op);
  }
  return claims;
}
function routedRequest(root, reg, project, id, text, claims = receiptClaims(root)) {
  const front = text.split('\n---\n', 1)[0];
  const doc = front.match(/^doc:[ \t]*(.*)$/m)?.[1].trim();
  const role =
    RULE_RE.test(doc) && reg.owner === project
      ? 'dev'
      : roles.find((r) => doc === 'standards/' + project + '/' + r + '.md');
  if (!role) return null;
  const op = front.match(/^operation:[ \t]*(.*)$/m)?.[1].trim();
  const fields = receiptFields(text, project, role, doc, op);
  if (!fields || received(root).has(doc) || !snapshot(root, doc).key || inspect(root, reg, project, role).info.reason)
    return null;
  const rel = 'standards/' + project + '/requests/' + id + '.md';
  if (claims.get(rel) !== op) return null;
  if (op) {
    const receipt = create({ root }).operation(op, claims);
    if (receipt.state !== 'completed' || receipt.id !== id || receipt.project !== project) return null;
  }
  return { id, project, status: fields.status, role: fields.role, doc, at: fields.asked_at, decision: fields.decision };
}
function immutable(text) {
  const end = text.indexOf('\n---\n');
  return hash(text.slice(0, end).replace(/^(status|decision):[^\n]*$/gm, '$1:') + text.slice(end));
}
function stageKey(intent) {
  return typeof intent.staged === 'string' &&
    /^\d+\/\d+\/\d+(?:\.\d+)?\/[0-9a-f]{64}$/.test(intent.staged) &&
    intent.staged.endsWith('/' + intent.hash);
}
function historyLine(at, operation, plan, saved, changed) {
  const { role, diff, setting, memo } = plan;
  return '- ' + at + ' 사용자 직접 수정 ' + names[role] + ' ' +
    (saved ? '기준 (+' + diff.added + ' -' + diff.removed + '줄) ' : '') +
    (changed ? (setting ? '켜기 ' : '끄기 ') : '') + operation + ' ' + memo;
}
function create(options) {
  const { root, activity, hook } = options,
    tokens = new Map(),
    running = new Set();
  const clock = options.clock || Date.now;
  const open = () => {
    if (blocked(root)) fail(409, '동기화 또는 복구 확인 중입니다. 계속되면 PM에게 확인하세요.');
  };
  function describe(reg, p, r) {
    try {
      return inspect(root, reg, p, r).info;
    } catch {
      return {
        ...settings(r),
        role: r,
        state: 'error',
        enabled: reg.rows.get(p).on.includes(names[r]),
        reason: '기준 또는 기록 조회 실패',
      };
    }
  }
  // A closure is useful after later writes only if it still binds the original
  // plan and every publication proof. Do not depend on mutable live files then.
  function seal(operation, files) {
    const dir = ops + operation + '/';
    const keys = files.filter(n => n === 'changes' || /\.(intent|done|applied)$/.test(n))
      .sort().map(n => [n, snapshot(root, dir + n).hash]);
    return { operation, evidence: hash(JSON.stringify(keys)) };
  }
  function closeHistory(project, operation) {
    const check = recovery(project, operation, registry(root));
    if (check.missing.length || !check.applied.length) conflict();
    journal(root, operation, 'complete', seal(operation, check.files));
  }
  // A failed change may need only its missing history. Never replay a setting or standard.
  function recovery(project, operation, reg) {
    if (!validId(operation)) conflict();
    const dir = ops + operation + '/';
    const files = fs.readdirSync(safe(root, ops + operation, true)).sort();
    const evidence = [];
    function read(name) {
      const doc = snapshot(root, dir + name);
      evidence.push(doc);
      return doc;
    }
    if (read('complete').key) conflict();
    const change = read('changes');
    const m = JSON.parse(change.text);
    if (!reg.rows.has(project) || project !== m?.project || m.operation !== operation ||
        !Array.isArray(m.plans) || !m.plans.length || new Set(m.plans.map(p => p.role)).size !== m.plans.length)
      conflict();
    // Absence is also a dependency. A later marker must invalidate this confirmation.
    function committed(label, rel, current, original) {
      const stage = read(label + '.new');
      const source = read(label + '.intent'), done = read(label + '.done'), backup = read(label + '.old');
      if (roles.includes(label) || label === 'settings') {
        const receipt = read(label + '.applied');
        if (receipt.text !== (done.key ? JSON.stringify({ plan: change.hash, proof: done.hash }) : null)) conflict();
      }
      if (!source.key) {
        if (done.key || backup.key || stage.key) conflict();
        return false;
      }
      const intent = JSON.parse(source.text);
      if (intent.plan !== change.hash || intent.operation !== operation || intent.rel !== rel ||
          intent.key !== original || !stageKey(intent)) conflict();
      if (!done.key) {
        if (backup.key || stage.key !== intent.staged || current.key === intent.staged) conflict();
        return false;
      }
      const proof = JSON.parse(done.text);
      if (stage.key || proof.intent !== source.hash || proof.key !== intent.staged || backup.key !== original ||
          current.key !== proof.key || current.hash !== intent.hash) conflict();
      return true;
    }
    const missing = [], verified = [], applied = [];
    const settingsSaved = committed('settings', 'projects.md', reg.table, m.originalTable);
    if (settingsSaved && reg.table.hash !== m.table) conflict();
    for (const plan of m.plans) {
      const { doc, record, guide, info } = inspect(root, reg, project, plan.role);
      if (plan.standard !== doc.rel || plan.log !== record.rel || typeof plan.memo !== 'string' ||
          /[\r\n]/.test(plan.memo)) conflict();
      const saved = committed(plan.role, doc.rel, doc, plan.original);
      const changed = settingsSaved && plan.setting !== undefined;
      if ((saved && !plan.writesDoc) || (changed && info.enabled !== plan.setting)) conflict();
      if (!saved && !changed) continue;
      if (info.state === 'pending' || guide.key !== plan.guide || doc.hash !== plan.expected ||
          (!saved && doc.key !== plan.original)) conflict();
      applied.push(plan.role);
      verified.push(doc, record, guide);
      const line = historyLine(m.at, operation, plan, saved, changed);
      const recorded = committed(plan.role + '-log', record.rel, record, plan.key);
      const prefix = plan.role + '-repair-';
      const attempts = new Set(files.filter(n => n.startsWith(prefix)).map(n => n.split('.')[0]));
      let repaired = false;
      for (const label of attempts) {
        if (!validId(label.slice(prefix.length))) conflict();
        if (!committed(label, record.rel, record, plan.key)) continue;
        if (recorded || repaired) conflict();
        repaired = true;
      }
      const repairLine = line + ' (이력 복구)';
      const matches = (record.text || '').split(/\r?\n/).filter(s => s.includes(operation));
      if (recorded || repaired) {
        if (matches.length !== 1 || matches[0] !== (repaired ? repairLine : line)) conflict();
        continue;
      }
      if (record.key !== plan.key || matches.length) conflict();
      missing.push({ doc, record, guide, role: plan.role, line: repairLine });
    }
    // Unknown artifacts must not disappear when a role is removed from the plan.
    if (files.some(n => n !== 'changes' && !evidence.some(x => x.rel === dir + n))) conflict();
    evidence.push(...verified);
    return {
      missing, evidence, files, applied, settingsSaved, planHash: change.hash,
      version: hash(JSON.stringify([reg.table.key, evidence.map(x => [x.rel, x.key]), missing.map(x => x.line)])),
    };
  }
  function incomplete(project, reg) {
    const out = [];
    for (const operation of operations(root)) {
      try {
        const prefix = ops + operation + '/';
        const files = fs.readdirSync(safe(root, ops + operation, true));
        if (!files.some(n => n === 'changes' || /^(settings|dev|design|security)[.-]/.test(n))) continue;
        const doc = snapshot(root, prefix + 'changes');
        const meta = JSON.parse(doc.text);
        if (!validName(meta?.project) || meta.operation !== operation) conflict();
        const closure = snapshot(root, prefix + 'complete');
        if (closure.key) {
          if (closure.text !== JSON.stringify(seal(operation, files))) conflict();
          continue;
        }
        const { missing, version, applied, settingsSaved } = recovery(meta.project, operation, reg);
        if (!missing.length) {
          if (applied.length) conflict(); // Completed lines without a verifiable closure.
          continue;
        }
        if (meta.project === project) {
          out.push({
            operation, version, roles: missing.map(x => x.role), blockedRoles: applied,
            tableOwner: settingsSaved ? project : undefined,
            entries: missing.map(x => ({ path:x.record.rel, line:x.line })),
          });
        } else if (settingsSaved) out.push({ operation, tableOwner: meta.project });
      } catch {
        // Never use an unverified project or role to narrow a damaged operation.
        out.push({ operation, damaged: true });
      }
    }
    return out;
  }
  async function view(project = '') {
    open();
    const reg = registry(root),
      { rows, owner } = reg;
    const data = {
      projects: [...rows.keys()],
      active: [...rows.values()].filter((x) => x.on.length).length,
      owner,
      common: owner ? describe(reg, owner, 'dev') : null,
      eligible: [],
    };
    for (const [p, row] of rows)
      for (const r of roles) if (row.on.includes(names[r]) && !describe(reg, p, r).reason) data.eligible.push([p, r]);
    if (project) {
      if (!rows.has(project)) fail(404, '등록 정보를 다시 선택하세요.');
      const live = await activity(project).catch(() => null);
      open();
      if (reg.table.key !== registry(root).table.key) conflict();
      data.recovery = incomplete(project, reg);
      data.project = project;
      data.scope = rows.get(project).scope;
      data.roles = Object.fromEntries(
        roles.map((r) => [
          r,
          { ...describe(reg, project, r), live: live?.[r] ?? null, checks: live?.checks?.[r] || [] },
        ])
      );
    }
    return data;
  }
  function validate(b, reg) {
    const { project, role, version, action } = b;
    const keys = {
      ask: ['path', 'quote', 'opinion', 'documentHash'],
      recover: ['repair'],
      change: ['enabled', 'text', 'memo', 'path', 'baseMtimeMs', 'copy'],
    };
    if (
      !Object.hasOwn(keys, action) ||
      Object.keys(b).some((k) => !['action', 'project', 'role', 'version', ...keys[action]].includes(k))
    )
      fail(400, '입력 항목을 확인하세요.');
    if (typeof action !== 'string' || typeof role !== 'string' || typeof version !== 'string')
      fail(400, '확인 값이 필요합니다.');
    if (action === 'recover') {
      const v = recovery(project, b.repair, reg);
      if (v.version !== version || v.missing[0]?.role !== role) conflict();
      return { b, ...v };
    }
    const state = inspect(root, reg, project, role),
      { info, doc } = state;
    if (info.state === 'pending') fail(403, info.reason);
    if (version !== info.version) conflict();
    if (action === 'ask') {
      if (info.reason) fail(403, info.reason);
      field(b.path);
      field(b.quote);
      field(b.opinion);
      if (!b.opinion.trim()) fail(400, '의견을 입력하세요.');
      if (b.path !== info.standard && !(RULE_RE.test(b.path) && project === reg.owner && role === 'dev'))
        fail(403, '요청 대상이 맞지 않습니다.');
      const source = (state.source = snapshot(root, b.path));
      if (!source.key || received(root).has(b.path) || source.hash !== b.documentHash) conflict();
      safe(root, 'standards/' + project + '/requests', true);
    } else if (action === 'change') {
      if (b.text === undefined && ['path', 'memo', 'baseMtimeMs', 'copy'].some((k) => k in b))
        fail(400, '기준을 선택하세요.');
      if (b.text === undefined && b.enabled === undefined) fail(400, '변경할 항목을 선택하세요.');
      if (b.text !== undefined) {
        if (b.path !== info.standard) fail(403, '선택한 기준만 저장할 수 있습니다.');
        if (!field(b.text, 18000).trim()) fail(400, '기준을 입력하세요.');
        if ('memo' in b) field(b.memo);
        if (b.baseMtimeMs !== info.mtime) conflict();
        if (b.copy !== undefined) {
          if (
            !b.copy ||
            b.copy.project === project ||
            Object.keys(b.copy).some((k) => !['project', 'version'].includes(k))
          )
            fail(400, '복사 대상을 확인하세요.');
          const from = (state.from = inspect(root, reg, b.copy.project, role));
          if (from.info.state !== 'ready' || from.info.version !== b.copy.version) conflict();
        }
        state.out = b.text.replace(/\r?\n/g, doc.text?.includes('\r\n') ? '\r\n' : '\n');
        if (state.out === doc.text) fail(400, '기준이 바뀌지 않았습니다.');
      }
      if (b.enabled !== undefined) {
        if (typeof b.enabled !== 'boolean' || b.enabled === info.enabled) fail(400, '설정 변경을 확인하세요.');
        if (b.enabled && (!info.compatible || (!state.out && info.state !== 'ready'))) fail(403, info.reason);
      }
    } else fail(400, '동작을 확인하세요.');
    return { ...state, b };
  }
  function checkHistory(batch, reg) {
    if (batch[0].action === 'ask') return;
    const pending = incomplete(batch[0].project, reg);
    if (pending.some(rec => rec.damaged))
      fail(409, '이전 변경의 증빙이 일치하지 않습니다. PM에게 확인한 뒤 다시 시도하세요.');
    if (batch[0].action === 'recover') return;
    for (const rec of pending) {
      if (batch.some(b => rec.blockedRoles?.includes(b.role) || (rec.tableOwner && b.enabled !== undefined)))
        fail(409, (rec.tableOwner || batch[0].project) + ' 프로젝트의 누락 이력을 먼저 확인하고 복구하세요.');
    }
  }
  async function checkIdle(batch) {
    const off = batch.filter((b) => b.enabled === false);
    if (!off.length) return;
    const p = off[0].project,
      rel = 'ledger/' + p + '.md',
      ledger = snapshot(root, rel);
    const live = await activity(p).catch(() => null);
    if (
      !ledger.key ||
      ledger.key !== snapshot(root, rel).key ||
      off.some((b) => !Array.isArray(live?.[b.role]) || live[b.role].length)
    )
      fail(409, '점검 중이거나 실행 상태를 확인할 수 없습니다. 종료 후 다시 조회하세요.');
  }
  async function preview(b) {
    open();
    validate(b, registry(root));
    await checkIdle([b]);
    open();
    const reg = registry(root),
      deps = dependencies(root, reg, validate(b, reg));
    checkHistory([b], reg);
    for (const [key, v] of tokens) if (v.expiry <= clock()) tokens.delete(key);
    if (tokens.size >= 256) fail(409, '확인 요청이 많습니다. 잠시 뒤 다시 시도하세요.');
    const token = id();
    let operation = id();
    // Reconfirming the same outstanding opinion rotates its capability, never its receipt identity.
    if (b.action === 'ask') {
      for (const [old, entry] of tokens) {
        if (
          entry.b.action === 'ask' &&
          ['project', 'role', 'path', 'opinion', 'quote'].every((k) => entry.b[k] === b[k])
        ) {
          operation = entry.operation;
          tokens.delete(old);
          break;
        }
      }
    }
    tokens.set(token, { ...deps, b: structuredClone(b), operation, expiry: clock() + 180000 });
    return { token, operation };
  }
  function operation(op, claims) {
    if (!validId(op)) fail(400, '작업 번호를 확인하세요.');
    if ([...tokens.values()].some((e) => e.operation === op && e.expiry > clock()) || running.has(op))
      return { state: 'pending' };
    const dir = ops + op + '/';
    try {
      if (!fs.existsSync(safe(root, ops + op, true))) return { state: 'absent' };
      const meta = JSON.parse(snapshot(root, dir + 'receipt').text);
      const { project, role, doc, number, digest } = meta;
      if (
        !validName(project) ||
        !roles.includes(role) ||
        !/^S\d{8}-\d{6}-[0-9a-f]{3}$/.test(number) ||
        !(doc === 'standards/' + project + '/' + role + '.md' || (role === 'dev' && RULE_RE.test(doc)))
      )
        conflict();
      const rel = 'standards/' + project + '/requests/' + number + '.md';
      if ((claims || receiptClaims(root)).get(rel) !== op) conflict();
      const closure = snapshot(root, dir + 'complete');
      if (closure.key && closure.text !== '{}') conflict();
      const source = snapshot(root, dir + 'ask.intent'), intent = JSON.parse(source.text);
      const marker = snapshot(root, dir + 'ask.done');
      if (marker.key) {
        const proof = JSON.parse(marker.text);
        if (proof.intent !== source.hash || proof.key !== intent.staged) conflict();
      }
      if (intent.rel !== rel || intent.operation !== op || intent.digest !== digest || intent.key !== null) conflict();
      const text = snapshot(root, rel).text;
      // Only these two fields may evolve after the initial publication.
      const original = text?.replace(/^status:[^\n]*$/m, 'status: new').replace(/^decision:[^\n]*$/m, 'decision: ');
      if (!original || hash(original) !== intent.hash || !stageKey(intent) ||
          (meta.staged !== undefined ? meta.staged !== intent.staged :
            !marker.key && snapshot(root, rel).key !== intent.staged)) conflict();
      if (
        received(root).has(rel.toLowerCase()) ||
        !text ||
        !receiptFields(text, project, role, doc, op) ||
        immutable(text) !== digest ||
        !text.includes('\noperation: ' + op + '\n') ||
        !text.includes('\ndoc: ' + doc + '\n') ||
        !text.includes('\nrole: ' + names[role] + '\n')
      )
        conflict();
      return { state: 'completed', id: number, project, role: names[role] };
    } catch {
      return { state: 'uncertain' };
    }
  }
  async function request(op, b, at, guard) {
    const { project, role } = b;
    const number =
      'S' + at.slice(0, 10).replaceAll('-', '') + '-' + at.slice(11, 19).replaceAll(':', '') + '-' + id().slice(0, 3);
    const quote = (s) =>
      s
        .trim()
        .split(/\r\n?|\n/)
        .map((l) => '> ' + l)
        .join('\n');
    const text =
      '---\nstatus: new\nrole: ' +
      names[role] +
      '\ndoc: ' +
      b.path +
      '\nasked_at: ' +
      at.slice(0, 16) +
      '\noperation: ' +
      op +
      '\ndecision: \n---\n\n## 문서 부분\n' +
      quote(b.quote) +
      '\n\n## 의견\n' +
      quote(b.opinion) +
      '\n';
    const file = snapshot(root, 'standards/' + project + '/requests/' + number + '.md');
    if (file.key) conflict();
    if (receiptClaims(root).has(file.rel)) conflict();
    guard.receipt = { project, role, doc: b.path, number };
    validate(b, registry(root));
    await publish(root, op, file, text, 'ask', hook, guard);
    journal(root, op, 'complete');
    return { ok: true, id: number, project, role: names[role] };
  }
  async function apply(body, kind = 'apply') {
    if (Object.keys(body).some((k) => !['project', 'items'].includes(k))) fail(409, '새 화면에서 다시 확인하세요.');
    const items = body.items;
    if (!Array.isArray(items) || !items.length || items.length > 3) conflict();
    const entries = items.map((item) => {
      if (
        !item ||
        Object.keys(item).some((k) => !['token', 'operation', ...(kind === 'ask' ? ['body'] : [])].includes(k))
      )
        conflict();
      const entry = tokens.get(item?.token);
      if (
        !entry ||
        entry.expiry <= clock() ||
        entry.operation !== item.operation ||
        (kind === 'ask') !== (entry.b.action === 'ask') ||
        entry.b.project !== body.project ||
        (kind === 'save' && entry.b.enabled !== undefined) ||
        (kind === 'ask' && JSON.stringify(item.body) !== JSON.stringify(entry.b))
      )
        conflict();
      return entry;
    });
    const batch = entries.map((e) => e.b);
    if (new Set(batch.map((b) => b.role)).size !== items.length || (kind !== 'apply' && items.length !== 1)) conflict();
    if (batch.some((b) => b.action === 'recover') && (batch.length !== 1 || kind !== 'apply')) conflict();
    for (const i of items) tokens.delete(i.token);
    const project = body.project,
      op = entries[0].operation,
      done = [];
    running.add(op);
    try {
      const disabling = batch.some((b) => b.enabled === false);
      let guard, reg, changes;
      function prepareBatch() {
        reg = registry(root);
        changes = batch.map((b) => validate(b, reg));
        checkHistory(batch, reg);
        if (entries.some((e) => e.expiry <= clock())) conflict();
      }
      try {
        guard = guardBatch(root, entries, op);
        open();
        guard.check();
        batch.forEach((b) => validate(b, registry(root)));
        await checkIdle(batch);
        if (disabling) {
          // Final batch decision. No lock, stage or journal exists yet.
          hook?.('beforeDisableAuthorization', project);
          await checkIdle(batch);
        }
        open();
        guard.check();
        if (disabling) prepareBatch();
      } catch (error) {
        if (disabling && error.status !== 409) conflict();
        throw error;
      }
      mkdir(root, 'settings');
      const lock = safe(root, 'settings/sync.run');
      let lockKey;
      try {
        lockKey = acquire(root, 'settings/sync.run', op);
      } catch {
        conflict();
      }
      try {
        if (disabling) {
          // Detect concurrent changes without repeating the activity decision.
          guard.check();
          checkHistory(batch, reg);
        } else prepareBatch();
        const row = reg.rows.get(project);
        mkdir(root, 'settings/team-operations');
        if (batch[0].action !== 'recover') fs.mkdirSync(safe(root, ops + op, true), { mode: 0o700 });
        guard.lock(lockKey);
        const at = new Date(clock() + 32400000).toISOString().slice(0, 19).replace('T', ' ');
        if (batch[0].action === 'recover') {
          const repair = batch[0].repair;
          const { missing, planHash } = changes[0];
          guard.plan = planHash;
          const finish = () => closeHistory(project, repair);
          for (const [i, { record, line, role }] of missing.entries()) {
            const old = record.text || '',
              nl = old.includes('\r\n') ? '\r\n' : '\n';
            await publish(
              root,
              repair,
              record,
              old + (old && !old.endsWith('\n') ? nl : '') + line + nl,
              role + '-repair-' + op,
              hook,
              guard,
              i === missing.length - 1 ? finish : undefined
            );
            done.push(role + ' 이력');
          }
          return { ok: true, done };
        }
        if (kind === 'ask') return await request(op, batch[0], at, guard);
        const enabled = new Set(row.on);
        const updates = changes.filter((c) => c.b.enabled !== undefined);
        for (const { b } of updates) b.enabled ? enabled.add(names[b.role]) : enabled.delete(names[b.role]);
        const next = row.updated(enabled);
        const plans = changes.map(({ b, doc, out, record, guide }) => {
          const diff = out ? lineDiff(doc.text || '', out) : { added: 0, removed: 0 };
          const memo = (b.memo || '').replace(/[\r\n|]/g, ' ');
          return {
            role: b.role,
            writesDoc: !!out,
            setting: b.enabled,
            original: doc.key,
            guide: guide.key,
            standard: doc.rel,
            expected: out ? hash(out) : doc.hash,
            log: record.rel,
            key: record.key,
            memo,
            diff,
          };
        });
        const manifest = { project, operation: op, at, originalTable: reg.table.key,
          table: updates.length ? hash(next) : reg.table.hash, plans };
        journal(root, op, 'changes', manifest);
        const planFile = snapshot(root, ops + op + '/changes');
        if (planFile.hash !== hash(JSON.stringify(manifest))) conflict();
        guard.plan = planFile.hash;
        guard.files.set(planFile.rel, planFile.key);
        for (const c of changes)
          if (c.out) {
            validate(c.b, registry(root));
            await publish(root, op, c.doc, c.out, c.b.role, hook, guard);
            done.push(c.b.role + ' 기준');
          }
        if (updates.length) {
          await publish(root, op, reg.table, next, 'settings', hook, guard);
          done.push('팀장 설정');
        }
        for (const [i, plan] of plans.entries()) {
          const record = changes[i].record;
          const old = record.text || '',
            nl = old.includes('\r\n') ? '\r\n' : '\n';
          await publish(
            root,
            op,
            record,
            old + (old && !old.endsWith('\n') ? nl : '') + historyLine(at, op, plan, plan.writesDoc, plan.setting !== undefined) + nl,
            plan.role + '-log',
            hook,
            guard,
            i === plans.length - 1 ? () => closeHistory(project, op) : undefined
          );
          done.push(plan.role + ' 이력');
        }
        return { ok: true, done, ...plans[0].diff, mtimeMs: snapshot(root, plans[0].standard).mtime };
      } catch (e) {
        e.done = done;
        e.operation = op;
        throw e;
      } finally {
        if (!fs.existsSync(safe(root, fence)) && snapshot(root, 'settings/sync.run').key === lockKey) fs.unlinkSync(lock);
      }
    } finally {
      running.delete(op);
    }
  }
  return { view, preview, apply, operation };
}
module.exports = { create, registry, inspect, validName, routedRequest, receiptClaims, blocked };
