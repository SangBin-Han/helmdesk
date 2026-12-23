'use strict';
// AP-116: 시험이 쓰는 원자적 파일 교체(임시 파일에 쓰고 이름 바꾸기).
// Windows는 다른 프로세스가 열어 둔 파일 위로 이름을 바꾸면 EPERM을 낸다. 시험이 띄운 서버가
// 같은 파일을 readFileSync로 읽는 순간에 겹치면 이 오류가 난다. 읽기는 곧 끝나므로 짧게 기다렸다가 다시 시도한다.
const fs = require('node:fs');
const path = require('node:path');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DELAYS = [5, 10, 20, 40, 80, 100, 100, 100, 100, 100, 100, 100, 100];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from, to, { rename = fs.renameSync, sleep = sleepSync, delays = DELAYS } = {}) {
  for (let i = 0; ; i++) {
    try { return rename(from, to); } catch (e) {
      if (!RETRY_CODES.has(e && e.code) || i >= delays.length) throw e;
      sleep(delays[i]);
    }
  }
}

function replaceFileSync(file, data, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', data);
  renameWithRetry(file + '.tmp', file, options);
}

module.exports = { replaceFileSync, renameWithRetry, RETRY_CODES, DELAYS };
