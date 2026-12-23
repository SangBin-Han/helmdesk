// AP-42, D168: setup-settings.js의 값 검사가 integrations.save()와 같은 값을 받고 같은 값을 거부하는지 시험한다.
// 두 곳이 규칙을 따로 갖고 있어, 한쪽만 바뀌면 이 시험이 실패한다. 실행: node platform/test/setup-settings.test.js
// 빈 임시 폴더를 데이터 폴더(AI_TEAM_ROOT)로 쓴다. 미리 보기만 실행하므로 setup-settings.js는 파일을 쓰지 않는다.
'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
const { spawnSync } = require('child_process');
const integrations = require('../integrations');

const SCRIPT = path.join(__dirname, '..', 'setup-settings.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap42-setup-'));
const preview = (kind, value) => {
  const r = spawnSync(process.execPath, [SCRIPT, `--${kind}`, value], { env: { ...process.env, AI_TEAM_ROOT: tmp }, encoding: 'utf8', timeout: 15000 });
  return r.status === 0;
};
const saved = (kind, value) => {
  const root = fs.mkdtempSync(path.join(tmp, 'save-'));
  return integrations.save(root, { [kind]: value })[0] === 200;
};

try {
  // 모든 종류에 대해 레지스트리의 모든 값, none, 레지스트리에 없는 값을 넣어 본다. 다른 종류의 값도 여기에 들어간다.
  const values = [...integrations.CONNECTORS.map(c => c.id), 'none', 'gitlab', 'GitHub', 'outlook', 'x'];
  let n = 0;
  for (const k of integrations.KINDS) {
    for (const v of values) {
      const a = preview(k.id, v), b = saved(k.id, v);
      assert.strictEqual(a, b, `--${k.id} ${v}: setup-settings.js ${a ? '받음' : '거부'}, save() ${b ? '받음' : '거부'}`);
      n++;
    }
  }
  // 예로 든 값의 기대 결과도 확인한다(두 곳이 함께 틀리는 경우를 잡는다).
  assert.strictEqual(preview('code', 'github'), true, '--code github');
  assert.strictEqual(preview('code', 'none'), true, '--code none');
  assert.strictEqual(preview('code', 'gitlab'), false, '--code gitlab');
  assert.strictEqual(preview('code', 'gmail'), false, '--code gmail(메일 값)');
  // 미리 보기는 파일을 만들지 않는다.
  assert.strictEqual(fs.existsSync(integrations.file(tmp)), false, '미리 보기가 파일을 만듦');
  console.log(`ok: ${n}개 조합에서 setup-settings.js와 save()의 결과가 같습니다.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
