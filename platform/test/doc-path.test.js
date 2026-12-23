'use strict';
// AP-73: /api/doc (readDoc) path checks. Runs readDoc from server.js against a temporary ai-team copy.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const i = source.indexOf('const DOC_DIRS'), k = source.indexOf('function readDoc(', i), j = k + source.slice(k).search(/\r?\n}\r?\n/);
assert.ok(i >= 0 && j > i, 'readDoc block');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap73-'));
const ROOT = path.join(base, 'ai-team');
const put = (rel, body) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
put('ai-team/runs/T-1/report.md', '# 보고\n고객사에 확인할 것');
put('ai-team/runs/T-1/scratch/db/fix.sql', 'select 1;');
put('ai-team/runs/T-1/health.txt', 'ok');
put('ai-team/runs/T-1/lists/a.tsv', 'a\tb');
put('ai-team/runs/T-1/lists/b.png', 'x');
put('ai-team/runs/T-1/bin.txt', 'a\u0000b');
put('ai-team/runs/T-1/.env', 'X=1');
put('ai-team/runs/T-1/secret-notes.md', 'x');
put('ai-team/runs/T-1/app.env', 'X=1');
put('ai-team/runs/T-1/big.md', 'x'.repeat(200001));
put('ai-team/standards/p/dev.md', '기준');
put('ai-team/platform/config.json', '{}');
// AP-73 보안 점검 1번: 내용 검사용 가짜 키. 실제 키 머리 줄이 이 파일에 그대로 남지 않게 나눠 쓴다(release.js 검사).
const PEM = '-----BEGIN ' + 'PRIVATE KEY-----\nMIIBdummydummydummy\n-----END ' + 'PRIVATE KEY-----\n';
put('ai-team/runs/T-2/scratch/src/app/src/external/data/proj-1a2b3-0123456789ab.json',
  JSON.stringify({ type: 'service_account', project_id: 'dummy', private_key: PEM, client_email: 'x@example.com' }));
put('ai-team/runs/T-2/scratch/keys/proj-1a2b3-0123456789ab.json',
  JSON.stringify({ type: 'service_account', project_id: 'dummy', private_key: PEM, client_email: 'x@example.com' }));
put('ai-team/runs/T-2/scratch/keys/other.json', '{"a":1}');
put('ai-team/runs/T-2/scratch/notes.txt', 'memo\n' + PEM);
put('ai-team/runs/T-2/scratch/aws.txt', 'key AKIA' + 'ABCDEFGHIJKLMNOP');
put('ai-team/runs/T-2/scratch/sa-only.json', '{"type": "service_account"}');
put('ai-team/runs/T-2/scratch/db/prepared.sql', 'update t set a = 1;');
put('ai-team/runs/T-2/lead.md', '서비스 계정 JSON(`"type": "service_account"`)이 있다. password: 바꾼뒤에다시적기');
put('ai-team/runs/T-2/scratch/clone/.git/HEAD', 'ref: refs/heads/main');
put('ai-team/runs/T-2/scratch/clone/README.md', 'repo');
put('ai-team/runs/T-2/scratch/clone/docs/a.md', 'repo doc');
put('ai-team/runs/T-2/scratch/proj-firebase-adminsdk-x.json', '{}');
put('ai-team/runs/T-2/scratch/auth.json', '{}');
put('ai-team/harness/pm.md', 'rules');
put('ai-team/harness/repos/r.md', 'profile');
put('ai-team/harness/servers/s.md', 'server');
put('outside/leak.md', 'outside');
put('personal_token/gh.txt', 'tok');
let junction = true;
try {
  fs.symlinkSync(path.join(base, 'outside'), path.join(ROOT, 'runs', 'T-1', 'out'), 'junction');
  fs.symlinkSync(path.join(base, 'personal_token'), path.join(ROOT, 'runs', 'T-1', 'pt'), 'junction');
} catch { junction = false; }

const ctx = { fs, path, ROOT, SECRET_VALUE_RES: require('../tidy').SECRET_VALUE_RES };
vm.createContext(ctx);
vm.runInContext(source.slice(i, j) + '\n}' + '\nthis.readDoc = readDoc;', ctx);
const code = p => ctx.readDoc(p)[0];
const names = p => [...ctx.readDoc(p)[1].entries].map(e => e.name); // vm 영역의 배열을 이 영역의 배열로 바꾼다

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test('reads files inside allowed folders', () => {
  assert.equal(ctx.readDoc('runs/T-1/report.md')[1].text, '# 보고\n고객사에 확인할 것');
  assert.equal(ctx.readDoc('runs/T-1/scratch/db/fix.sql')[1].text, 'select 1;');
  assert.equal(code('runs/T-1/health.txt'), 200);
  assert.equal(code('standards/p/dev.md'), 200);
});

test('lists a folder with text files and subfolders only', () => {
  const [c, out] = ctx.readDoc('runs/T-1/lists/');
  assert.equal(c, 200);
  assert.equal(JSON.stringify(out.entries), JSON.stringify([{ name: 'a.tsv', dir: false }]));
  const top = ctx.readDoc('runs/T-1/')[1].entries.map(e => e.name);
  assert.ok(top.includes('scratch') && top.includes('report.md'));
  for (const hidden of ['.env', 'secret-notes.md', 'app.env']) assert.ok(!top.includes(hidden), hidden);
});

test('refuses traversal, absolute and outside paths', () => {
  for (const p of ['runs/T-1/../../outside/leak.md', '../outside/leak.md', 'runs/../platform/config.json',
    'D:/workspace/personal_token/gh.txt', 'D:\\workspace\\personal_token\\gh.txt', '/etc/passwd',
    'runs\\T-1\\report.md', 'platform/config.json', 'personal_token/gh.txt', 'runs', 'runs/', '', 'runs/T-1/con.md'])
    assert.equal(code(p), 400, p);
});

test('refuses secret-like names and non-text files', () => {
  for (const p of ['runs/T-1/.env', 'runs/T-1/secret-notes.md', 'runs/T-1/app.env', 'runs/T-1/lists/b.png', 'runs/T-1/personal_token/x.md'])
    assert.equal(code(p), 400, p);
  assert.equal(code('runs/T-1/bin.txt'), 415);
  assert.equal(code('runs/T-1/big.md'), 413);
  assert.equal(code('runs/T-1/none.md'), 404);
});

test('refuses junctions that lead outside', { skip: !junction && 'junction not available' }, () => {
  assert.equal(code('runs/T-1/out/leak.md'), 400);
  assert.equal(code('runs/T-1/out/'), 400);
  assert.equal(code('runs/T-1/pt/gh.txt'), 400);
  assert.ok(!ctx.readDoc('runs/T-1/')[1].entries.some(e => e.name === 'pt'), 'links are not listed');
});

test('refuses a service-account key under a cloned source path and hides it from the listing (lead retest a)', () => {
  // AP-84부터 src/ 아래는 경로만으로 403이다. 내용 검사는 src 밖의 keys/에서 본다.
  const src = 'runs/T-2/scratch/src/app/src/external/data/';
  assert.equal(code(src + 'proj-1a2b3-0123456789ab.json'), 403);
  assert.equal(code(src), 403);
  const dir = 'runs/T-2/scratch/keys/';
  assert.equal(code(dir + 'proj-1a2b3-0123456789ab.json'), 403);
  assert.equal(code(dir + 'other.json'), 200);
  assert.deepEqual(names(dir), ['other.json']);
});

test('refuses a harmless name whose content holds a private key or token (lead retest b)', () => {
  for (const p of ['runs/T-2/scratch/notes.txt', 'runs/T-2/scratch/aws.txt', 'runs/T-2/scratch/sa-only.json']) {
    const [c, out] = ctx.readDoc(p);
    assert.equal(c, 403, p);
    assert.equal(out.text, undefined, p);
  }
  const names = ctx.readDoc('runs/T-2/scratch/')[1].entries.map(e => e.name);
  for (const hidden of ['notes.txt', 'aws.txt', 'sa-only.json', 'proj-firebase-adminsdk-x.json', 'auth.json', 'clone']) assert.ok(!names.includes(hidden), hidden);
  assert.ok(names.includes('db') && names.includes('keys') && !names.includes('src'));
});

test('keeps sql files, list folders and docs that only mention secrets readable (lead retest c)', () => {
  assert.equal(code('runs/T-2/scratch/db/prepared.sql'), 200);
  assert.equal(code('runs/T-1/scratch/db/fix.sql'), 200);
  assert.equal(code('runs/T-1/lists/'), 200);
  assert.equal(code('runs/T-2/lead.md'), 200);
});

test('refuses cloned repos, secret-like names and harness data folders', () => {
  for (const p of ['runs/T-2/scratch/clone/README.md', 'runs/T-2/scratch/clone/docs/a.md', 'runs/T-2/scratch/clone/'])
    assert.equal(code(p), 403, p);
  for (const p of ['runs/T-2/scratch/proj-firebase-adminsdk-x.json', 'runs/T-2/scratch/auth.json', 'harness/repos/r.md', 'harness/repos/', 'harness/servers/s.md', 'harness/servers/'])
    assert.equal(code(p), 400, p);
  assert.equal(code('harness/pm.md'), 200);
});

test('refuses Windows path tricks from the lead record (lead retest d)', () => {
  for (const p of ['\\\\?\\C:\\x.md', 'runs/T-1/REPORT~1.MD', 'runs/T-1 /report.md', 'RUNS/T-1/report.md', 'runs/T-1/report.md ', 'runs/T-1/report.md.'])
    assert.equal(code(p), 400, JSON.stringify(p));
  assert.equal(code('runs/T-1./report.md'), 404);
});
// ---- AP-84: 목록 숨김(Low), scratch의 복사한 소스 트리, 목록 상한, harness 규칙 파일만 ----
put('ai-team/runs/T-1/u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('memo\n' + PEM, 'utf16le')]));
put('ai-team/runs/T-3/scratch/src-develop/src/external/data/cfg.json', '{"db":"main"}');
put('ai-team/runs/T-3/scratch/src-develop/README.md', 'copied');
put('ai-team/runs/T-3/scratch/app/package.json', '{}');
put('ai-team/runs/T-3/scratch/app/config/ormconfig.json', '{"host":"db"}');
put('ai-team/runs/T-3/scratch/web/Dist/main.json', '{}');
put('ai-team/runs/T-3/scratch/web/notes.md', 'web notes');
put('ai-team/runs/T-3/scratch/db/prepared.sql', 'update t set a = 1;');
put('ai-team/runs/T-3/scratch/notes.md', 'memo');
put('ai-team/runs/T-3/src/plan.md', 'outside scratch');
put('ai-team/runs/T-3/lists/a.tsv', 'a\tb');
put('ai-team/harness/worker.md', 'rules');
put('ai-team/harness/security-lead.md', 'rules');
put('ai-team/harness/orchestrator-notes.md', 'cos memo');
put('ai-team/harness/notes.txt', 'x');
put('ai-team/harness/stages/10-plan.md', 'stage');
put('ai-team/harness/stages/x.txt', 'x');
put('ai-team/harness/stages/sub/y.md', 'x');
put('ai-team/harness/skills/bug-fix.md', 'skill');
put('ai-team/harness/other/z.md', 'x');
for (let n = 0; n < 12; n++) put(`ai-team/runs/T-4/many/f${String(n).padStart(2, '0')}.md`, 'x'.repeat(1000));
let srcJunction = true;
try { fs.symlinkSync(path.join(ROOT, 'runs', 'T-3', 'scratch', 'app', 'config'), path.join(ROOT, 'runs', 'T-3', 'cfg'), 'junction'); } catch { srcJunction = false; }

test('listings hide files the file route refuses: too big, NUL/UTF-16 (AP-84 Low)', () => {
  assert.equal(code('runs/T-1/u16.txt'), 415);
  const names = ctx.readDoc('runs/T-1/')[1].entries.map(e => e.name);
  for (const hidden of ['big.md', 'bin.txt', 'u16.txt']) assert.ok(!names.includes(hidden), hidden);
  assert.ok(names.includes('health.txt'));
});

test('refuses copied source trees under runs/*/scratch without .git (AP-84)', () => {
  for (const p of ['runs/T-3/scratch/src-develop/src/external/data/cfg.json', 'runs/T-3/scratch/src-develop/src/',
    'runs/T-3/scratch/app/config/ormconfig.json', 'runs/T-3/scratch/app/', 'runs/T-3/scratch/web/Dist/main.json'])
    assert.equal(code(p), 403, p);
  assert.equal(code('runs/T-3/scratch/src-develop/README.md'), 200);
  assert.deepEqual(names('runs/T-3/scratch/src-develop/'), ['README.md']);
  assert.deepEqual(names('runs/T-3/scratch/web/'), ['notes.md']);
  assert.deepEqual(names('runs/T-3/scratch/'), ['db', 'src-develop', 'web', 'notes.md']);
  assert.equal(code('runs/T-3/scratch/db/prepared.sql'), 200);
  assert.equal(code('runs/T-3/lists/'), 200);
  assert.equal(code('runs/T-3/src/plan.md'), 200, 'the source rule applies only below scratch');
});

test('refuses a junction outside scratch that leads into a copied tree (AP-84)', { skip: !srcJunction && 'junction not available' }, () => {
  assert.equal(code('runs/T-3/cfg/ormconfig.json'), 403);
  assert.equal(code('runs/T-3/cfg/'), 403);
});

test('opens only harness rule files, stages and skills (AP-84)', () => {
  for (const p of ['harness/pm.md', 'harness/worker.md', 'harness/security-lead.md', 'harness/PM.md', 'harness/stages/10-plan.md', 'harness/skills/bug-fix.md', 'harness/stages/'])
    assert.equal(code(p), 200, p);
  for (const p of ['harness/orchestrator-notes.md', 'harness/notes.txt', 'harness/stages/x.txt', 'harness/stages/sub/y.md', 'harness/stages/sub/', 'harness/other/z.md', 'harness/other/'])
    assert.equal(code(p), 400, p);
  assert.deepEqual(names('harness/stages/'), ['10-plan.md']);
});

test('caps how much one listing reads (AP-84)', () => {
  // 상한 값만 작게 바꾼 readDoc로 확인한다.
  const run = (repl) => {
    const small = vm.createContext({ fs, path, ROOT, SECRET_VALUE_RES: ctx.SECRET_VALUE_RES });
    let src = source.slice(i, j) + '\n}' + '\nthis.readDoc = readDoc;';
    for (const [k2, v] of Object.entries(repl)) src = src.replace(new RegExp(`const ${k2} = \\d+;`), `const ${k2} = ${v};`);
    vm.runInContext(src, small);
    return small.readDoc('runs/T-4/many/')[1];
  };
  let out = run({ DOC_LIST_SCAN_MAX: 5 });
  assert.equal(out.entries.length, 5); assert.equal(out.more, 7);
  out = run({ DOC_LIST_SCAN_BYTES: 3500 });
  assert.equal(out.entries.length, 3); assert.equal(out.more, 9);
  out = run({ DOC_LIST_READ_MAX: 4 });
  assert.equal(out.truncated, true); assert.equal(out.entries.length, 4);
  out = run({ DOC_LIST_MAX: 2 });
  assert.equal(out.entries.length, 2); assert.equal(out.more, 10);
});

test('깊은 하드링크와 최상위 폴더 별칭은 목록과 본문에서 모두 거절한다', {skip: !junction}, () => {
  put('ai-team/runs/T-4/scratch/deep/ok.txt', 'plain');
  const dir = 'runs/T-4/scratch/deep/';
  fs.linkSync(path.join(base, 'outside/leak.md'), path.join(ROOT, dir, 'linked.md'));
  assert.deepEqual(names(dir), ['ok.txt']);
  assert.equal(code(dir + 'linked.md'), 400);
  put('outside/T-4/note.md', 'outside');
  const alias = path.join(ROOT, 'requests');
  fs.symlinkSync(path.join(base, 'outside'), alias, 'junction');
  try {
    assert.equal(code('requests/T-4/'), 400);
    assert.equal(code('requests/T-4/note.md'), 400);
  } finally { fs.unlinkSync(alias); }
});
