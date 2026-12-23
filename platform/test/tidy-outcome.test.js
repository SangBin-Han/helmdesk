// AP-121 (D347): report.md에 병합 커밋이 있는데 summary.md가 pr_open으로 남은 작업을 tidy.js runs가 알리는지 시험한다.
// 실행: node --test platform/test/tidy-outcome.test.js
// 임시 폴더(AI_TEAM_ROOT)에서만 동작한다.
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TIDY = path.join(__dirname, '..', 'tidy.js');
const SUMMARY = '# X-1 제목\nOutcome: pr_open (https://github.com/me/repo/pull/42)\n## What was asked\n- #41의 뒤 작업\n';

// 이름: [summary.md, report.md, 알려야 하는 줄 번호(알리지 않으면 0)]
const CASES = {
  'OK-1': [SUMMARY, '# 보고\n\nPR #42를 `develop`에 병합 커밋 방식으로 병합했습니다. 이전 PR #41과 같은 방식입니다. 병합 커밋은 `1a2b3c4d`입니다.\n', 3],
  'OK-2': [SUMMARY, '## 병합\r\n\r\n- PR #42를 병합했다.\r\n- 병합 커밋: `0123456789abcdef0123456789abcdef01234567`\r\n', 4],
  'OK-3': [SUMMARY, '- PR #42를 merge commit으로 머지했다(5e6f7a8, 10:00).\n', 1],
  'OK-4': [SUMMARY, '- https://github.com/me/repo/pull/42 → `dev`, merge commit `2b3c4d5e`\n', 1],
  'OK-5': [SUMMARY, '- PR #42 병합(3c4d5e6). 다음 작업은 없다.\n', 1],
  'NO-1': [SUMMARY, '- PR #42를 열었다.\n- 브랜치: `x`(PR #41 병합 커밋 `4d5e6f7a`에서 시작)\n', 0], // 다른 PR의 병합 커밋
  'NO-2': [SUMMARY, '- PR #42: #41 병합 커밋 `4d5e6f7a`에서 시작\n', 0],
  'NO-3': [SUMMARY, '- PR #42를 병합하지 않았다. 병합 커밋에 `1.2.3` 태그를 단다. head `6f7a8b9c`\n', 0],
  'NO-4': [SUMMARY, '- PR #42를 열었다.\n\n## 기준\n\n- 병합 커밋 `4d5e6f7a`\n', 0], // 어느 PR인지 알 수 없다
  'NO-5': [SUMMARY.replace('pr_open', 'merged 1a2b3c4d'), 'PR #42 병합 커밋 `1a2b3c4d`\n', 0],
  'NO-6': [SUMMARY, null, 0],
  'NO-7': [null, 'PR #42 병합 커밋 `1a2b3c4d`\n', 0],
};

test('tidy.js runs: 병합했는데 Outcome이 pr_open인 작업만 알리고 파일과 종료 코드는 그대로 둔다', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-team-outcome-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [id, [summary, report]] of Object.entries(CASES)) {
    fs.mkdirSync(path.join(root, 'runs', id), { recursive: true });
    if (summary !== null) fs.writeFileSync(path.join(root, 'runs', id, 'summary.md'), summary);
    if (report !== null) fs.writeFileSync(path.join(root, 'runs', id, 'report.md'), report);
  }
  const r = spawnSync(process.execPath, [TIDY, 'runs', '--apply'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, AI_TEAM_ROOT: root } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const want = Object.entries(CASES).filter(([, c]) => c[2]).map(([id, c]) => `${id}:${c[2]}`).sort();
  const got = [...r.stdout.matchAll(/^ {2}(\S+): report\.md (\d+)번째 줄에 병합 커밋/gm)].map(m => `${m[1]}:${m[2]}`).sort();
  assert.deepStrictEqual(got, want, r.stdout);
  assert.match(r.stdout, /\[runs: 정식 문서가 아닌 파일이 폴더 바로 아래에 있는 작업 \(옮기지 않음\)\] 0건/);
  for (const [id, [summary, report]] of Object.entries(CASES)) {
    if (summary !== null) assert.strictEqual(fs.readFileSync(path.join(root, 'runs', id, 'summary.md'), 'utf8'), summary);
    if (report !== null) assert.strictEqual(fs.readFileSync(path.join(root, 'runs', id, 'report.md'), 'utf8'), report);
  }
});
