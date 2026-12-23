'use strict';
// AP-116: 시험용 파일 교체가 Windows의 일시적 EPERM/EBUSY를 다시 시도해 넘기는지 확인한다.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { replaceFileSync, renameWithRetry, DELAYS } = require('./helpers/replace-file');

const fail = code => Object.assign(Error(code), { code });

test('retries EPERM and EBUSY with growing waits, then renames', () => {
  const waits = [], codes = ['EPERM', 'EBUSY', 'EACCES'];
  let calls = 0;
  renameWithRetry('a', 'b', { sleep: ms => waits.push(ms), rename: () => { if (calls < codes.length) throw fail(codes[calls++]); calls++; } });
  assert.equal(calls, 4);
  assert.deepEqual(waits, DELAYS.slice(0, 3));
});

test('does not retry other errors', () => {
  let calls = 0;
  assert.throws(() => renameWithRetry('a', 'b', { sleep: () => assert.fail('no wait'), rename: () => { calls++; throw fail('ENOENT'); } }), { code: 'ENOENT' });
  assert.equal(calls, 1);
});

test('gives up after the last wait and throws the last error', () => {
  let calls = 0;
  assert.throws(() => renameWithRetry('a', 'b', { delays: [1, 2], sleep: () => {}, rename: () => { calls++; throw fail('EPERM'); } }), { code: 'EPERM' });
  assert.equal(calls, 3);
});

test('replaces a file that another process keeps reading', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap116-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, 'sub', 'fixture.json');
  replaceFileSync(file, '{}');
  const reader = spawn(process.execPath, ['-e',
    'const fs=require("fs");const f=process.argv[1];const end=Date.now()+3000;process.stdout.write("go");' +
    'while(Date.now()<end){try{fs.readFileSync(f)}catch{}}', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => reader.stdout.once('data', resolve));
  const end = Date.now() + 1500;
  let n = 0;
  while (Date.now() < end) replaceFileSync(file, JSON.stringify({ n: ++n }));
  await new Promise(resolve => reader.on('exit', resolve));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n });
  assert.equal(fs.existsSync(file + '.tmp'), false);
});
