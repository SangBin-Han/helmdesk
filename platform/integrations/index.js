'use strict';
// 연동 레지스트리 (AP-37, D159). 연동 종류, 종류별 연결 파일, 기능마다 필요한 연동 종류를 이 한 곳에 적는다.
// 서버와 collect.js는 이 파일로만 연동 설정을 읽는다. 페이지는 서버가 보낸 view() 값만 쓴다.
// 설정: <ROOT>/settings/integrations.json. 사람마다 다른 값이라 git과 배포 zip에 넣지 않는다(.gitignore, release.js DATA).
//   { "code": "github"|"none", "mail": "gmail"|"none", "chat": "slack"|"none", "docs": "notion"|"none",
//     "inbox": { "slack": true, "gmail": true, "notion": true, "alerts": true }, "savedAt": "<ISO>" }
// 새 연동: 이 폴더에 연결 파일(id, kind, name, inbox)을 더하고 CONNECTORS에 넣는다. 기능은 연결 파일이 needs의 함수나 표시를 가질 때만 켜진다.
//   연결 파일에 없는 기능은 꺼진 채로 남고 서버가 예외 없이 건너뛴다. 남은 한계(AP-37 report.md):
//   - 장부의 PR 주소 해석(server.js prLabel, ledgerPrIndex, deployView)은 github.com 주소만 읽는다.
//   - 인박스 출처를 새로 더하면 collect.js의 SOURCES, index.html의 SRC_META·RELINK_HELP, harness/collector.md도 고친다.
const fs = require('fs');
const path = require('path');

const CONNECTORS = [require('./github'), require('./gmail'), require('./slack'), require('./notion')];
// planned: 화면에 "지원 예정"으로만 보이고 고를 수 없다.
const KINDS = [
  { id: 'code', name: '코드 저장소', planned: ['GitLab', 'SVN'] },
  { id: 'mail', name: '메일', planned: ['Outlook'] },
  { id: 'chat', name: '메신저', planned: ['Teams'] },
  { id: 'docs', name: '문서', planned: ['Confluence'] },
];
// 기능 → 필요한 연동 종류와, 고른 연결 파일이 가져야 하는 것(needs). 종류가 "없음"이거나 연결 파일에 needs가 없으면 끈다.
// 화면은 prTab만 읽는다(PR 화면 전체가 PR 탭과 메인 PR 줄에 있다). 나머지는 서버 작업을 끄는 값이다.
const FEATURES = {
  prTab: { kind: 'code', needs: [], name: 'PR 탭, 메인 PR 줄, 머리말 처리 필요 PR 숫자' },
  prWatch: { kind: 'code', needs: ['prState'], name: '장부 PR 상태 조회와 PR 종료 알림' },
  myPrs: { kind: 'code', needs: ['myOpenPrs'], name: '내가 만든 열린 PR' },
  deploy: { kind: 'code', needs: ['deployCheck'], name: '배포 확인' },
  prRequest: { kind: 'code', needs: [], name: 'PR 요청 버튼과 PR 요청·팀 리뷰 생략 알림' },
};
// 인박스 출처 순서. collect.js와 collector.md가 이 순서로 읽는다.
const SOURCE_ORDER = ['slack', 'gmail', 'notion', 'alerts'];

const file = root => path.join(root, 'settings', 'integrations.json');
const byId = id => CONNECTORS.find(c => c.id === id) || null;
const cache = new Map(); // root → { mtime, cfg }

function defaults() {
  const cfg = { inbox: {}, saved: false };
  for (const k of KINDS) cfg[k.id] = (CONNECTORS.find(c => c.kind === k.id) || { id: 'none' }).id;
  for (const s of SOURCE_ORDER) cfg.inbox[s] = true;
  return cfg;
}
// 파일이 없거나 깨졌으면 모두 켜짐(지금까지의 동작). saved는 파일을 읽었는지다.
function load(root) {
  let mtime = 0;
  try { mtime = fs.statSync(file(root)).mtimeMs; } catch { cache.delete(root); return defaults(); }
  const c = cache.get(root);
  if (c && c.mtime === mtime) return c.cfg;
  const cfg = defaults();
  try {
    const raw = JSON.parse(fs.readFileSync(file(root), 'utf8'));
    for (const k of KINDS) {
      const v = raw[k.id];
      if (v === 'none' || (byId(v) && byId(v).kind === k.id)) cfg[k.id] = v;
    }
    for (const s of SOURCE_ORDER) if (raw.inbox && raw.inbox[s] === false) cfg.inbox[s] = false;
    cfg.saved = true;
  } catch { /* 깨진 파일은 기본값으로 본다. 저장하면 다시 써진다. */ }
  cache.set(root, { mtime, cfg });
  return cfg;
}
// 종류에 고른 연결. "없음"이면 null.
function connector(root, kind) { const v = load(root)[kind]; return v === 'none' ? null : byId(v); }
function on(root, feature) {
  const f = FEATURES[feature];
  if (!f) return true;
  const c = connector(root, f.kind);
  return !!c && f.needs.every(n => !!c[n]);
}
// 출처 상태: none(연동 없음, 화면에 안 보임), off(사용자가 끔), on.
function source(root, id) {
  const cfg = load(root);
  const c = CONNECTORS.find(x => x.inbox.some(s => s.id === id) && cfg[x.kind] === x.id);
  if (!c) return 'none';
  return cfg.inbox[id] === false ? 'off' : 'on';
}
const sourcesOn = root => SOURCE_ORDER.filter(id => source(root, id) === 'on');
// 새 사본: 설정 파일이 없고 장부도 projects.md의 프로젝트 줄도 없다. 설정 파일이 없어도 프로젝트가 있으면(이미 쓰던 PC) 처음 실행이 아니다.
function firstRun(root) {
  if (load(root).saved) return false;
  try { if (fs.readdirSync(path.join(root, 'ledger')).some(n => n.endsWith('.md'))) return false; } catch { /* 장부 폴더가 없다. */ }
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'projects.md'), 'utf8'); } catch { return true; }
  return !text.split(/\r?\n/).some(l => /^\|\s*[a-z0-9][a-z0-9-]{0,40}\s*\|/.test(l));
}

function view(root) {
  const cfg = load(root);
  const features = {};
  for (const id of Object.keys(FEATURES)) features[id] = on(root, id);
  const sources = {};
  for (const id of SOURCE_ORDER) sources[id] = source(root, id);
  return {
    saved: cfg.saved, firstRun: firstRun(root), features, sources,
    kinds: KINDS.map(k => ({
      id: k.id, name: k.name, value: cfg[k.id], planned: k.planned,
      options: CONNECTORS.filter(c => c.kind === k.id).map(c => ({ id: c.id, name: c.name, inbox: c.inbox.map(s => ({ ...s, on: cfg.inbox[s.id] !== false })) })),
      features: Object.values(FEATURES).filter(f => f.kind === k.id).map(f => f.name),
    })),
  };
}

// 페이지의 저장. 레지스트리에 있는 값만 받는다. [상태 코드, 응답]을 반환한다.
function save(root, body) {
  if (!body || typeof body !== 'object') return [400, { error: '설정 형식이 틀립니다.' }];
  const cur = load(root);
  const out = {};
  for (const k of KINDS) {
    const v = body[k.id] === undefined ? cur[k.id] : body[k.id];
    if (v !== 'none' && !(byId(v) && byId(v).kind === k.id)) return [400, { error: `${k.name} 값이 틀립니다.` }];
    out[k.id] = v;
  }
  out.inbox = {};
  for (const s of SOURCE_ORDER) {
    const v = body.inbox && body.inbox[s] !== undefined ? body.inbox[s] : cur.inbox[s];
    if (typeof v !== 'boolean') return [400, { error: `인박스 출처 ${s} 값이 틀립니다.` }];
    out.inbox[s] = v;
  }
  out.savedAt = new Date().toISOString();
  const f = file(root), tmp = `${f}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
  fs.renameSync(tmp, f);
  cache.delete(root);
  return [200, { ok: true, integrations: view(root) }];
}

module.exports = { CONNECTORS, KINDS, FEATURES, SOURCE_ORDER, load, connector, on, source, sourcesOn, firstRun, view, save, file };
