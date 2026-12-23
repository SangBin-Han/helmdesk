// AP-40: guides.js(역할 지침 API)의 허용 범위를 시험한다. 실행: node platform/test/guides.test.js
// 보안 기준 7절 2번: 읽기는 harness/의 역할 규칙 파일과 standards/<프로젝트>/*.md, 직접 수정은 standards/<프로젝트>/(design|dev|security).md만.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const guides = require('../guides');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap40-guides-'));
try {
  fs.mkdirSync(path.join(root, 'harness'));
  fs.mkdirSync(path.join(root, 'standards', 'fx'), { recursive: true });
  fs.writeFileSync(path.join(root, 'harness', 'pm.md'), '# PM rules\n');
  fs.writeFileSync(path.join(root, 'harness', 'orchestrator.md'), '# Orchestrator\n');
  fs.writeFileSync(path.join(root, 'harness', 'design-lead.md'), '# Design lead\n');
  fs.writeFileSync(path.join(root, 'standards', 'fx', 'design.md'), '# 디자인 기준\n\n가. 첫 줄\n');
  fs.writeFileSync(path.join(root, 'standards', 'fx', 'design-log.md'), '# 기록\n');
  const NOW = '2026-12-11 22:30';

  // 읽기
  assert.strictEqual(guides.read(root, 'harness/pm.md')[0], 200);
  assert.strictEqual(guides.read(root, 'standards/fx/design.md')[0], 200);
  assert.strictEqual(guides.read(root, 'harness/orchestrator.md')[0], 400, '역할 목록에 없는 규칙 파일은 읽지 않는다');
  for (const bad of ['../secret.md', 'standards/fx/../../x.md', 'standards\\fx\\design.md', 'standards/fx/con.md', 'ledger/fx.md', 'standards/fx/design.txt'])
    assert.ok(guides.read(root, bad)[0] >= 400, bad);
  // 목록
  const [lc, lo] = guides.list(root, 'fx');
  assert.strictEqual(lc, 200);
  const design = lo.roles.find(r => r.id === 'design');
  assert.deepStrictEqual(design.docs.map(d => [d.path, d.exists, d.editable]), [['harness/design-lead.md', true, false], ['standards/fx/design.md', true, true], ['standards/fx/design-log.md', true, false]]);
  assert.strictEqual(lo.roles.find(r => r.id === 'pm').docs[0].upper, true);
  assert.strictEqual(guides.list(root, '../x')[0], 400);

  // 직접 수정: 규칙 파일과 기록 파일은 거절
  assert.strictEqual(guides.save(root, { path: 'harness/pm.md', text: 'x', baseMtimeMs: 0 }, NOW)[0], 403);
  assert.strictEqual(guides.save(root, { path: 'harness/design-lead.md', text: 'x', baseMtimeMs: 0 }, NOW)[0], 403);
  assert.strictEqual(guides.save(root, { path: 'standards/fx/design-log.md', text: 'x', baseMtimeMs: 0 }, NOW)[0], 403);
  // 수정 시각이 다르면 거절
  const [, r0] = guides.read(root, 'standards/fx/design.md');
  assert.strictEqual(guides.save(root, { path: 'standards/fx/design.md', text: r0.text + '나. 둘째 줄\n', baseMtimeMs: r0.mtimeMs - 1000 }, NOW)[0], 409);
  // 저장하면 파일이 바뀌고 기록에 한 줄이 남는다
  const [sc, so] = guides.save(root, { path: 'standards/fx/design.md', text: r0.text.replace('첫 줄', '첫 줄 고침') + '나. 둘째 줄\n', baseMtimeMs: r0.mtimeMs, memo: '오타|수정\n' }, NOW);
  assert.strictEqual(sc, 200, JSON.stringify(so));
  assert.deepStrictEqual([so.added, so.removed], [2, 1]);
  assert.ok(fs.readFileSync(path.join(root, 'standards', 'fx', 'design.md'), 'utf8').includes('나. 둘째 줄'));
  const log = fs.readFileSync(path.join(root, 'standards', 'fx', 'design-log.md'), 'utf8');
  assert.ok(log.includes(`- ${NOW} 사용자 직접 수정: standards/fx/design.md (+2 -1줄) 오타 수정`), log);
  assert.ok(!fs.existsSync(path.join(root, 'standards', 'fx', 'design.md.tmp')));

  // 수정 요청: 기준 문서는 그 역할, 규칙 파일은 projects.md에서 harness/를 맡는 프로젝트의 개발 팀장(AP-54)
  const [ac, ao] = guides.ask(root, { path: 'standards/fx/design.md', quote: '# 제목\n---', opinion: '바꿔 주세요' }, NOW);
  assert.strictEqual(ac, 200);
  assert.deepStrictEqual([ao.project, ao.role], ['fx', '디자인']);
  assert.match(ao.id, /^S\d{8}-\d{6}-[a-z0-9]{3}$/);
  const req = fs.readFileSync(path.join(root, 'standards', 'fx', 'requests', ao.id + '.md'), 'utf8');
  assert.ok(req.startsWith('---\nstatus: new\nrole: 디자인\ndoc: standards/fx/design.md\n'), req);
  assert.ok(req.includes('> # 제목\n> ---'), '사용자 글은 인용 줄로 들어간다');
  // AP-54: 규칙 파일을 맡는 프로젝트(platformProject). projects.md가 없으면 '', 규칙 파일 수정 요청은 400이고 폴더를 만들지 않는다.
  const reqDir = path.join(root, 'standards', 'requests');
  assert.strictEqual(guides.platformProject(root), '');
  assert.strictEqual(guides.ask(root, { path: 'harness/pm.md', opinion: '규칙 변경 요청' }, NOW)[0], 400);
  assert.ok(!fs.existsSync(reqDir), '맡는 프로젝트가 없으면 standards/requests/를 만들지 않는다');
  const table = rows => '# 프로젝트 목록\n\n| 프로젝트 | 장부 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |\n| --- | --- | --- | --- | --- | --- |\n'
    + rows.map(([n, scope]) => `| ${n} | \`ledger/${n}.md\` | ${scope} | 없음 | 종료 | 개발 |\n`).join('');
  const projectsMd = path.join(root, 'projects.md');
  // 맞는 줄이 없으면 ''
  fs.writeFileSync(projectsMd, table([['shop-app', '`D:\\www\\shop-app` 개발']]));
  assert.strictEqual(guides.platformProject(root), '');
  assert.strictEqual(guides.ask(root, { path: 'harness/pm.md', opinion: '규칙 변경 요청' }, NOW)[0], 400);
  assert.ok(!fs.existsSync(reqDir));
  // 잘못된 행이 있으면 담당자를 확정하지 않고, harness/를 맡는 줄이 둘이면 첫 줄을 쓴다.
  fs.writeFileSync(projectsMd, table([['../x', '`harness/` 규칙 파일'], ['Bad-Name', '`harness/` 규칙 파일'], ['shop-app', '`D:\\www\\shop-app` 개발'],
    ['sample-platform', '`platform/`와 `harness/` 규칙 파일'], ['second-platform', '`harness/` 규칙 파일']]));
  assert.strictEqual(guides.platformProject(root), '');
  assert.strictEqual(guides.ask(root, { path: 'harness/pm.md', opinion: '규칙 변경 요청' }, NOW)[0], 400);
  fs.writeFileSync(projectsMd, table([['sample-platform', '`platform/`와 `harness/` 규칙 파일'], ['second-platform', '`harness/` 규칙 파일']]));
  assert.strictEqual(guides.platformProject(root), 'sample-platform');
  const [hc, ho] = guides.ask(root, { path: 'harness/pm.md', opinion: '규칙 변경 요청' }, NOW);
  assert.strictEqual(hc, 200, JSON.stringify(ho));
  assert.deepStrictEqual([ho.project, ho.role], ['sample-platform', '개발']);
  assert.ok(fs.existsSync(path.join(root, 'standards', 'sample-platform', 'requests', ho.id + '.md')));
  assert.ok(!fs.existsSync(reqDir));
  // 프로젝트가 ''이면 규칙 파일만 보인다. 형식이 틀린 이름은 그대로 400이다.
  const [ec, eo] = guides.list(root, '');
  assert.strictEqual(ec, 200);
  const emptyDocs = eo.roles.flatMap(r => r.docs.map(d => d.path));
  assert.ok(emptyDocs.length && emptyDocs.every(p => p.startsWith('harness/')), emptyDocs.join(','));
  assert.strictEqual(guides.list(root, 'Bad Name')[0], 400);
  assert.strictEqual(guides.ask(root, { path: 'harness/pm.md', opinion: ' ' }, NOW)[0], 400);
  assert.strictEqual(guides.ask(root, { path: 'ledger/fx.md', opinion: 'x' }, NOW)[0], 400);
  // 같은 폴더의 다른 파일을 가리키는 링크는 거절한다(링크를 만들 권한이 없으면 건너뛴다).
  try {
    fs.symlinkSync(path.join(root, 'standards', 'fx', 'design-log.md'), path.join(root, 'standards', 'fx', 'dev.md'));
    assert.strictEqual(guides.read(root, 'standards/fx/dev.md')[0], 400);
    assert.strictEqual(guides.save(root, { path: 'standards/fx/dev.md', text: 'x', baseMtimeMs: 0 }, NOW)[0], 400);
    console.log('링크 시험 통과');
  } catch (e) { if (e.code === 'EPERM') console.log('링크를 만들 권한이 없어 링크 시험을 건너뜀'); else throw e; }
  console.log('guides 시험 통과');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
