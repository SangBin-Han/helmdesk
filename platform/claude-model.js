'use strict';
// Claude Code 세션이 지금 쓰는 모델 ID를 읽는다 (AP-74).
// ~/.claude/sessions/<pid>.json의 sessionId와 cwd로 대화 기록(~/.claude/projects/<cwd 이름>/<sessionId>.jsonl)을 찾고,
// 파일 끝부분에서 메인 대화(사이드체인이 아닌) 응답의 마지막 "model" 값만 꺼낸다. 대화 내용은 돌려주지 않는다.
// 읽지 못하거나 형식이 다르면 null이다. 페이지는 그때 모델 이름만 보인다.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MODEL_ID_RE = /^claude-[a-z]{2,12}-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?$/; // 허용하는 모델 ID 형식. <synthetic> 같은 값은 버린다.
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TAIL_BYTES = [64 * 1024, 512 * 1024]; // 끝에서 먼저 64KiB, 없으면 512KiB까지 읽는다. 큰 기록 전체를 읽지 않기 위해서다.
const MAX_CACHE = 200; // pid 캐시 상한

// 대화 기록 한 덩어리에서 메인 대화의 마지막 모델 ID. 첫 줄은 잘렸을 수 있으므로 버린다.
function lastModel(text, cut) {
  const lines = text.split('\n');
  if (cut) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"model"') || !line.includes('"assistant"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.type !== 'assistant' || row.isSidechain === true) continue;
    const id = row.message && row.message.model;
    if (typeof id === 'string' && MODEL_ID_RE.test(id)) return id;
  }
  return null;
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { text: buf.toString('utf8'), cut: len < size, whole: len === size };
  } finally { fs.closeSync(fd); }
}

function transcriptPath(home, pid) {
  if (!/^\d{1,9}$/.test(String(pid))) return null;
  const info = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), 'utf8'));
  if (!info || !UUID_RE.test(String(info.sessionId)) || typeof info.cwd !== 'string' || !info.cwd) return null;
  const dir = path.join(home, '.claude', 'projects', info.cwd.replace(/[^A-Za-z0-9]/g, '-'));
  return path.join(dir, `${info.sessionId}.jsonl`);
}

function createModelReader(home = os.homedir()) {
  const cache = new Map(); // pid → { file, mtimeMs, size, model }
  return function modelOf(pid) {
    try {
      const file = transcriptPath(home, pid);
      if (!file) return null;
      const st = fs.statSync(file);
      const hit = cache.get(pid);
      if (hit && hit.file === file && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.model;
      let model = null;
      for (const bytes of TAIL_BYTES) {
        const tail = readTail(file, bytes);
        model = lastModel(tail.text, tail.cut);
        if (model || tail.whole) break;
      }
      if (cache.size >= MAX_CACHE) cache.clear();
      cache.set(pid, { file, mtimeMs: st.mtimeMs, size: st.size, model });
      return model;
    } catch { return null; }
  };
}

module.exports = { createModelReader, lastModel, MODEL_ID_RE };
