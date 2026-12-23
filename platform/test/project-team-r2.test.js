'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const teamModule = require('../project-team'),
  guides = require('../guides');
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const slice = (a, b) => server.slice(server.indexOf(a), server.indexOf(b, server.indexOf(a)));
const head = '| 프로젝트 | 장부 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n';
const row = (p, on = '개발') => '| ' + p + ' | ledger/' + p + '.md | `harness/` | term-test | 종료 | ' + on + ' |\n';
const doc = 'standards/demo/dev.md',
  log = 'standards/demo/dev-log.md',
  table = 'projects.md',
  ledger = 'ledger/demo.md',
  opdir = 'settings/team-operations/';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (f) => path.join(root, f);
  const write = (f, s) => {
    fs.mkdirSync(path.dirname(file(f)), { recursive: true });
    fs.writeFileSync(file(f), s);
  };
  const read = (f) => fs.readFileSync(file(f), 'utf8');
  const tree = () =>
    fs
      .readdirSync(root, { recursive: true })
      .map((f) => f.split(path.sep).join('/')) // AP-82: Windows 역슬래시를 `/`로 맞춰 `settings/`를 뺀다.
      .sort()
      .filter((f) => !f.startsWith('settings/') && fs.statSync(file(f)).isFile())
      .map((f) => [f, read(f)]);
  write(table, head + row('demo') + row('beta'));
  write('ledger/beta.md','## B-1 other\n- 워커: 없음\n');
  write(ledger, '## A-1 task\n- 팀장: 없음\n');
  for (const role of ['dev', 'design', 'security'])
    write('harness/' + role + '-lead.md', fs.readFileSync(path.join(__dirname, '../../harness/' + role + '-lead.md')));
  write(doc, 'old');
  write(log, 'prior\n');
  write('standards/beta/dev.md', 'source');
  write('harness/pm.md', 'pm');
  const opts = { root, activity: async () => ({ dev: [], design: [], security: [] }) };
  const api = teamModule.create(opts);
  async function body(kind = 'std') {
    const role = kind === 'design' ? 'design' : 'dev',
      x = (await api.view('demo')).roles[role];
    const b = { project: 'demo', role, version: x.version, action: 'change' };
    if (kind === 'ask' || kind === 'common') {
      const p = kind === 'common' ? 'harness/pm.md' : doc;
      return {
        ...b,
        action: 'ask',
        path: p,
        documentHash: guides.snapshot(root, p).hash,
        quote: 'part',
        opinion: 'note',
      };
    }
    if (kind === 'off' || kind === 'on') return { ...b, enabled: kind === 'on' };
    if (kind === 'copy') b.copy = { project: 'beta', version: (await api.view('beta')).roles.dev.version };
    return { ...b, path: x.standard, text: 'proposed', baseMtimeMs: x.mtime };
  }
  const send = (client, item, b) =>
    client.apply(
      { project: 'demo', items: [b.action === 'ask' ? { ...item, body: b } : item] },
      b.action === 'ask' ? 'ask' : 'apply'
    );
  return { root, file, read, write, body, api, opts, tree, send };
}
test('one owner parser, invalid and duplicate rows, header order, legacy cell', async (t) => {
  const { root, write, read, tree, api, body, send } = fixture(t);
  for (const malformed of [
    '  ' + row('demo', '없음') + row('beta'),
    row('demo') + '  ' + row('demo'),
    row('demo') + row('demo'),
    head.replace('PM 상태 | 팀장', '팀장 | PM 상태') + row('demo', '없음'),
    row('beta') + '  ' + row('demo'),
  ]) {
    write(table, malformed);
    const before = tree();
    assert.equal(guides.platformProject(root), '');
    await assert.rejects(api.view());
    assert.deepEqual(tree(), before);
  }
  write(table, head + row('demo').replace(' 개발 |', ''));
  const b = await body('on');
  await send(api, await api.preview(b), b);
  assert.equal(read(table), head + row('demo'));
});
test('strict assignment parsing, full worker envelope, neither single nor batch writes', async (t) => {
  const { root, opts, body, tree, write, read } = fixture(t);
  let response, n;
  const orca = async () => ({
    ok: true,
    out: JSON.stringify(n++ === (response.result.workers?.[0]?.terminalState === 'retained' ? 2 : 0) ? response : envelope()),
  });
  const src =
    slice('const PR_RE =', '// projects.md 표') +
    slice('const WORKER_DONE =', 'const AGENT_EXES') +
    slice('async function teamActivity', 'const teamModule=');
  const activity = Function(
    'guides',
    'ROOT',
    'taskState',
    'orca', 'teamModule',
    src + ';return teamActivity'
  )(guides, root, { parse: () => ({}) }, orca, teamModule);
  const client = teamModule.create({
    ...opts,
    activity: (p) => {
      n = 0;
      return activity(p);
    },
  });
  const active = { dispatchId: 'ctx_a00112345678', state: 'running', terminalState:'active' },
    ok = envelope([active]);
  for (const batch of [false, true])
    for (const [field, reply] of [
      ...[
        '개발 ctx_a00112345678 끝남',
        '개발 ctx_a00112345678 취소 대기',
        '없음, 개발 ctx_a00112345678',
        '개발 ctx_a00112345678 끝남, 보안',
        '개발 ctx_a00112345678',
        '개발 ctx_dead',
        '',
        '  - 팀장: 개발 ctx_a00112345678',
        null,
      ].map((v) => [v, ok]),
      ['없음', { result: { workers: [] } }],
      ['없음', { ok: true, result: { workers: [], truncated: true } }],
      ['없음', { ok: true, result: { workers: [], total: 1 } }],
    ]) {
      write(ledger, '## A-1 task\n- 팀장: 없음\n');
      response = ok;
      const items = [await client.preview(await body('off'))];
      if (batch) items.push(await client.preview(await body('design')));
      write(
        ledger,
        field === null ? '' : '## A-1 task\n' + (field.startsWith('  -') ? field : '- 팀장: ' + field) + '\n'
      );
      response = reply;
      const observed = (await client.view('demo')).roles.dev.live;
      assert(observed === null || observed.length > 0, String(field));
      const before = tree();
      await assert.rejects(client.apply({ project: 'demo', items }), String(field));
      assert.deepEqual(tree(), before);
    }
  write(ledger, '## A-1 task\n- 팀장: 개발 ctx_a00112345678 끝남\n');
  response = envelope([{ ...active, state: 'succeeded', terminalState:'retained' }]);
  const items = [await client.preview(await body('off'))];
  await client.apply({ project: 'demo', items });
  assert.equal(read(log).split('끄기').length, 2);
});
test('malformed UTF-8 and explicit null memo rejected before confirmation', async (t) => {
  const { api, body } = fixture(t);
  const decode = Function(
    'HOSTS',
    slice('async function readWriteBody', 'function send(') + ';return readWriteBody'
  )(new Set());
  for (const bad of [[255], [0xe3, 0x81], [0xc0, 0xaf]]) {
    const req = {
      headers: { 'x-decision-page': '1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"text":"');
        yield Buffer.from(bad);
        yield Buffer.from('"}');
      },
    };
    assert.equal((await decode(req, 20000))[0], 400);
  }
  await assert.rejects(api.preview({ ...(await body()), memo: null }), { status: 400 });
});
test('explicit document allowlist and validated legacy routing before work signals', async (t) => {
  const { root, write, tree } = fixture(t);
  const extra = 'standards/demo/extra.md';
  write(extra, 'PRIVATE_FIXTURE');
  assert(!JSON.stringify(guides.read(root, extra)).includes('PRIVATE_FIXTURE'));
  const scan = Function(
    'guides',
    'ROOT',
    'teamModule',
    'path',
    'fs',
    'readDir',
    slice('const STD_REQ_ID =', '// 작업 현황의 팀장') + ';return standardsRequests'
  )(guides, root, teamModule, path, fs, (d) =>
    fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)) : []
  );
  const request =
    '---\nstatus: new\nrole: 개발\ndoc: ' +
    doc +
    '\nasked_at: 2026-12-13 10:11\ndecision: \n---\n\n## 문서 부분\n> test\n\n## 의견\n> example\n';
  const variants = [
    request,
    '',
    request.replace('demo', 'beta'),
    request.replace('개발', '보안'),
    request.replace('new', ''),
    request.replace('role:', 'role: 디자인\nrole:'),
    request.replace('10:11', '99:99'),
    request.replace(doc, extra),
    request.replace('> example', '> '),
    request.replace('decision:', 'operation: bad\ndecision:'),
  ];
  variants.forEach((s, i) => write('standards/demo/requests/S20261213-101100-aa' + i + '.md', s));
  const before = tree();
  assert.deepEqual(
    scan().map((x) => x.id),
    ['S20261213-101100-aa0']
  );
  assert.deepEqual(tree(), before);
  write(table, head + row('demo', '없음'));
  assert.deepEqual(scan(), []);
});
for (const which of [
  'ask',
  'common',
  'on',
  'copy',
  'stage',
  'rule',
  'pending',
  'published',
  'parent',
  'log',
  'settings',
  'request-parent',
]) {
  test('publication refuses drift: ' + which, async (t) => {
    const { file, write, read, body, send, opts } = fixture(t);
    if (which === 'on') write(table, head + row('demo', '없음'));
    const b = await body(which);
    let item,
      injected = false;
    const replace = (f) => {
      const x = read(f);
      fs.renameSync(file(f), file(f + '.kept'));
      write(f, x);
    };
    const client = teamModule.create({
      ...opts,
      hook: (phase, rel) => {
        if (injected) return;
        if (which === 'parent' && phase === 'afterMove') {
          fs.renameSync(file('standards/demo'), file('standards/saved'));
          fs.mkdirSync(file('standards/demo'));
        } else if (which === 'published' && phase === 'published') replace(doc);
        else if (phase === 'beforeMove') {
          if (which === 'ask' || which === 'common') write(table, head + row('demo', '없음') + row('beta'));
          else if (which === 'on') fs.unlinkSync(file(doc));
          else if (which === 'copy') write('standards/beta/dev.md', 'withdrawn');
          else if (which === 'stage') replace(opdir + item.operation + '/dev.new');
          else if (which === 'rule') replace('harness/dev-lead.md');
          else if (which === 'pending')
            write(
              'settings/sync-received.json',
              JSON.stringify({ seq: 1, items: [{ path: doc, seq: 1, kind: 'standard', sha: 'a'.repeat(40) }] })
            );
          else if (which === 'log' && rel === log) replace(doc);
          else if (which === 'settings') replace(log);
          else return;
        } else return;
        injected = true;
      },
    });
    if (which === 'settings') {
      delete b.text;
      delete b.baseMtimeMs;
      delete b.path;
      b.enabled = false;
    }
    if (which === 'request-parent') {
      Object.assign(b, await body('ask'));
      delete b.text;
      delete b.baseMtimeMs;
      fs.mkdirSync(file('standards/demo/requests'));
    }
    item = await client.preview(b);
    if (which === 'request-parent') {
      fs.renameSync(file('standards/demo/requests'), file('standards/saved'));
      fs.mkdirSync(file('standards/demo/requests'));
      injected = true;
    }
    await assert.rejects(send(client, item, b));
    assert(injected);
    if (which === 'parent') {
      assert(!fs.existsSync(file(doc)));
      assert.equal(read(opdir + item.operation + '/dev.old'), 'old');
      return;
    }
    if (which === 'on') assert.equal(read(table), head + row('demo', '없음'));
    else if (!['published', 'log'].includes(which)) assert.equal(read(doc), 'old');
    assert.equal(read(log), 'prior\n');
    if (fs.existsSync(file('standards/demo/requests')))
      assert.deepEqual(fs.readdirSync(file('standards/demo/requests')), []);
    if (which === 'settings') assert.equal(read(table), head + row('demo') + row('beta'));
  });
}
for (const kind of ['std', 'off'])
  for (const after of [false, true])
    test('link failure ' + kind + ' after probe ' + after, async (t) => {
      const { body, api, send, file, read, tree } = fixture(t);
      const b = await body(kind),
        item = await api.preview(b),
        before = tree();
      const link = fs.linkSync;
      let calls = 0;
      try {
        fs.linkSync = (...args) => {
          if (++calls > Number(after)) throw Object.assign(Error('unsupported'), { code: 'ENOTSUP' });
          return link(...args);
        };
        await assert.rejects(send(api, item, b));
      } finally {
        fs.linkSync = link;
      }
      if (fs.existsSync(file('settings/team-publish.run'))) {
        await assert.rejects(api.view());
        assert.equal(
          read(opdir + item.operation + '/' + (kind === 'std' ? 'dev' : 'settings') + '.old'),
          kind === 'std' ? 'old' : head + row('demo') + row('beta')
        );
      } else assert.deepEqual(tree(), before);
    });
test('outstanding confirmation is pending, receipt renumbering remains uncertain', async (t) => {
  const { body, api, opts, send, file, read, write } = fixture(t);
  const b = await body('ask'),
    item = await api.preview(b);
  assert.equal(api.operation(item.operation).state, 'pending');
  const receipt = await send(api, item, b);
  await assert.rejects(send(api, item, b));
  const restarted = teamModule.create(opts);
  assert.equal(restarted.operation(item.operation).id, receipt.id);
  const dir = 'standards/demo/requests/',
    other = 'S20261212-000000-aaa';
  fs.renameSync(file(dir + receipt.id + '.md'), file(dir + other + '.md'));
  const meta = opdir + item.operation + '/receipt';
  write(meta, read(meta).replace(receipt.id, other));
  assert.equal(restarted.operation(item.operation).state, 'uncertain');
  assert.equal(fs.readdirSync(file(dir)).length, 1);
});
for (const retryFirst of [true, false])
  test('recover only confirmed part, retry first ' + retryFirst, async (t) => {
    const { body, api, opts, read, send } = fixture(t);
    const partial = teamModule.create({ ...opts, hook(event, rel) {
      if (event === 'beforeMove' && rel === table) throw Error('interrupted');
    }});
    const items = [await partial.preview(await body('design')), await partial.preview(await body('off'))];
    await assert.rejects(partial.apply({ project: 'demo', items }));
    assert.equal(read(log), 'prior\n');
    assert.equal(read('standards/demo/design.md'), 'proposed');
    async function retry() {
      const b = await body('off');
      await send(api, await api.preview(b), b);
    }
    if (retryFirst) await retry();
    const rec = (await api.view('demo')).recovery[0];
    assert.deepEqual(rec.roles, ['design']);
    const b = { action: 'recover', project: 'demo', role: 'design', version: rec.version, repair: rec.operation };
    await send(api, await api.preview(b), b);
    if (!retryFirst) await retry();
    assert.equal(read('standards/demo/design-log.md').split(items[0].operation).length, 2);
    assert(!read(log).includes(items[0].operation));
    assert.equal(read(log).split('끄기').length, 2);
  });
test('corrupt changes journal isolated, recovery warning visible', async (t) => {
  const { api, write } = fixture(t);
  write(opdir + 'a'.repeat(32) + '/changes', '{"project":"beta"');
  for (const p of ['demo', 'beta']) {
    const v = await api.view(p);
    assert(v.roles.dev.enabled);
    assert(v.recovery.some((x) => !x.version));
  }
});
for (const early of [true, false])
  test('delayed confirmation, both arrival orders ' + early, async (t) => {
    const { body, api, send, file, opts } = fixture(t);
    const b = await body('ask'),
      first = await api.preview(b);
    assert.equal(api.operation(first.operation).state, 'pending');
    const second = await api.preview(b);
    assert.equal(second.operation, first.operation);
    assert.notEqual(first.token, second.token);
    const calls = (early ? [first, second] : [second, first]).map((item) => send(api, item, b));
    const results = await Promise.allSettled(calls);
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    const rec = teamModule.create(opts).operation(first.operation);
    assert.equal(rec.state, 'completed');
    assert.deepEqual(fs.readdirSync(file('standards/demo/requests')), [rec.id + '.md']);
  });
test('expired negative lookup cannot admit a delayed original', async (t) => {
  const { body, opts, send, file } = fixture(t);
  let now = 0;
  const api = teamModule.create({ ...opts, clock: () => now }),
    b = await body('ask'),
    first = await api.preview(b);
  now = 180001;
  assert.equal(api.operation(first.operation).state, 'absent');
  const fresh = await api.preview(b);
  await send(api, fresh, b);
  await assert.rejects(send(api, first, b));
  assert.equal(fs.readdirSync(file('standards/demo/requests')).length, 1);
});
test('aged and missing sync lock do not remove publication fence', async (t) => {
  const { api, root, file, write, read } = fixture(t);
  const sync = require('../sync').create(root);
  for (const lock of ['a'.repeat(32), '12345', null]) {
    write('settings/team-publish.run', 'a'.repeat(32));
    if (lock) {
      write('settings/sync.run', lock);
      fs.utimesSync(file('settings/sync.run'), 1, 1);
    } else fs.unlinkSync(file('settings/sync.run'));
    await sync.syncOnce({ dry: true });
    await assert.rejects(api.view(), { status: 409 });
    assert.equal(read('settings/team-publish.run'), 'a'.repeat(32));
    if (lock) assert.equal(read('settings/sync.run'), lock);
  }
  fs.unlinkSync(file('settings/team-publish.run'));
  write('settings/sync.run', 'b'.repeat(32));
  fs.utimesSync(file('settings/sync.run'), 1, 1);
  await sync.syncOnce({ dry: true });
  assert.equal(read('settings/sync.run'), 'b'.repeat(32));
  await assert.rejects(api.view());
});

function envelope(workers = []) {
  return { ok:true, result:{workers, scope:{source:'all'}, page:{total:workers.length, limit:100, hasMore:false}} };
}
function realActivity(f, reply) {
  const src = slice('const PR_RE =', '// projects.md 표') +
    slice('const WORKER_DONE =', 'const AGENT_EXES') +
    slice('async function teamActivity', 'const teamModule=');
  let calls = 0;
  const orca = async () => ({ok:true, out:JSON.stringify(reply(Math.floor(calls / 5), calls++ % 5))});
  return Function('guides','ROOT','taskState','orca','teamModule',src+';return teamActivity')(
    guides, f.root, {parse:()=>({})}, orca, teamModule);
}
const running = [{dispatchId:'ctx_a00112345678', state:'running',terminalState:'active'}];
const task = '## A-1 task\n- 상태: 진행 중\n';
const malformed = ['- 팀장 개발(ctx_a00112345678)', '- 팀장 - 개발(ctx_a00112345678)', '- 팀장', '- 팀장: 없음\n- 팀장 개발(ctx_a00112345678)',
  '- 팀장: 없음\n- 팀장: 없음', '- 팀장: 개발(ctx_a00112345678)', '- 팀장: 개발 ctx_a00112345678 취소 중'];
const partialLists = [
  {scope:{source:'bound'}}, {scope:{}}, {page:{hasMore:true,nextCursor:'later'}}, {page:{truncated:true}},
  {totalCount:1}, {page:{total:1,limit:100,hasMore:false}}, {page:{total:0,limit:100}},
  {page:{total:0,limit:100,hasMore:false,nextCursor:'later'}}, {total:1}, {truncated:true}, {page:null},
  {page:undefined,scope:undefined}, {hasMore:'false'}, {page:{total:0,limit:1,hasMore:false}}
];
for (const grouped of [false,true]) for (const gate of [0,1,2]) {
  test('R3 unknown activity at gate '+gate+' grouped '+grouped, async t => {
    const problems = [];
    for (const [index, fault] of [...malformed,...partialLists].entries()) {
      const f = fixture(t), line = typeof fault === 'string';
      const initial = task+'- 팀장: 개발 ctx_a00112345678 끝남';
      f.write(ledger, !gate && line ? task+fault : initial);
      const activity = realActivity(f,(step,i)=>{
        if (step < gate || i !== 0) return envelope();
        if (line) {
          if (gate) f.write(ledger,task+fault);
          return envelope(running);
        }
        const out = envelope();
        Object.assign(out.result,fault);
        return out;
      });
      const api = teamModule.create({...f.opts, activity});
      const before = f.read(table);
      let status = 200;
      try {
        const items = [await api.preview(await f.body('off'))];
        if (grouped) items.push(await api.preview(await f.body('design')));
        await api.apply({project:'demo',items});
      } catch(e) { status = e.status; }
      const live = (await api.view('demo')).roles.dev.live;
      if(status !== 409 || f.read(table)!==before || f.read(log)!=='prior\n' || live!==null ||
         fs.existsSync(f.file('standards/demo/design.md'))) problems.push(index);
    }
    assert.deepEqual(problems,[]);
  });
}
test('R3 absence, unrelated prose, running, settled and reconfirmed', async t => {
  const f=fixture(t);
  let workers=running;
  const api=teamModule.create({...f.opts,activity:realActivity(f,(_,i)=>envelope(i===(workers===running?0:2)?workers:[]))});
  f.write(ledger,task+'- 다음 행동: 팀장 의견 확인\n팀장이 기록을 검토한다.');
  assert.deepEqual((await api.view('demo')).roles.dev.live,[]);
  f.write(ledger,task+'- 팀장: 개발 ctx_a00112345678');
  assert.deepEqual((await api.view('demo')).roles.dev.live,['A-1']);
  const b=await f.body('off');
  await assert.rejects(api.preview(b),{status:409});
  workers=[{...running[0],state:'succeeded',terminalState:'retained'}];
  await f.send(api,await api.preview(b),b);
  assert.equal(f.read(log).split('끄기').length,2);
});
async function interrupted(t,phase='settings') {
  const f=fixture(t);
  const b={...await f.body(),memo:'검증 메모'};
  if (phase==='settings') b.enabled=false;
  const client=teamModule.create({...f.opts,hook(event,rel) {
    if (phase === 'settings' ? event === 'beforeMove' && rel === table : event === phase && rel === log)
      throw Error('stop');
  }});
  const item=await client.preview(b);
  await assert.rejects(f.send(client,item,b));
  assert.equal(f.read(doc),'proposed');
  assert.match(f.read(table),/개발/);
  return {...f,op:item.operation,dir:opdir+item.operation+'/'};
}
async function repair(f,api) {
  const rec=(await api.view('demo')).recovery.find(x=>x.operation===f.op);
  assert.ok(rec?.version);
  const b={action:'recover',project:'demo',role:'dev',repair:f.op,version:rec.version};
  return {rec,b,item:await api.preview(b)};
}
for(const first of [false,true]) test('R3 same role retry first '+first,async t=>{
  const f=await interrupted(t);
  const api=teamModule.create(f.opts);
  const retry=async()=>{
    const b=await f.body('off');
    return f.send(api,await api.preview(b),b);
  };
  if(first) await assert.rejects(retry(),{status:409});
  const {rec,item,b}=await repair(f,api);
  await f.send(api,item,b);
  await assert.rejects(f.send(api,item,b));
  await assert.rejects(api.preview(b));
  await retry();
  const lines=f.read(log).trimEnd().split('\n');
  assert.equal(lines.length,3);
  assert.match(lines[1],/기준 .*검증 메모/);
  assert(!lines[1].includes('끄기'));
  assert.equal(lines[1],rec.entries[0].line);
  assert.equal(rec.entries[0].path,log);
  assert.match(lines[2],/끄기/);
  assert.equal(f.read(log).split(f.op).length,2);
  assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery,[]);
});
test('R3 interrupted standard only preserves memo',async t=>{
  const f=await interrupted(t,'beforeMove');
  const {item,b}=await repair(f,f.api);
  await f.send(f.api,item,b);
  assert.match(f.read(log),/검증 메모/);
});
test('R3 proven final log is already recorded after restart',async t=>{
  const f=await interrupted(t,'published');
  assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery,[]);
  assert.equal(f.read(log).split('검증 메모').length,2);
  const b=await f.body('off');
  await f.send(f.api,await f.api.preview(b),b);
  assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery,[]);
  assert.equal(f.read(log).split('검증 메모').length,2);
});
for(const fault of ['plan','old log','memo','dev.intent','dev.done','settings.done','complete','changes','afterMove']) {
  test('R3 changed repair evidence '+fault,async t=>{
    const f=await interrupted(t);
    const file=name=>f.file(f.dir+name);
    const meta=JSON.parse(f.read(f.dir+'changes'));
    if(fault==='plan'||fault==='memo'||fault==='old log'){
      if(fault==='plan')meta.plans[0].standardLine=meta.plans[0].line || 'forged 끄기 '+f.op;
      if(fault==='memo')meta.plans[0].memo='tampered';
      if(fault==='old log')f.write(log,'external\n');
      else f.write(f.dir+'changes',JSON.stringify(meta));
      assert(!(await f.api.view('demo')).recovery[0]?.version);
    } else {
      const api=teamModule.create({...f.opts,hook:(event,rel)=>{
        if(event!==(fault==='afterMove'?'afterMove':'beforeMove')||rel!==log)return;
        if(['settings.done','complete'].includes(fault))f.write(f.dir+fault,'{}');
        else fs.renameSync(file(fault==='afterMove'?'dev.done':fault),file('displaced'));
      }});
      const {b,item}=await repair(f,api);
      await assert.rejects(f.send(api,item,b));
      if(fault!=='complete')assert(!fs.existsSync(file('complete')));
      assert(!fs.existsSync(f.file(opdir+item.operation+'/complete')));
    }
    assert.equal(f.read(log),fault==='old log'?'external\n':'prior\n');
  });
}
for(const fault of ['digest','intent','proof','key','missing','missing-conflict','updated']) {
  test('R3 request publication evidence '+fault,async t=>{
    const f=fixture(t),b=await f.body('ask'),item=await f.api.preview(b);
    const {id}=await f.send(f.api,item,b),dir=opdir+item.operation+'/';
    const rel='standards/demo/requests/'+id+'.md';
    const change=(name,key)=>{const m=JSON.parse(f.read(dir+name));m[key]='0'.repeat(64);f.write(dir+name,JSON.stringify(m))};
    if(fault.startsWith('missing'))fs.unlinkSync(f.file(dir+'ask.done'));
    if(['intent','missing-conflict'].includes(fault))change('ask.intent','hash');
    if(fault==='digest')change('ask.intent','digest');
    if(fault==='proof')change('ask.done','intent');
    if(fault==='key')change('ask.done','key');
    if(fault==='updated')f.write(rel,f.read(rel).replace('status: new','status: proposed').replace('decision: ','decision: D001'));
    const valid=['missing','updated'].includes(fault);
    const scan=Function('guides','ROOT','teamModule','path','fs','readDir',
      slice('const STD_REQ_ID =','// 작업 현황의 팀장')+';return standardsRequests')(
        guides,f.root,teamModule,path,fs,d=>fs.existsSync(f.file(d))?fs.readdirSync(f.file(d)):[]);
    const client=teamModule.create(f.opts);
    assert.deepEqual([client.operation(item.operation).state,scan().length],valid?['completed',1]:['uncertain',0]);
    assert.equal(fs.readdirSync(f.file(path.dirname(rel))).length,1);
  });
}

for (const fault of ['none', 'settings.intent', 'settings.done', 'dev.done', 'doc', 'log']) {
  test('R3 combined publication recovery after restart ' + fault, async t => {
    const f = fixture(t);
    const client = teamModule.create({
      ...f.opts,
      hook: (phase, rel) => { if (phase === 'beforeMove' && rel === log) throw Error('stop'); },
    });
    const change = {...await f.body(), enabled:false, memo:'combined memo'};
    const first = await client.preview(change);
    await assert.rejects(f.send(client, first, change));
    assert.equal(f.read(log), 'prior\n');
    const api = teamModule.create(f.opts);
    assert.equal((await api.view('demo')).roles.dev.enabled, false);
    const {b, item, rec} = await repair({...f, op:first.operation}, api);
    if (fault === 'none') {
      await f.send(api, item, b);
      const lines = f.read(log).trimEnd().split('\n');
      assert.equal(lines.length, 2);
      assert.match(lines[1], /기준 .*끄기 .*combined memo/);
      assert.equal(lines[1], rec.entries[0].line);
      await assert.rejects(api.preview(b));
    } else {
      const rel = fault === 'doc' ? doc : fault === 'log' ? log : opdir + first.operation + '/' + fault;
      fs.renameSync(f.file(rel), f.file(rel+'.old-copy'));
      f.write(rel, f.read(rel+'.old-copy'));
      await assert.rejects(f.send(api, item, b), {status:409});
      assert.equal(f.read(log), 'prior\n');
      assert(!fs.existsSync(f.file(opdir + first.operation + '/complete')));
    }
  });
}
test('R3 an earlier same-role preview cannot bypass outstanding history', async t => {
  const f = fixture(t);
  const retry = await f.api.preview(await f.body('off'));
  const first = teamModule.create({...f.opts, hook:(phase, rel)=>{
    if (phase === 'beforeMove' && rel === log) throw Error('stop');
  }});
  const b = {...await f.body(),memo:'first'};
  await assert.rejects(f.send(first, await first.preview(b), b));
  await assert.rejects(f.api.apply({project:'demo',items:[retry]}),{status:409});
  assert.equal(f.read(log),'prior\n');
});

const endedField = '- 팀장: 개발 ctx_aaaa12345678 끝남';
const continued = [
  '  · 개발\n    ctx_a00112345678', '  · 개발 `ctx_a00112345678`',
  '- 팀장배정: 개발 [ctx_a00112345678]', '- 팀', '  · 보안', '    [ctx_a00112345678]',
  '- 팀장: 없음', '- 팀장 배정\n  개발\n  ctx_a00112345678', '  · 개발\n\n    [ctx_a00112345678]',
];
const contradictions = ['outer','scope'].flatMap(where =>
  [{partial:true},{truncated:true},{total:1},{hasMore:true},{nextCursor:'more'},{complete:false}]
    .map(flags=>({where,flags})));
for (const grouped of [false,true]) for (const gate of [0,1,2]) {
  test('R4 assignment and envelope gate '+gate+' grouped '+grouped, async t => {
    const failures = [];
    for (const [index, fault] of [...continued,...contradictions,'running'].entries()) {
      const f=fixture(t), base=task+endedField;
      // Hold malformed ledgers constant even when the running worker first appears later.
      const malformed = typeof fault==='string' && fault!=='running';
      f.write(ledger,base+(malformed?'\n'+fault:''));
      const activity=realActivity(f,(step,i)=>{
        if(step<gate || i!==0) return envelope();
        if(typeof fault==='string') return envelope([{dispatchId:malformed?'ctx_a00112345678':'ctx_aaaa12345678',state:'running',terminalState:'active'}]);
        const reply=envelope();
        Object.assign(fault.where==='outer'?reply:reply.result.scope,fault.flags);
        return reply;
      });
      const client=teamModule.create({...f.opts,activity}), before=f.read(table);
      let status=200;
      try {
        const items=[await client.preview(await f.body('off'))];
        if(grouped) items.push(await client.preview(await f.body('design')));
        await client.apply({project:'demo',items});
      } catch(e) { status=e.status; }
      const live=(await client.view('demo')).roles.dev.live;
      const saved=fs.existsSync(f.file('standards/demo/design.md'));
      if(status!==409 || live!==null || before!==f.read(table) || f.read(log)!=='prior\n' ||
          saved) failures.push(index);
    }
    assert.deepEqual(failures,[]);
  });
}
test('R4 ordinary worker, prose, settled and absent optional fields remain usable',async t=>{
  const f=fixture(t), api=teamModule.create({...f.opts,activity:realActivity(f,()=>envelope())});
  for(const s of ['- 워커: ctx_abcd12345678\n- 다음 행동: 팀장과 협의',endedField+'\n- 점검: 결과 개발 통과', '팀장이 의견을 검토한다.']){
    f.write(ledger,task+s);
    assert.deepEqual((await api.view('demo')).roles.dev.live,[]);
  }
  f.write(ledger,task+endedField);
  const b=await f.body('off');
  await f.send(api,await api.preview(b),b);
  assert.equal(f.read(log).split('끄기').length,2);
});
function reader(f) {
  return Function('guides','ROOT','teamModule','path','fs','readDir',
    slice('const STD_REQ_ID =','// 작업 현황의 팀장')+';return standardsRequests')(
    guides,f.root,teamModule,path,fs,d=>fs.existsSync(f.file(d))?fs.readdirSync(f.file(d)):[]);
}
for(const fault of ['header','edited','intent only','receipt only','stage','other key','missing','duplicate','invalid closure']){
  test('R4 route '+fault,async t=>{
    const f=fixture(t), b=await f.body('ask'), item=await f.api.preview(b);
    const {id}=await f.send(f.api,item,b), dir=opdir+item.operation+'/', rel='standards/demo/requests/'+id+'.md';
    const drop=n=>fs.unlinkSync(f.file(dir+n));
    if(['header','edited','intent only','receipt only'].includes(fault)){
      const s=f.read(rel).replace(/^operation: .*\n/m,'');
      f.write(rel,fault==='edited'?s.replace('note','changed'):s);
      if(fault==='intent only') drop('receipt');
      if(fault==='receipt only') drop('ask.intent');
    } else if(fault==='duplicate') {
      f.write(opdir+'b'.repeat(32)+'/receipt',f.read(dir+'receipt'));
    } else if(fault==='invalid closure') f.write(dir+'complete','{');
    else {
      drop('ask.done');drop('complete');
      if(fault!=='missing'){
        const m=JSON.parse(f.read(dir+'ask.intent'));
        m.staged=(fault==='stage'?'broken':'1/2/3')+'/'+m.hash;
        f.write(dir+'ask.intent',JSON.stringify(m));
      }
    }
    const scan=reader(f), restarted=teamModule.create(f.opts);
    assert.deepEqual([restarted.operation(item.operation).state,scan().length],
      fault==='missing'?['completed',1]:['uncertain',0]);
    const legacy='S20240101-010101-xyz';
    f.write('standards/demo/requests/'+legacy+'.md',f.read(rel).replace(/^operation: .*\n/m,''));
    assert(scan().some(x=>x.id===legacy));
  });
}
for(const fault of ['truncated','missing','closure','empty closure','role','project','lost proof','lost intent','lost stage']){
  test('R4 damaged history holds '+fault,async t=>{
    const f=await interrupted(t), meta=JSON.parse(f.read(f.dir+'changes'));
    if(fault==='truncated') f.write(f.dir+'changes','{');
    if(fault==='closure'||fault==='empty closure') f.write(f.dir+'complete',fault==='closure'?'{':'{}');
    if(fault==='role'||fault==='project'){
      if(fault==='role') meta.plans[0].role='design';
      else meta.project='beta';
      f.write(f.dir+'changes',JSON.stringify(meta));
    }
    const target={'missing':'changes','lost proof':'dev.done','lost intent':'dev.intent','lost stage':'settings.new'}[fault];
    if(target)fs.renameSync(f.file(f.dir+target),f.file('displaced'));
    const before=f.tree(), client=teamModule.create(f.opts);
    const v=await client.view('demo');
    assert.equal((await client.view('beta')).roles.dev.state,'ready');
    const b=await f.body('off');
    await assert.rejects(async()=>f.send(client,await client.preview(b),b),{status:409});
    assert(v.recovery.some(x=>x.operation===f.op&&!x.version));
    assert.deepEqual(f.tree(),before);
  });
}
const designLog='standards/demo/design-log.md';
async function pair(t,combined=false,at=log) {
  const f=fixture(t);
  f.write('ledger/beta.md','## B-1 test\n- 팀장: 없음\n');
  const client=teamModule.create({...f.opts,hook:(phase,rel)=>{
    if(phase==='beforeMove'&&rel===at)throw Error('stop');
  }});
  const dev={...await f.body(),memo:'DEV memo'};
  if(combined)dev.enabled=false;
  const items=[await client.preview(dev),await client.preview({...await f.body('design'),memo:'DESIGN memo'})];
  await assert.rejects(client.apply({project:'demo',items}),/stop/);
  return {...f,op:items[0].operation,dir:opdir+items[0].operation+'/'};
}
async function recoverPair(f,api,roles) {
  const [rec]=(await api.view('demo')).recovery;
  assert.deepEqual(rec.roles,roles);
  assert.equal(rec.operation,f.op);
  const b={action:'recover',project:'demo',role:roles[0],repair:f.op,version:rec.version};
  const item=await api.preview(b);
  return {rec,b,item,send:()=>f.send(api,item,b)};
}
async function disable(f,project){
  const api=teamModule.create(f.opts);
  const b={action:'change',project,role:'dev',enabled:false,version:(await api.view(project)).roles.dev.version};
  return api.apply({project,items:[await api.preview(b)]});
}
function exactPair(f,combined){
  for(const [path,memo] of [[log,'DEV memo'],[designLog,'DESIGN memo']]){
    const lines=f.read(path).split('\n').filter(x=>x.includes(f.op));
    assert.equal(lines.length,1);
    assert(lines[0].includes(memo) && lines[0].includes('기준'));
    assert.equal(lines[0].includes('끄기'),combined&&path===log);
    assert.equal(f.read(path).split(memo).length,2);
  }
}
for(const beta of [false,true])for(const retryFirst of [false,true]){
  test('R4 protect dependencies beta '+beta+' retry first '+retryFirst,async t=>{
    const f=await pair(t,beta,beta?log:designLog), p=beta?'beta':'demo';
    if(retryFirst){
      const before=f.tree();
      await assert.rejects(disable(f,p),{status:409});
      assert.deepEqual(f.tree(),before);
    }
    const fix=await recoverPair(f,teamModule.create(f.opts),beta?['dev','design']:['design']);
    await fix.send();
    await disable(f,p);
    exactPair(f,beta);
    assert.equal(f.read('standards/'+p+'/dev-log.md').split('끄기').length,2);
    assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery,[]);
  });
}
for(const stop of ['before first','after first','before second','after second','damaged','external']){
  test('R4 interrupted repair '+stop,async t=>{
    const f=await pair(t), early=stop==='before first', last=stop==='after second';
    const api=teamModule.create({...f.opts,hook:(phase,rel)=>{
      if(phase===(stop.startsWith('before')?'beforeMove':'published')&&
        rel===(stop.endsWith('second')?designLog:log))throw Error('stop again');
    }});
    const fix=await recoverPair(f,api,['dev','design']);
    await assert.rejects(fix.send(),/stop again/);
    await assert.rejects(fix.send(),{status:409});
    const client=teamModule.create(f.opts);
    if(stop==='damaged'||stop==='external'){
      if(stop==='external') f.write(log,f.read(log)+'external\n');
      else {
        const name=fs.readdirSync(f.file(f.dir)).find(n=>n.startsWith('dev-repair-')&&n.endsWith('.done'));
        assert(name);
        f.write(f.dir+name,'{}');
      }
      const before=f.tree();
      assert(!(await client.view('demo')).recovery[0].version);
      await assert.rejects(disable(f,'demo'),{status:409});
      assert.deepEqual(f.tree(),before);
      return;
    }
    if(!last){
      const before=(await client.view('demo')).recovery;
      assert.deepEqual((await client.view('demo')).recovery,before);
      if(!early) assert.equal(f.read(log).split(f.op).length,2);
      const next=await recoverPair(f,client,early?['dev','design']:['design']);
      assert.deepEqual(next.rec.entries,fix.rec.entries.slice(early?0:1));
      await next.send();
    }
    exactPair(f,false);
    await disable(f,'demo');
    assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery,[]);
  });
}

test('R4 missing or transplanted closure never authorizes a dependent write',async t=>{
  for(const transplant of [false,true]){
    const f=await pair(t);
    const fix=await recoverPair(f,teamModule.create(f.opts),['dev','design']);
    await fix.send();
    if(transplant) f.write(f.dir+'complete',f.read(f.dir+'complete').replace(f.op,'a'.repeat(32)));
    else fs.unlinkSync(f.file(f.dir+'complete'));
    const before=f.tree();
    await assert.rejects(disable(f,'demo'),{status:409});
    assert.deepEqual(f.tree(),before);
    exactPair(f,false);
  }
});
test('R4 safe later write across projects and external table conflict',async t=>{
  for(const combined of [false,true]){
    const f=await pair(t,combined);
    if(!combined){
      await disable(f,'beta');
      const fix=await recoverPair(f,teamModule.create(f.opts),['dev','design']);
      await fix.send();
      exactPair(f,false);
    }else{
      f.write(table,f.read(table).replace('term-test','term-external'));
      const before=f.tree();
      assert(!(await f.api.view('demo')).recovery[0].version);
      await assert.rejects(disable(f,'beta'),{status:409});
      assert.deepEqual(f.tree(),before);
    }
  }
});
test('R4 prior preview denied after sibling publication, both role orders',async t=>{
  for(const reverse of [false,true]){
    const f=fixture(t);
    const old=await f.api.preview(await f.body('off'));
    const api=teamModule.create({...f.opts,hook:(phase,rel)=>{
      if(phase==='beforeMove'&&rel===(reverse?log:designLog))throw Error('stop');
    }});
    const items=[await api.preview({...await f.body(),memo:'DEV memo'}),
      await api.preview({...await f.body('design'),memo:'DESIGN memo'})];
    if(reverse) items.reverse();
    await assert.rejects(api.apply({project:'demo',items}),/stop/);
    const before=f.tree();
    await assert.rejects(f.api.apply({project:'demo',items:[old]}),{status:409});
    assert.deepEqual(f.tree(),before);
    f.op=items[0].operation;
    const fix=await recoverPair(f,teamModule.create(f.opts),[reverse?'dev':'design']);
    await fix.send();
    exactPair(f,false);
  }
});
test('R4 unproven publication cannot disappear together with all its settings proofs',async t=>{
  const f=await pair(t,true);
  for(const name of ['settings.old','settings.intent','settings.done'])fs.renameSync(f.file(f.dir+name),f.file('other-'+name));
  const before=f.tree();
  assert(!(await f.api.view('demo')).recovery[0].version);
  await assert.rejects(disable(f,'beta'),{status:409});
  assert.deepEqual(f.tree(),before);
});

const dispatchId = 'ctx_abcdef123456';
const settled = {dispatchId,state:'succeeded',terminalState:'retained'};
const closed = '- 팀장: 개발 '+dispatchId+' 끝남';
for (const grouped of [false,true]) {
  async function exercise(t,{lead=closed,beta='- 워커: 없음',gate=0,page=0,row,allow=false}) {
    const f=fixture(t);
    f.write(ledger,task+lead);
    f.write('ledger/beta.md','## B-1 other\n'+beta);
    const before=[table,log,ledger,'ledger/beta.md'].map(f.read);
    let calls=0;
    const activity=realActivity(f,(step,i)=>{
      calls++;
      return envelope(step===gate && i===page && row?[row]:[]);
    });
    const api=teamModule.create({...f.opts,activity});
    const submit=async()=>{
      const items=[await api.preview(await f.body('off'))];
      if(grouped) items.push(await api.preview(await f.body('design')));
      await api.apply({project:'demo',items});
    };
    if(allow) {
      await submit();
      assert.deepEqual(teamModule.registry(f.root).rows.get('demo').on,[]);
      assert.equal(f.read(log).split('끄기').length,2);
      assert.equal(calls,15);
    } else {
      await assert.rejects(submit(),{status:409});
      assert.deepEqual([table,log,ledger,'ledger/beta.md'].map(f.read),before);
      assert.equal(calls,5*(gate+1));
    }
  }
  for(const [name,opts] of Object.entries({
    clean:{allow:true}, retained:{allow:true,page:2,row:settled,gate:2},
    teamField:{lead:'- 팀: 개발 '+dispatchId+' https://github.com/a/private/pull/2'},
    roleField:{lead:'- 팀장: 없음\n- 개발: '+dispatchId+' https://github.com/a/private/pull/2'},
    truncated:{lead:closed.replace('456','45'),row:runningRow()},
    duplicate:{beta:'- 워커: '+dispatchId},
    duplicateLead:{beta:closed}, malformedWorker:{beta:'- 워커: ctx_abcdef'},
    localDuplicate:{lead:'- 워커: '+dispatchId+'\n'+closed}
  })) test('D072 '+name+' grouped '+grouped,t=>exercise(t,opts));
  function runningRow(){return {dispatchId,state:'running',terminalState:'active'}}
  for(const gate of [0,1,2]) for(const [name,row] of Object.entries({
    missing:{dispatchId,state:'succeeded'}, mismatch:settled, running:runningRow(),
    shortInventory:{dispatchId:dispatchId.slice(0,-1),state:'running',terminalState:'active'},
    active:{...settled,terminalState:'active'}
  })) test('D072 '+name+' gate '+gate+' grouped '+grouped,t=>exercise(t,{gate,row}));
}
for (const field of ['팀장배정: 개발', '팀: 개발', '팀장: 없음\n- 개발:',
  '개발 배정:', '보안 담당', '팀 개발:', '팀장: 없음\n  - 디자인 배정：',
  '팀 배정: '+dispatchId+'\n  ·', '보안 담당 '+dispatchId+'\n  ·'])
test('D072 both PR readers keep adjacent public references in current and archive '+JSON.stringify(field),()=>{
  const current='## A-1 task\n- PR: https://github.com/a/public/pull/1\n- '+field+' '+dispatchId+' https://github.com/a/private/pull/2\n- PR: normal#3 https://github.com/a/public/pull/4';
  const archive=current.replace('A-1','A-2').replace('팀장배정:', '팀장: 없음\n  ·').replaceAll('public','other').replace('normal','older').replace('private','hidden');
  const {parseLedger,ledgerPrIndex}=Function('taskState','ledgerFiles','fs','allTasks',
    slice('const PR_RE =','// projects.md 표')+slice('function ledgerPrIndex(', 'return idx;')+'return idx;} return {parseLedger,ledgerPrIndex}')(
    {parse:()=>({})},()=>['current','archive'],{readFileSync:file=>({current,archive})[file]},()=>[]);
  for(const [s,repo] of [[current,'public'],[archive,'other']])
    assert.deepEqual(parseLedger(s)[0].prs,[1,4].map(i=>'https://github.com/a/'+repo+'/pull/'+i));
  for(const p of [{name:'demo'},{name:'demo',ledgerText:current}])
    assert.deepEqual(Object.keys(ledgerPrIndex([p])).sort(),['normal#3','older#3','other#1','other#4','public#1','public#4']);
});

test('D076 explicit role-tagged PR survives but team prose is excluded',()=>{
  const {parseLedger,ledgerPrIndex}=Function('taskState','ledgerFiles','fs','allTasks',
    slice('const PR_RE =','// projects.md 표')+slice('function ledgerPrIndex(', 'return idx;')+'return idx;} return {parseLedger,ledgerPrIndex}')(
    {parse:()=>({})},()=>['current','archive'],{readFileSync:file=>records[file]},()=>[]);
  const records={};
  for(const [i,file] of ['current','archive'].entries()){
    const url='https://github.com/example/'+file+'/pull/';
    records[file]=['## A-'+i+' test','- 팀장: 없음','- 보안：','  '+dispatchId+' '+url+'2',
      '- 팀 '+dispatchId+' '+url+'5',
      '- PR: (보안) ctx_'+file+'#4 '+url+'1','팀 회의 요약','  '+url+'3'].join('\n');
    assert.deepEqual(parseLedger(records[file])[0].prs,[url+'1']);
  }
  for(const p of [{name:'demo'},{name:'demo',ledgerText:records.current}]){
    const idx=ledgerPrIndex([p]);
    assert.equal(Object.keys(idx).length,4);
    for(const [i,file] of ['current','archive'].entries())
      for(const key of [file+'#1','ctx_'+file+'#4']) assert.equal(idx[key].task,'A-'+i);
  }
});

test('D076 explicit references require a unique section, source and repository',()=>{
  const files=['current','archive'], data={}, reads=[];
  const {parseLedger,ledgerPrIndex}=Function('taskState','ledgerFiles','fs','allTasks',
    slice('const PR_RE =','// projects.md 표')+slice('function ledgerPrIndex(', 'return idx;')+'return idx;} return {parseLedger,ledgerPrIndex}')(
    {parse:()=>({})},()=>files,{readFileSync:f=>{reads.push(f);return data[f]}},()=>[]);
  const seen=new Map();
  for(const [i,f] of files.entries()){
    const u='https://github.com/example/'+f+'/pull/';
    data[f]=['- PR: '+u+'9','## A-'+i+' task','- PR: '+u+'1 '+u+'2 #3',
      '- PR: #4','- PR: '+f+'#5 other'+i+'#6 #7','- PR: shared#8',
      '- 개발 **배정**:', '  '+dispatchId,'  - PR: '+u+'10','- 메모: '+u+'11',
      '- PR: memo '+u+'12','- PR: '+u+'13/files','~~~','- PR: '+u+'14','~~~',
      '### notes','- PR: '+u+'15','## broken','- PR: '+u+'16',
      '## B-1 dup','- PR: '+u+'17','## B-1 dup','- PR: '+u+'18',
      '## C-1 repeated','- PR: '+u+'19'].join('\r\n');
  }
  const tasks=files.flatMap(f=>parseLedger(data[f],seen));
  for(const t of tasks){
    const f=files[Number(t.id.slice(2))];
    assert.deepEqual(t.prs,t.id.startsWith('A-')?[1,2].map(n=>'https://github.com/example/'+f+'/pull/'+n):[]);
  }
  for(const cached of [false,true]){
    reads.length=0;
    const idx=ledgerPrIndex([{name:'demo',...(cached?{ledgerText:data.current}:{})}]);
    assert.deepEqual(reads,cached?['archive']:files);
    assert.equal(Object.keys(idx).length,10);
    for(const [i,f] of files.entries())
      for(const key of [f+'#1',f+'#2',f+'#3',f+'#5','other'+i+'#6'])
        assert.equal(idx[key].task,'A-'+i);
  }
});

test('D076 closed content preserves an owner, every emitted duplicate disputes it',()=>{
  const files=['current','archive','older'], data={};
  const [parse,index]=Function('taskState','ledgerFiles','fs','allTasks',
    slice('const PR_RE =','// projects.md 표')+slice('function ledgerPrIndex(', 'return idx;')+'return idx;}return [parseLedger,ledgerPrIndex]')(
    require('../task-state'),()=>files,{readFileSync:f=>data[f]},p=>p.tasks);
  const url='https://github.com/org/pub/pull/1';
  const real=['## A-1 real','- 상태: 진행 중','- 다음 행동: keep','- 사용자 할 일: check'].join('\n');
  const field='- PR: '+url+' #2 pub#3';
  const baseline=parse(real)[0];
  function check(current,archive='',older='',valid=false){
    Object.assign(data,{current,archive,older});
    const seen=new Map(), tasks=files.flatMap(f=>parse(data[f],seen));
    assert.deepEqual(tasks[0],{...baseline,prs:valid?[url]:[]});
    for(const t of tasks.slice(1))assert.deepEqual(t.prs,[]);
    for(const cached of [false,true]){
      const idx=index([{name:'demo',tasks,...(cached?{ledgerText:current}:{})}]);
      assert.deepEqual(Object.keys(idx).sort(),valid?['pub#1','pub#2','pub#3']:[]);
      for(const row of Object.values(idx))assert.deepEqual(row,{project:'demo',task:'A-1',status:baseline.status});
    }
  }
  for(const gap of ['- 메모: ok <!-- note -->','<!-- note -->','#123 참고','~~~\nexample\n~~~',
    '<!--\n- PR: hidden#4\n-->','~~~~txt\n~~~\n- PR: hidden#4\n~~~~','```\n- PR: hidden#4\n```'])
    check([real,gap,field].join('\n'),'','',true);
  for(const gap of ['## broken','### title','##A-2 malformed','<!--','~~~~\n~~~','~~~\n~~~ text',
    '<!--\n<!-- nested -->\n## B-1 hidden','-->','~~~\n## B-2 example\n~~~','<!--\n## B-2 example\n-->'])
    check([real,gap,field].join('\n'));
  for(const dupe of ['<!--\n## A-1 example\n-->','~~~\n## A-1 example\n~~~','## A-1 example <!-- note -->','## A-1  ']){
    const first=real+'\n'+field;
    check([first,dupe,field].join('\n'));
    check(first,dupe,first);
    check(real,first,dupe);
    check(first,dupe,'## C-2 other\n- PR: pub#2');
  }
});

test('D076 disputed explicit owners veto repository joins without publishing their URLs',()=>{
  const files=['current','archive'], data={};
  const [parse,index]=Function('taskState','ledgerFiles','fs','allTasks',
    slice('const PR_RE =','// projects.md 표')+slice('function ledgerPrIndex(', 'return idx;')+'return idx;}return [parseLedger,ledgerPrIndex]')(
    require('../task-state'),()=>files,{readFileSync:f=>data[f]},p=>p.tasks);
  const u='https://github.com/org/arc/pull/1', visible='https://github.com/other/arc/pull/5';
  const example='<!--\n## A-1 example\n- PR: '+u+'\n-->';
  const unique='## B-2 unique\n- PR: '+visible+'\n## C-3 short\n- PR: arc#6';
  for(const conflict of [true,false]){
    const real='## A-1 real\n- PR: '+(conflict?u:u.replace('/org/','/OTHER/'))+'\n  - PR: '+u;
    for(const [a,b] of [[real,example],[example,real],[example+'\n'+real,''],['',real+'\n'+example]]){
      for(const first of [true,false]){
        data.current=first?unique+'\n'+a:a;
        data.archive=first?b:b+'\n'+unique;
        const seen=new Map(), tasks=files.flatMap(f=>parse(data[f],seen));
        assert.deepEqual(tasks.flatMap(t=>t.prs),[visible]);
        assert.deepEqual(seen.get('A-1').refs,[]);
        for(const cached of [true,false]){
          const idx=index([{name:'demo',tasks,...(cached?{ledgerText:data.current}:{})}]);
          assert.deepEqual(Object.keys(idx).sort(),conflict?[]:['arc#5','arc#6']);
          if(!conflict)assert.deepEqual([idx['arc#5'].task,idx['arc#6'].task],['B-2','C-3']);
        }
      }
    }
  }
});

for(const grouped of [false,true]) for(const label of ['**개발** 배정','개발(담당)'])
  for(const split of [false,true]) test('D077 '+label+' split '+split+' grouped '+grouped,async t=>{
    const f=fixture(t);
    f.write(ledger,task+'- '+label+': '+dispatchId+(split?'\n  ':' ')+'https://github.com/example/private/pull/2');
    const snapshot=()=>fs.readdirSync(f.root,{recursive:true}).sort()
      .filter(rel=>fs.statSync(f.file(rel)).isFile()).map(rel=>[rel,f.read(rel)]);
    const before=snapshot();
    let calls=0;
    const api=teamModule.create({...f.opts,activity:realActivity(f,()=>{calls++;return envelope()})});
    async function submit(){
      const items=[await api.preview(await f.body('off'))];
      if(grouped)items.push(await api.preview(await f.body('design')));
      await api.apply({project:'demo',items});
    }
    const status=await submit().then(()=>"resolved",error=>error.status);
    const after=snapshot();
    const changed=after.filter(([rel,value])=>!before.some(([k,v])=>k===rel&&v===value)).map(([rel])=>rel);
    t.diagnostic(JSON.stringify({status,calls,changed,removed:before.filter(([rel])=>!after.some(([k])=>k===rel)).length}));
    assert.equal(status,409);
    assert.deepEqual(after,before);
    assert.equal(calls,5);
  });

// Capture even transient mutations, excluding only the simulated external writer.
function watchBatch(t, f) {
  const events = [];
  let external = false;
  // AP-82: Windows의 readdirSync는 `ledger\demo.md`처럼 역슬래시를 준다. inject()의 `ledger/demo.md`와 맞도록 `/`로 바꾼다.
  const snapshot = () => fs.readdirSync(f.root, { recursive: true }).map(rel => rel.split(path.sep).join('/')).sort().map(rel => {
    const stat = fs.lstatSync(f.file(rel));
    return [rel, stat.mode, stat.ino, stat.isDirectory() ? null : fs.readFileSync(f.file(rel)).toString('hex')];
  });
  let expected = snapshot();
  for (const key of ['openSync','mkdirSync','writeFileSync','writeSync','unlinkSync','renameSync',
                     'linkSync','rmSync','rmdirSync','copyFileSync','truncateSync']) {
    const original = fs[key];
    t.mock.method(fs, key, (...args) => {
      const flags = args[1];
      if (!external && (key !== 'openSync' || (typeof flags === 'number'
        ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)
        : /[wa+]/.test(flags)))) events.push(key);
      return original(...args);
    });
  }
  return {
    events,
    inject(rel, value) {
      external = true;
      try { f.write(rel, value); } finally { external = false; }
      expected = expected.filter(([name]) => name !== rel);
      expected.push(snapshot().find(([name]) => name === rel));
      expected.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
    },
    async unchanged() {
      const immediate = snapshot();
      await teamModule.create(f.opts).view('demo');
      t.diagnostic(JSON.stringify({ writes: events.length, design: fs.existsSync(f.file('standards/demo/design.md')) }));
      assert.deepEqual(events, []);
      assert.deepEqual(immediate, expected);
      assert.deepEqual(snapshot(), expected);
    }
  };
}
for (const order of ['single','first','last'])
  for (const label of ['**개발** 배정','개발(담당)','__개발__ **배정**','**개발**(담당)','개발 (담당)','개발 **배정**'])
    for (const split of [false,true]) test('Batch refusal '+[order,label,split].join(' '), async t => {
      const f = fixture(t);
      f.write(ledger, task + closed);
      const bad = task + '- ' + label + ': ' + dispatchId + (split ? '\n  ' : ' ') + 'https://github.com/example/private/pull/2';
      let boundary = false, injected = false, watch;
      const reader = realActivity(f, () => envelope());
      const api = teamModule.create({...f.opts,
        hook(event, rel) {
          // The baseline invokes its last activity reader at the table move.
          if (event === 'beforeDisableAuthorization' || (event === 'beforeMove' && rel === table)) boundary = true;
        },
        activity(p) {
          if (boundary && !injected) {
            injected = true;
            watch.inject(ledger, bad);
          }
          return reader(p);
        }
      });
      const items = [await api.preview(await f.body('off'))];
      if (order !== 'single') items.push(await api.preview(await f.body('design')));
      if (order === 'last') items.reverse();
      watch = watchBatch(t, f);
      await assert.rejects(api.apply({project:'demo', items}), {status:409});
      assert.ok(injected);
      assert.equal(f.read(ledger), bad);
      await watch.unchanged();
    });

for (const reverse of [false, true]) {
  for (const fault of ['dev','security','unknown','read','owner','received','broken','allow']) {
    test('Batch mixed '+fault+' reverse '+reverse, async t => {
      const f = fixture(t);
      f.write(table, head + row('demo','개발·보안') + row('beta'));
      f.write('standards/demo/security.md','old security');
      f.write(ledger, task + closed);
      f.write('settings/sync-received.json', JSON.stringify({seq:0, items:[]}));
      let final = false, watch;
      const trace = [];
      const reader = realActivity(f, () => envelope());
      const api = teamModule.create({...f.opts,
        hook(event, rel) {
          if (event === 'beforeDisableAuthorization') final = true;
          if (event === 'published') trace.push(rel);
        },
        async activity(p) {
          if (!final) return reader(p);
          trace.push('authorize');
          assert.deepEqual(watch.events, []);
          if (fault === 'read') throw Error('unavailable');
          if (fault === 'owner') watch.inject('ledger/beta.md', '## B-1 other\n' + closed);
          if (fault === 'received') watch.inject('settings/sync-received.json', JSON.stringify({
            seq:1, items:[{path:'standards/demo/design.md', seq:1, kind:'standard', sha:'a'.repeat(40)}]
          }));
          if (fault === 'broken') watch.inject('settings/sync-received.json', '{');
          const live = await reader(p);
          if (fault === 'unknown') live.security = null;
          if (fault === 'dev' || fault === 'security') live[fault] = ['A-1'];
          return live;
        }
      });
      const items = [
        await api.preview({...await f.body(), enabled:false, memo:'dev edit'}),
        await api.preview({...await f.body('design'), enabled:true, memo:'design edit'}),
        await api.preview({...await f.body('off'), role:'security', version:(await f.api.view('demo')).roles.security.version})
      ];
      if (reverse) items.reverse();
      watch = watchBatch(t, f);
      const submit = () => api.apply({project:'demo',items});
      if (fault !== 'allow') {
        await assert.rejects(submit(), {status:409});
        assert.deepEqual(trace, ['authorize']);
        await watch.unchanged();
        return;
      }
      assert.ok((await submit()).ok);
      await assert.rejects(submit(), {status:409});
      assert.deepEqual(teamModule.registry(f.root).rows.get('demo').on, ['디자인']);
      assert.equal(trace[0], 'authorize');
      assert.equal(trace.indexOf(table), 3);
      assert.equal(trace.length, 7);
      assert.equal(new Set(trace).size, 7);
      for (const rel of [doc,'standards/demo/design.md']) assert.equal(f.read(rel), 'proposed');
      for (const rel of [log, designLog, 'standards/demo/security-log.md'])
        assert.equal(f.read(rel).split(items[0].operation).length, 2);
      assert.deepEqual((await teamModule.create(f.opts).view('demo')).recovery, []);
    });
  }
}

for (const fault of ['sync.run','team-publish.run','backup','destination','restore']) {
  test('Batch interrupted move '+fault, async t => {
    const f = fixture(t);
    let old, injected = false;
    const api = teamModule.create({...f.opts, hook(event, rel) {
      if (event !== 'afterMove' || rel !== table) return;
      injected = true;
      if (fault === 'destination') f.write(table, 'competitor');
      else if (fault !== 'restore') {
        const file = fault === 'backup' ? old : 'settings/' + fault;
        fs.renameSync(f.file(file), f.file(file+'.kept'));
        f.write(file, fault === 'backup' ? 'foreign' : f.read(file+'.kept'));
      }
      throw Error('interrupted');
    }});
    const item = await api.preview(await f.body('off'));
    old = opdir + item.operation + '/settings.old';
    const original = f.read(table);
    await assert.rejects(api.apply({project:'demo',items:[item]}));
    assert.ok(injected);
    assert.equal(f.read(log), 'prior\n');
    assert.ok(!fs.existsSync(f.file(opdir + item.operation + '/complete')));
    if (fault === 'restore') {
      assert.equal(f.read(table), original);
      assert.equal(teamModule.blocked(f.root), false);
    } else {
      for (const lock of ['sync.run','team-publish.run']) assert.equal(f.read('settings/'+lock), item.operation);
      assert.equal(f.read(old), fault === 'backup' ? 'foreign' : original);
      if (fault === 'destination') assert.equal(f.read(table), 'competitor');
      else assert.ok(!fs.existsSync(f.file(table)));
    }
  });
}

test('team and scoped guides accept only the two registry headers and reject duplicate projects', async (t) => {
  const { root, write, api } = fixture(t);
  const handler = new Function('ROOT', 'team', 'teamModule', 'guides', 'url', 'req', 'send', 'res',
    'return (async () => {' + slice("if (['/api/team',", "if (req.method === 'POST' && url.pathname === '/api/queue/first')") + '})();');
  const current = head.replace('장부', '작업 목록');
  for (const [header, rows, expected] of [
    [head, row('demo'), 200],
    [current, row('demo'), 200],
    [current.replace('작업 목록', '작업목록'), row('demo'), 409],
    [current.replace('PM 상태', '상태'), row('demo'), 409],
    [current, row('demo') + row('demo'), 409],
  ]) {
    write(table, header + rows);
    for (const route of ['team', 'guides']) {
      const url = new URL('http://localhost/api/' + route + '?project=demo');
      const status = await handler(root, api, teamModule, guides, url, { method: 'GET', headers: {} },
        (_, code) => code, null);
      assert.equal(status, expected, route + ' ' + header);
    }
  }
});
