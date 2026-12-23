'use strict';
// 결정 번호 정하기 (AP-43, D169에서 new-decision.js의 번호 계산을 꺼냈다). 개발 기준 3절 2번: 결정 번호는 이 함수로만 정한다.
// dirs의 모든 폴더(decisions/, decisions/archive/, 동기화 때는 공유 사본의 같은 두 폴더)를 보고 가장 큰 번호 + 1부터 시도한다.
// 'wx'는 파일이 이미 있으면 실패하므로, 두 세션이 동시에 실행해도 같은 번호를 쓰지 못한다. 보관된 번호와 다른 폴더에 있는 번호도 다시 쓰지 않는다.
const fs = require('fs');
const path = require('path');

const listIds = d => { try { return fs.readdirSync(d); } catch { return []; } };
const ID_FILE = /^D(\d{3,})\.md$/;

// writeDir에 make(id)의 글로 새 결정 파일을 만들고 { id, file }을 반환한다. 빈 번호를 찾지 못하면 null.
function createDecision(writeDir, dirs, make) {
  const all = [...new Set([writeDir, ...dirs])];
  let n = Math.max(0, ...all.flatMap(listIds).map(f => (f.match(ID_FILE) || [])[1]).filter(Boolean).map(Number)) + 1;
  for (let tries = 0; tries < 50; tries++, n++) {
    const id = `D${String(n).padStart(3, '0')}`;
    if (all.some(d => fs.existsSync(path.join(d, `${id}.md`)))) continue;
    const file = path.join(writeDir, `${id}.md`);
    try { fs.writeFileSync(file, make(id), { encoding: 'utf8', flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    return { id, file };
  }
  return null;
}

module.exports = { createDecision };
