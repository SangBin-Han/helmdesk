// AP-56: tab-settings.js의 save()가 처음 열리는 탭의 빈 값('', 기본 탭)을 받고,
// 비어 있지 않은 값은 그대로 ID 규칙으로 검사하는지 시험한다. 실행: node platform/test/tab-settings.test.js
// 빈 임시 폴더를 데이터 폴더로 쓴다. 실제 settings/tabs.json은 건드리지 않는다.
'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
const tabs = require('../tab-settings');

const save=(root,body)=>tabs.save(root,{...body,baseRevision:tabs.load(root).revision,saveId:require('crypto').randomUUID()});
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap56-tabs-')));
const fresh = () => fs.mkdtempSync(path.join(tmp, 'root-'));

try {
  {
    const first=fresh(), second=fresh();
    const idA=crypto.randomUUID();
    const put=(dir,saveId,workTypes)=>tabs.save(dir,{baseRevision:tabs.load(dir).revision,saveId,workTypes})[0];
    assert.strictEqual(put(first,idA,['design']),200);
    assert.strictEqual(put(first,crypto.randomUUID(),['planning']),200);
    const latest=tabs.load(first), bytes=fs.readFileSync(tabs.file(first));
    assert.strictEqual(put(first,idA,['design']),409);
    assert.deepStrictEqual(fs.readFileSync(tabs.file(first)),bytes);
    assert.deepStrictEqual(tabs.load(first),latest);
    assert.deepStrictEqual(latest.workTypes,['planning']);
    assert.strictEqual(put(second,idA,['general']),200);
    assert.strictEqual(put(first,crypto.randomUUID(),['design']),200);
    assert(!Object.hasOwn(tabs.load(first),'previousSaveIds'));
    const corrupt={...JSON.parse(bytes),previousSaveIds:[latest.saveId]};
    fs.writeFileSync(tabs.file(first),JSON.stringify(corrupt));
    assert.strictEqual(tabs.load(first).revision,null);
    assert.strictEqual(tabs.save(first,{baseRevision:latest.revision,saveId:crypto.randomUUID()})[0],409);
    assert.strictEqual(fs.readFileSync(tabs.file(first),'utf8'),JSON.stringify(corrupt));
  }

  // 기본 탭(빈 값)으로 저장된다. 페이지가 보내는 모양 그대로다.
  let root = fresh();
  let [code, res] = save(root, { start: '', hidden: ['usage'], order: ['decisions', 'mine'] });
  assert.strictEqual(code, 200, `start '' 저장 실패: ${JSON.stringify(res)}`);
  assert.deepStrictEqual(res.tabs, {revision:tabs.load(root).revision,saveId:res.tabs.saveId, start: '', hidden: ['usage'], order: ['decisions', 'mine'], saved: true, workTypes: ["general"] });
  assert.strictEqual(JSON.parse(fs.readFileSync(tabs.file(root), 'utf8')).start, '');

  // start가 없어도 저장된다(기존 동작).
  assert.strictEqual(save(fresh(), { hidden: [] })[0], 200);
  assert.strictEqual(save(fresh(), { start: null })[0], 200);

  // 규칙에 맞는 값은 저장된다.
  root = fresh();
  [code, res] = save(root, { start: 'mine' });
  assert.strictEqual(code, 200);
  assert.strictEqual(res.tabs.start, 'mine');

  // 비어 있지 않은데 규칙에 맞지 않는 값은 400이고 파일을 쓰지 않는다.
  for (const bad of ['Mine', 'a1', 'a-b', ' ', 'a'.repeat(21), '../x', 0, 1, false, true, [], {}, ['mine']]) {
    root = fresh();
    const [c] = save(root, { start: bad });
    assert.strictEqual(c, 400, `start ${JSON.stringify(bad)}가 거부되지 않았다`);
    assert.ok(!fs.existsSync(tabs.file(root)), `start ${JSON.stringify(bad)}: 파일이 생겼다`);
  }

  // 숨긴 탭을 처음 탭으로 고르면 여전히 400이다. 빈 값과 숨긴 탭은 함께 저장된다.
  assert.strictEqual(save(fresh(), { start: 'usage', hidden: ['usage'] })[0], 400);
  assert.strictEqual(save(fresh(), { start: '', hidden: ['usage'] })[0], 200);

  root=fresh();
  const absent=tabs.load(root).revision;
  const first=save(root,{start:'mine'})[1].tabs;
  const second=save(root,{start:'mine'})[1].tabs;
  assert.notStrictEqual(first.revision,second.revision);
  assert.strictEqual(tabs.save(root,{start:'usage',baseRevision:absent,saveId:require('crypto').randomUUID()})[0],409);
  const read=fs.readFileSync;
  try {
    fs.readFileSync=(file,...args)=>{
      if(file===tabs.file(root)) throw Object.assign(Error(),{code:'EACCES'});
      return read(file,...args);
    };
    assert.strictEqual(tabs.load(root).revision,null);
    assert.strictEqual(tabs.save(root,{baseRevision:second.revision,saveId:require('crypto').randomUUID()})[0],409);
  } finally { fs.readFileSync=read; }
  assert.strictEqual(tabs.load(root).revision,second.revision);
  fs.writeFileSync(tabs.file(root),'{');
  assert.strictEqual(tabs.load(root).revision,null);
  assert.strictEqual(save(root,{start:'mine'})[0],400);
  assert.strictEqual(fs.readFileSync(tabs.file(root),'utf8'),'{');
  console.log('tab-settings.test.js: 통과');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
