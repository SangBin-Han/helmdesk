'use strict';
// 동기화 판정과 합치기 (AP-43, D169). 파일을 읽거나 쓰지 않는 순수 함수만 둔다. 시험: platform/test/sync-merge.test.js
// 3-way: 기준본(B, 이 기기가 마지막으로 동기화한 때), 이 기기(L), 공유 사본(R, 다른 기기).
// - 파일 판정(decide): 한쪽만 바뀐 파일은 그쪽을 쓰고, 양쪽이 바뀌면 합치기로 넘긴다. 말없이 지우지 않는다(plan.md 4절).
// - 항목 합치기(merge3): 장부는 "## <id> <제목>" 묶음, projects.md는 프로젝트 줄이 항목이다. 서로 다른 항목만 바뀌었으면 자동으로 합친다.
//   같은 항목이 양쪽에서 바뀌었으면 이 기기 것을 남기고 충돌 목록에 넣는다(사용자가 고른다).
// - jsonl: 줄을 더하기만 한다. 이 기기 파일에 없는 줄만 반환한다(쓰기는 서버가 한다, 개발 기준 3절 4번).
// - projects.md의 기기별 칸(PM 터미널, PM 상태)과 오케스트레이터 터미널 줄은 공유 사본에 올릴 때 비우고, 받을 때 이 기기 값을 둔다.
const { splitLedger } = require('./tidy');

// 파일 판정. b, l, r: 각 쪽 내용의 해시(없으면 undefined).
// 반환: same | gone(양쪽 다 없음) | push | pull | del-local | del-store | keep-local(지움 대 고침: 이 기기 것을 남김)
//       | keep-store(지움 대 고침: 공유 사본 것을 남김) | both(양쪽이 다르게 바뀜, 합치기)
function decide(b, l, r) {
  if (l === r) return l === undefined ? 'gone' : 'same';
  if (b === undefined) { if (l === undefined) return 'pull'; if (r === undefined) return 'push'; return 'both'; }
  if (l === b) return r === undefined ? 'del-local' : 'pull';
  if (r === b) return l === undefined ? 'del-store' : 'push';
  if (l === undefined) return 'keep-store';
  if (r === undefined) return 'keep-local';
  return 'both';
}

const eolOf = t => (t.includes('\r\n') ? '\r\n' : '\n');

// 장부를 항목 목록으로: [{key:'head', text}, {key:'<id>', text}, ...]
function ledgerItems(text) {
  const { head, blocks, eol } = splitLedger(text);
  const items = [{ key: '#head', text: head.join(eol) }];
  const seen = new Map();
  for (const b of blocks) {
    // 같은 id가 두 번 있으면 두 번째부터 #2, #3을 붙여 따로 다룬다.
    const n = (seen.get(b.id) || 0) + 1; seen.set(b.id, n);
    items.push({ key: n === 1 ? b.id : `${b.id}#${n}`, text: b.lines.join(eol) });
  }
  return { items, eol };
}

// projects.md 표 줄: | 프로젝트 | 장부 | 다루는 범위 | PM 터미널 | PM 상태 | 팀장 |
const DEVICE_CELLS = [3, 4]; // PM 터미널, PM 상태 (0부터 센 칸 번호). 칸 순서는 바꾸지 않는다(개발 기준 3절 5번).
const DEVICE_BLANK = ['없음', '종료'];
const ORCH_RE = /^오케스트레이터 터미널:/;
function rowCells(line) {
  if (!/^\|.*\|\s*$/.test(line)) return null;
  const cells = line.trim().slice(1, -1).split('|').map(c => c.trim());
  if (cells.length < 5 || cells[0] === '프로젝트' || /^:?-{3,}:?$/.test(cells[0])) return null;
  return cells;
}
const rowLine = cells => `| ${cells.join(' | ')} |`;

// 공유 사본에 올릴 projects.md: 기기별 칸과 오케스트레이터 터미널 줄을 비운다.
function stripDevice(text) {
  const eol = eolOf(text);
  return text.split(/\r?\n/).map(line => {
    if (ORCH_RE.test(line)) return '오케스트레이터 터미널: 없음';
    const c = rowCells(line);
    if (!c) return line;
    DEVICE_CELLS.forEach((i, k) => { if (i < c.length) c[i] = DEVICE_BLANK[k]; });
    return rowLine(c);
  }).join(eol);
}
// 받은 projects.md에 이 기기의 기기별 값을 다시 넣는다. mine에 없는 프로젝트 줄은 비운 값 그대로 둔다.
function restoreDevice(text, mine) {
  const eol = eolOf(mine || text);
  const mineRows = new Map(); let orch = null;
  for (const line of String(mine || '').split(/\r?\n/)) {
    if (ORCH_RE.test(line)) orch = line;
    const c = rowCells(line); if (c) mineRows.set(c[0], c);
  }
  return text.split(/\r?\n/).map(line => {
    if (ORCH_RE.test(line)) return orch || line;
    const c = rowCells(line);
    if (!c) return line;
    const m = mineRows.get(c[0]);
    if (m) DEVICE_CELLS.forEach(i => { if (i < c.length && i < m.length) c[i] = m[i]; });
    return rowLine(c);
  }).join(eol);
}
// projects.md를 항목 목록으로: 첫 프로젝트 줄 앞(#head), 프로젝트 줄마다 하나, 마지막 프로젝트 줄 뒤(#tail).
function projectItems(text) {
  const eol = eolOf(text);
  const lines = text.split(/\r?\n/);
  const idx = lines.map((l, i) => (rowCells(l) ? i : -1)).filter(i => i >= 0);
  if (!idx.length) return { items: [{ key: '#head', text }], eol };
  const items = [{ key: '#head', text: lines.slice(0, idx[0]).join(eol) }];
  for (const i of idx) items.push({ key: `row:${rowCells(lines[i])[0]}`, text: lines[i] });
  // 표 줄 사이의 다른 줄은 바로 앞 프로젝트 줄에 붙인다.
  for (let k = 0; k < idx.length - 1; k++) {
    const gap = lines.slice(idx[k] + 1, idx[k + 1]);
    if (gap.length) items[k + 1].text += eol + gap.join(eol);
  }
  items.push({ key: '#tail', text: lines.slice(idx[idx.length - 1] + 1).join(eol) });
  return { items, eol };
}

// 항목 단위 3-way 합치기. 각 인자는 항목 목록(없는 파일이면 null).
// 반환: { items, conflicts: [{key, base, mine, other}] }. 충돌 항목은 이 기기 것을 남긴다(이 기기에서 지웠으면 다른 기기 것을 남긴다).
function merge3(B, L, R) {
  const map = list => new Map((list || []).map(x => [x.key, x.text]));
  const b = map(B), l = map(L), r = map(R);
  // 순서: 이 기기 순서를 따르고, 다른 기기에만 있는 항목은 다른 기기에서 그 앞에 있던 항목 뒤에 넣는다.
  const order = (L || []).map(x => x.key);
  let prev = null;
  for (const x of R || []) {
    if (!l.has(x.key) && !order.includes(x.key)) {
      const at = prev === null ? (order[0] === '#head' ? 1 : 0) : order.indexOf(prev) + 1;
      order.splice(at, 0, x.key);
    }
    prev = x.key;
  }
  for (const k of b.keys()) if (!order.includes(k) && (l.has(k) || r.has(k))) order.push(k);
  const items = [], conflicts = [];
  for (const k of order) {
    const bv = b.get(k), lv = l.get(k), rv = r.get(k);
    const d = decide(bv, lv, rv);
    let out;
    if (d === 'same' || d === 'push' || d === 'del-store') out = lv;
    else if (d === 'pull' || d === 'del-local') out = rv;
    else if (d === 'gone') out = undefined;
    else if (d === 'keep-store') { out = rv; conflicts.push({ key: k, base: bv, mine: lv, other: rv }); }
    else if (d === 'keep-local') { out = lv; conflicts.push({ key: k, base: bv, mine: lv, other: rv }); }
    else { out = lv; conflicts.push({ key: k, base: bv, mine: lv, other: rv }); }
    if (out !== undefined) items.push({ key: k, text: out });
  }
  return { items, conflicts };
}
const joinItems = (items, eol) => items.map(x => x.text).join(eol);

// 파일 종류별 합치기. 반환: { text, conflicts } 또는 null(항목으로 나눌 수 없는 파일: 파일 전체를 사용자가 고른다).
// 장부 항목 key는 작업 id다. 같은 id의 두 항목이 다르면 충돌이다(작업 id가 양쪽에 다른 제목으로 생긴 경우 포함).
function mergeText(rel, base, mine, other) {
  let kind = null;
  if (/^ledger\/[^/]+\.md$/.test(rel) || /^ledger\/archive\/[^/]+\.md$/.test(rel)) kind = ledgerItems;
  else if (rel === 'projects.md') kind = projectItems;
  if (!kind) return null;
  const L = kind(mine), R = kind(other), B = base === undefined ? null : kind(base);
  const { items, conflicts } = merge3(B && B.items, L.items, R.items);
  return { text: joinItems(items, L.eol), conflicts };
}

// 합친 결과에서 한 항목만 바꾼다(사용자가 고른 것). value가 undefined면 그 항목을 지운다.
function replaceItem(rel, text, key, value) {
  const kind = rel === 'projects.md' ? projectItems : ledgerItems;
  const { items, eol } = kind(text);
  const i = items.findIndex(x => x.key === key);
  if (i < 0) { if (value !== undefined) items.push({ key, text: value }); }
  else if (value === undefined) items.splice(i, 1);
  else items[i].text = value;
  return joinItems(items, eol);
}

// jsonl: other에만 있는 줄(순서 유지, 같은 줄은 하나).
function jsonlMissing(mine, other) {
  const have = new Set(String(mine || '').split(/\r?\n/).filter(Boolean));
  const out = [];
  for (const line of String(other || '').split(/\r?\n/)) if (line && !have.has(line)) { have.add(line); out.push(line); }
  return out;
}

// 결정 번호가 겹친 다른 기기 결정을 새 번호로 바꾼 글.
function renumberDecision(text, oldId, newId) {
  const eol = eolOf(text);
  let out = text.replace(/^id:\s*\S+/m, `id: ${newId}`);
  const note = `- ${oldId}에서 번호가 바뀜(기기 동기화, AP-43). 이 결정을 가리키는 장부·runs 글은 ${oldId}로 적혀 있을 수 있다.`;
  if (/^## 배경\s*$/m.test(out)) out = out.replace(/^## 배경\s*$/m, m => `${m}${eol}${note}`);
  else out += `${eol}${note}${eol}`;
  return out;
}

// 줄 단위 차이(페이지 표시용). 결과: [{t:' '|'-'|'+', s}] — '-'는 a에만, '+'는 b에만 있는 줄. 큰 파일은 앞뒤 같은 줄을 잘라 비교한다.
function lineDiff(a, b) {
  const A = String(a || '').split(/\r?\n/), Bv = String(b || '').split(/\r?\n/);
  let s = 0; while (s < A.length && s < Bv.length && A[s] === Bv[s]) s++;
  let e = 0; while (e < A.length - s && e < Bv.length - s && A[A.length - 1 - e] === Bv[Bv.length - 1 - e]) e++;
  const a2 = A.slice(s, A.length - e), b2 = Bv.slice(s, Bv.length - e);
  const out = A.slice(Math.max(0, s - 3), s).map(x => ({ t: ' ', s: x }));
  if (a2.length * b2.length > 4e6) { // 너무 크면 통째로 빼고 더한다.
    a2.forEach(x => out.push({ t: '-', s: x })); b2.forEach(x => out.push({ t: '+', s: x }));
  } else {
    const m = a2.length, n = b2.length, dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) dp[i][j] = a2[i] === b2[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && a2[i] === b2[j]) { out.push({ t: ' ', s: a2[i] }); i++; j++; }
      else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) out.push({ t: '-', s: a2[i++] });
      else out.push({ t: '+', s: b2[j++] });
    }
  }
  A.slice(A.length - e, Math.min(A.length, A.length - e + 3)).forEach(x => out.push({ t: ' ', s: x }));
  return out;
}

module.exports = { decide, ledgerItems, projectItems, merge3, mergeText, replaceItem, stripDevice, restoreDevice, jsonlMissing, renumberDecision, lineDiff, DEVICE_CELLS };
