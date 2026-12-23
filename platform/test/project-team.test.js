'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { create } = require('../project-team');
// AP-81: Windows는 개발자 모드나 관리자 권한이 없으면 심볼릭 링크를 만들지 못한다. 그런 PC에서는 링크를 쓰는 시험을 건너뛴다.
const canLink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-'));
  try { fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b')); return true; } catch { return false; }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
const noLink = '이 PC에서는 심볼릭 링크를 만들 수 없습니다.';
const roles = ['design', 'dev', 'security'];
const row = (p, on = '없음', scope = '앱') =>
  '| ' + p + ' | `ledger/' + p + '.md` | ' + scope + ' | pm-01 | 종료 | ' + on + ' |\r\n';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc13-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (rel) => path.join(root, rel),
    write = (rel, data) => {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), data);
    };
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  for (const r of roles)
    write('harness/' + r + '-lead.md', fs.readFileSync(path.join(__dirname, '../../harness/' + r + '-lead.md')));
  write('projects.md', row('alpha') + row('beta'));
  write('ledger/alpha.md', '## A-1 item\n- 팀장: 없음\n');
  const opts = { root, activity: async () => ({ design: [], dev: [], security: [] }) };
  const api = create(opts);
  async function preview(project, role, change) {
    const view = await api.view(project);
    return api.preview({ project, role, version: view.roles[role].version, ...change });
  }
  return { file, write, read, api, opts, preview };
}
test('registered projects remain selectable with no leads', async (t) => {
  const { write, api } = fixture(t);
  assert.equal((await api.view()).active, 0);
  assert.equal((await api.view('beta')).roles.dev.state, 'missing');
  write('projects.md', row('alpha', '디자인') + row('beta'));
  assert.equal((await api.view()).active, 1);
  write('projects.md', row('alpha', '디자인') + row('beta', '개발'));
  assert.equal((await api.view()).active, 2);
  write('projects.md', '');
  assert.deepEqual((await api.view()).projects, []);
});

const change = (text, project = 'alpha', role = 'dev') => ({
  action: 'change',
  text,
  path: 'standards/' + project + '/' + role + '.md',
  baseMtimeMs: null,
});
const save = (api, items, project = 'alpha') => api.apply({ project, items });
test('preview, decline, confirm selected only, single-use, preserve CRLF, history and PM', async (t) => {
  const { preview, api, read, write, file } = fixture(t);
  write('standards/alpha/dev-log.md', 'history\r\n');
  const item = await preview('alpha', 'dev', change('테스트'));
  assert(!fs.existsSync(file('standards/alpha/dev.md')));
  assert.equal(read('projects.md'), row('alpha') + row('beta'));
  await assert.rejects(save(api, [item], 'beta'));
  await save(api, [item]);
  assert.equal(read('standards/alpha/dev.md'), '테스트');
  assert.match(read('standards/alpha/dev-log.md'), /^history\r\n- /);
  await assert.rejects(save(api, [item]));
  const bulk = await Promise.all(
    roles.map((role) =>
      preview(
        'alpha',
        role,
        role === 'dev' ? { action: 'change', enabled: true } : { ...change(role, 'alpha', role), enabled: true }
      )
    )
  );
  await save(api, bulk);
  assert.equal(read('projects.md'), row('alpha', '디자인·개발·보안') + row('beta'));
  const off = await preview('alpha', 'dev', { action: 'change', enabled: false });
  await save(api, [off]);
  assert.equal(read('standards/alpha/dev.md'), '테스트');
  assert.equal(read('projects.md'), row('alpha', '디자인·보안') + row('beta'));
});
test('stale edits, source drift, two rows sharing the registry and expiry', async (t) => {
  const { preview, api, read, write, opts } = fixture(t);
  const a = await preview('alpha', 'dev', { ...change('one'), enabled: true });
  const b = await preview('beta', 'dev', { ...change('two', 'beta'), enabled: true });
  await save(api, [a]);
  await assert.rejects(save(api, [b], 'beta'));
  await save(api, [await preview('beta', 'dev', { ...change('two', 'beta'), enabled: true })], 'beta');
  assert.equal(read('projects.md'), row('alpha', '개발') + row('beta', '개발'));
  const copy = { project: 'beta', version: (await api.view('beta')).roles.dev.version };
  const c = await preview('alpha', 'dev', {
    ...change('copy'),
    baseMtimeMs: (await api.view('alpha')).roles.dev.mtime,
    copy,
  });
  write('standards/beta/dev.md', 'changed');
  await assert.rejects(save(api, [c]));
  let n = 0;
  const timed = create({ ...opts, clock: () => n });
  const key = await timed.preview({
    project: 'alpha',
    role: 'design',
    version: (await timed.view('alpha')).roles.design.version,
    ...change('draft', 'alpha', 'design'),
  });
  n = 180001;
  await assert.rejects(save(timed, [key]));
});
test('active, partial failure and unknown activity block single and batch deactivation before any write', async (t) => {
  const { write, file, opts } = fixture(t);
  write('projects.md', row('alpha', '개발'));
  for (const result of [null, {}, { dev: ['A-1'] }, { dev: null }])
    for (const bulk of [true, false]) {
      let live = { dev: [] };
      const api = create({ ...opts, activity: async () => live });
      const view = await api.view('alpha');
      const items = [
        await api.preview({
          action: 'change',
          project: 'alpha',
          role: 'dev',
          version: view.roles.dev.version,
          enabled: false,
        }),
      ];
      if (bulk)
        items.push(
          await api.preview({
            ...change('d', 'alpha', 'design'),
            project: 'alpha',
            role: 'design',
            version: view.roles.design.version,
          })
        );
      live = result;
      await assert.rejects(save(api, items));
      assert(!fs.existsSync(file('standards/alpha/design.md')));
    }
});
test('external changes just before move survive for table and standards', async (t) => {
  for (const rel of ['projects.md', 'standards/alpha/dev.md'])
    for (const replace of [true, false]) {
      const { preview, opts, read, write, file, api } = fixture(t);
      write('standards/alpha/dev.md', 'original');
      opts.hook = (phase, p) => {
        if (phase === 'beforeMove' && p === rel) {
          if (replace) fs.unlinkSync(file(p));
          write(p, 'external');
        }
      };
      const alt = create(opts),
        x = (await alt.view('alpha')).roles.dev;
      const item = await alt.preview({
        project: 'alpha',
        role: 'dev',
        action: 'change',
        version: x.version,
        ...(rel === 'projects.md' ? { enabled: true } : { ...change('new'), baseMtimeMs: x.mtime }),
      });
      await assert.rejects(save(alt, [item]));
      assert.equal(read(rel), 'external');
    }
});
test('links, devices, malformed registry and pending files fail closed', async (t) => {
  if (!canLink) return t.skip(noLink);
  const { api, write, file, preview } = fixture(t);
  for (const val of [row('aux'), row('alpha') + row('alpha'), row('../x')]) {
    write('projects.md', val);
    await assert.rejects(api.view());
  }
  write('projects.md', row('alpha'));
  write('standards/alpha/design.md', 'private');
  fs.linkSync(file('standards/alpha/design.md'), file('standards/alpha/dev.md'));
  await assert.rejects(preview('alpha', 'dev', change('test')));
  // AP-82: 폴더 링크는 junction으로 만든다. Windows에서 일반 심볼릭 링크는 관리자 권한이 없으면 EPERM이다(다른 OS는 type을 무시한다).
  fs.symlinkSync(file('standards/alpha'), file('standards/beta'), 'junction');
  await assert.rejects(preview('beta', 'dev', change('test', 'beta')));
  write('settings/sync-received.json', '{');
  await assert.rejects(preview('alpha', 'security', change('test', 'alpha', 'security')));
  write(
    'settings/sync-received.json',
    JSON.stringify({
      seq: 1,
      items: [{ path: 'standards/alpha/security.md', seq: 1, kind: 'standard', sha: 'a'.repeat(40) }],
    })
  );
  await assert.rejects(preview('alpha', 'security', change('test', 'alpha', 'security')));
});
const digest = (x) => require('crypto').createHash('sha256').update(x).digest('hex');
test('ownerless feedback, first owner only, changed eligibility and crash-safe receipt', async (t) => {
  const { api, write, read, file, opts, preview } = fixture(t);
  const scope = '`harness/`';
  write('harness/pm.md', 'rule');
  for (const p of ['alpha', 'beta']) write('standards/' + p + '/dev.md', 'std');
  const ask = {
    action: 'ask',
    path: 'harness/pm.md',
    documentHash: digest('rule'),
    opinion: 'opinion\n---',
    quote: '# heading',
  };
  await assert.rejects(preview('alpha', 'dev', ask));
  write('projects.md', row('alpha', '없음', scope) + row('beta', '개발', scope));
  for (const p of ['alpha', 'beta']) await assert.rejects(preview(p, 'dev', ask));
  write('projects.md', row('alpha', '개발', scope) + row('beta', '개발', scope));
  const body = { ...ask, project: 'alpha', role: 'dev', version: (await api.view('alpha')).roles.dev.version };
  const old = await api.preview(body);
  write('projects.md', row('alpha', '개발') + row('beta', '개발', scope));
  await assert.rejects(api.apply({ project: 'alpha', items: [{ ...old, body }] }, 'ask'));
  assert(!fs.existsSync(file('standards/alpha/requests')));
  for (const crash of [true, false]) {
    const alt = create({
      ...opts,
      hook: (phase) => {
        if (crash && phase === 'published') throw Error('interrupt');
      },
    });
    const body = { ...ask, project: 'beta', role: 'dev', version: (await alt.view('beta')).roles.dev.version };
    const item = await alt.preview(body),
      payload = { project: 'beta', items: [{ ...item, body }] };
    assert.equal(alt.operation(item.operation).state, 'pending');
    if (crash) await assert.rejects(alt.apply(payload, 'ask'));
    else await alt.apply(payload, 'ask');
    const receipt = create(opts).operation(item.operation);
    assert.equal(receipt.state, 'completed');
    assert.match(read('standards/beta/requests/' + receipt.id + '.md'), /> opinion\n> ---/);
    await assert.rejects(alt.apply(payload, 'ask'));
    assert.equal(fs.readdirSync(file('standards/beta/requests')).length, crash ? 1 : 2);
  }
});
test('unknown rule blocks enable and send, not standard-only editing', async (t) => {
  const { write, preview, api } = fixture(t);
  for (const role of roles) {
    write('harness/' + role + '-lead.md', 'unknown');
    const b = change('v', 'alpha', role);
    await assert.rejects(preview('alpha', role, { ...b, enabled: true }));
    await save(api, [await preview('alpha', role, b)]);
    write('projects.md', row('alpha', '디자인·개발·보안'));
    await assert.rejects(
      preview('alpha', role, { action: 'ask', path: b.path, documentHash: digest('v'), opinion: 'x', quote: '' })
    );
    write('projects.md', row('alpha'));
  }
});

test('confirmed history repair after interruption never rewrites the standard or duplicates a line', async (t) => {
  const { opts, write, read, file } = fixture(t);
  const broken = create({
    ...opts,
    hook: (phase, rel) => {
      if (phase === 'published' && rel.endsWith('/dev.md')) throw Error('interrupt');
    },
  });
  const x = await broken.view('alpha');
  const item = await broken.preview({ project: 'alpha', role: 'dev', version: x.roles.dev.version, ...change('confirmed') });
  await assert.rejects(save(broken, [item]));
  const stat = fs.statSync(file('standards/alpha/dev.md'));
  const api = create(opts),
    rec = (await api.view('alpha')).recovery[0];
  const fix = await api.preview({
    project: 'alpha',
    role: 'dev',
    action: 'recover',
    repair: rec.operation,
    version: rec.version,
  });
  await save(api, [fix]);
  await assert.rejects(save(api, [fix]));
  assert.equal(read('standards/alpha/dev-log.md').split(item.operation).length, 2);
  assert.equal(stat.ino, fs.statSync(file('standards/alpha/dev.md')).ino);
  assert.deepEqual((await api.view('alpha')).recovery, []);
});

test('six simulated assignments read only the assigned standard and append to the matching log', async (t) => {
  const { api, read, write } = fixture(t);
  const both = ['mission-control', 'beta'];
  write('projects.md', both.map((p) => row(p, '디자인·개발·보안')).join(''));
  for (const p of both)
    for (const r of roles) {
      const standard = 'standards/' + p + '/' + r;
      write(standard + '.md', p + ' ' + r);
      write(standard + '-log.md', 'prior\n');
      assert(read('harness/' + r + '-lead.md').includes('standards/<project>/' + r + '-log.md'));
      const x = (await api.view(p)).roles[r];
      assert(x.compatible && x.enabled);
      assert.equal(read(x.standard), p + ' ' + r);
      write(x.log, read(x.log) + 'mock ' + p + ' ' + r + '\n');
    }
  for (const p of both)
    for (const r of roles) assert.equal(read('standards/' + p + '/' + r + '-log.md'), 'prior\nmock ' + p + ' ' + r + '\n');
});
// AP-81: Windows의 git(core.autocrlf=true)은 규칙 파일을 CRLF로 내려받는다. 승인된 해시는 LF 기준이라 줄바꿈만 다른 파일도 호환으로 본다.
test('lead rules checked out with CRLF or LF are both compatible', async (t) => {
  const { api, read, write } = fixture(t);
  const lf = {};
  for (const r of roles) lf[r] = read('harness/' + r + '-lead.md').replace(/\r\n/g, '\n');
  for (const eol of ['\n', '\r\n']) {
    for (const r of roles) write('harness/' + r + '-lead.md', lf[r].replace(/\n/g, eol));
    const view = await api.view('alpha');
    for (const r of roles) assert(view.roles[r].compatible, r + ' with ' + JSON.stringify(eol));
  }
  write('harness/dev-lead.md', lf.dev.replace(/\n/g, '\r\n') + 'changed\r\n');
  assert.equal((await api.view('alpha')).roles.dev.compatible, false);
});
test('publication collision preserves both files and reports unresolved recovery', async (t) => {
  const { opts, file, write, read } = fixture(t);
  const rel = 'standards/alpha/dev.md';
  write(rel, 'first');
  const api = create({
    ...opts,
    hook: (phase, p) => {
      if (phase === 'afterMove') write(p, 'second');
    },
  });
  const before = (await api.view('alpha')).roles.dev;
  const item = await api.preview({
    ...change('third'),
    baseMtimeMs: before.mtime,
    project: 'alpha',
    role: 'dev',
    version: before.version,
  });
  await assert.rejects(save(api, [item]));
  assert.equal(read(rel), 'second');
  assert.equal(read('settings/team-operations/' + item.operation + '/dev.old'), 'first');
  await assert.rejects(api.view('alpha'), {status:409});
  assert(fs.existsSync(file('settings/team-publish.run')));
});
test('lock, symlinked log, parent replacement, tampered confirmation and unchanged mtime', async (t) => {
  if (!canLink) return t.skip(noLink);
  const { api, preview, file, read, write } = fixture(t);
  const rel = 'standards/alpha/dev.md';
  write(rel, 'initial');
  const when = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(file(rel), when, when);
  const b = { ...change('proposal'), baseMtimeMs: when.getTime() };
  const i = await preview('alpha', 'dev', b);
  await assert.rejects(save(api, [{ ...i, text: 'other' }]));
  write(rel, 'outside');
  fs.utimesSync(file(rel), when, when);
  await assert.rejects(save(api, [i]));
  assert.equal(read(rel), 'outside');
  const item = await preview('alpha', 'dev', b);
  fs.renameSync(file('standards/alpha'), file('standards/moved'));
  fs.symlinkSync(file('standards/moved'), file('standards/alpha'), 'junction');
  await assert.rejects(save(api, [item]));
  assert.equal(read('standards/moved/dev.md'), 'outside');
  // AP-82: 파일 심볼릭 링크를 만들 권한이 없으면(Windows) 하드 링크로 같은 거절을 확인한다.
  try { fs.symlinkSync(file(rel), file('standards/moved/dev-log.md')); }
  catch (e) { if (e.code !== 'EPERM') throw e; fs.linkSync(file('standards/moved/dev.md'), file('standards/moved/dev-log.md')); }
  assert.equal((await api.view('alpha')).roles.dev.state, 'error');
  write('settings/sync.run', 'other');
  await assert.rejects(api.view());
  assert.equal(read('settings/sync.run'), 'other');
});
test('mocked launch parameters match next-assignment display by role and service', async (t) => {
  const { api } = fixture(t),
    vm = require('node:vm');
  const cfg = require('../config'),
    saved = cfg.launchArgs;
  t.after(() => (cfg.launchArgs = saved));
  const map = { worker: ['example-w', 'low'], review: ['example-r', 'medium'], security: ['example-s', 'high'] };
  cfg.launchArgs = (k) => ['--agent', 'codex', '--model', map[k][0], '--effort', map[k][1]];
  const data = await api.view('alpha');
  for (const [i, key] of Object.keys(map).entries()) {
    const view = data.roles[roles[i]];
    let call;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../start-worker.js'), 'utf8'), {
      require: (name) =>
        name === './config'
          ? cfg
          : {
              spawnSync: (_, a) => {
                call = a;
                return { status: 0 };
              },
            },
      process: {
        argv: ['node', 'mock', key, '--from', 'term_' + 'a'.repeat(32), '--spec-file', 'test.md'],
        exit: (code) => assert.equal(code, 0),
      },
      console,
    });
    assert.equal(call[call.indexOf('--model') + 1], view.model);
    assert.equal(call[call.indexOf('--effort') + 1], view.effort);
  }
  cfg.launchArgs = () => ['--agent', 'claude'];
  assert.equal((await api.view('alpha')).roles.dev.model, '서비스 기본값');
  cfg.launchArgs = () => {
    throw Error('FAKE_SECRET');
  };
  assert.equal((await api.view('alpha')).roles.dev.model, '설정 오류');
});

test('strict Orca lookup rejects partial, failed, malformed, truncated and disputed responses', async () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const code = server.slice(server.indexOf('async function readOrcaWorkers('), server.indexOf('const AGENT_EXES'));
  const stub = (result) => ({ ok: true, out: JSON.stringify({ ok: true, result }) });
  const ok = stub({ workers: [] });
  for (const bad of [
    { ok: false, out: '' },
    { ok: true, out: '{' },
    stub({}),
    stub({ workers: [], truncated: true }),
    stub({ workers: Array(100).fill({}) }),
    stub({ workers: [{ state: 'active' }] }),
    stub({
      workers: [
        { dispatchId: 'ctx_a', state: 'active' },
        { dispatchId: 'ctx_a', state: 'active' },
      ],
    }),
  ]) {
    const fn = Function(
      'orca',
      'WORKER_DONE',
      code + ';return readOrcaWorkers'
    )(async (args) => (args.includes('active') ? bad : ok), new Set());
    assert.equal(await fn({ strict: true }), null);
  }
});
test('read exclusion, uncertain receipt and in-flight lookup', async (t) => {
  const { opts, write, read } = fixture(t);
  write('projects.md', row('alpha', '개발'));
  const rel = 'standards/alpha/dev.md';
  write(rel, 'std');
  let during, blocked;
  const api = create({
    ...opts,
    hook: (phase) => {
      if (phase === 'published') {
        during = api.operation(item.operation);
        blocked = assert.rejects(api.view('alpha'));
      }
    },
  });
  const body = {
    action: 'ask',
    project: 'alpha',
    role: 'dev',
    path: rel,
    version: (await api.view('alpha')).roles.dev.version,
    documentHash: digest('std'),
    quote: 'x',
    opinion: 'y',
  };
  const item = await api.preview(body);
  const result = await api.apply({ project: 'alpha', items: [{ ...item, body }] }, 'ask');
  await blocked;
  assert.equal(during.state, 'pending');
  const request = 'standards/alpha/requests/' + result.id + '.md';
  write(request, read(request).replace('status: new', 'status: handled'));
  assert.equal(api.operation(item.operation).state, 'completed');
  write(request, read(request) + 'other');
  assert.equal(api.operation(item.operation).state, 'uncertain');
});
test('first owner and project recipient rechecked after preview, including received changes', async (t) => {
  const { api, write, file } = fixture(t);
  for (const common of [true, false])
    for (const effect of ['role', 'standard', 'rule', 'pending']) {
      const table = row('alpha', '개발', '`harness/`') + row('beta', '개발', '`harness/`');
      write('projects.md', table);
      write('harness/pm.md', 'std');
      write('standards/alpha/dev.md', 'std');
      write('harness/dev-lead.md', fs.readFileSync(path.join(__dirname, '../../harness/dev-lead.md')));
      write('settings/sync-received.json', JSON.stringify({ seq: 0, items: [] }));
      const view = await api.view('alpha'),
        body = {
          action: 'ask',
          project: 'alpha',
          role: 'dev',
          version: view.roles.dev.version,
          path: common ? 'harness/pm.md' : 'standards/alpha/dev.md',
          documentHash: digest('std'),
          quote: 'x',
          opinion: 'y',
        };
      const item = await api.preview(body);
      if (effect === 'role') write('projects.md', table.replace('개발', '없음'));
      if (effect === 'standard') fs.unlinkSync(file('standards/alpha/dev.md'));
      if (effect === 'rule') write('harness/dev-lead.md', 'different');
      if (effect === 'pending')
        write(
          'settings/sync-received.json',
          JSON.stringify({
            seq: 1,
            items: [{ path: 'standards/alpha/dev.md', seq: 1, kind: 'standard', sha: 'a'.repeat(40) }],
          })
        );
      await assert.rejects(api.apply({ project: 'alpha', items: [{ ...item, body }] }, 'ask'));
      assert(!fs.existsSync(file('standards/alpha/requests')));
    }
});
