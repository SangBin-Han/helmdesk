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
const { createHash, randomUUID } = require('crypto');
const tabs = require('../tab-settings');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function stamp(f, dir=false) {
  const s = fs.lstatSync(f, {bigint:true, throwIfNoEntry:false});
  if (!s) return null;
  if (dir ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n) throw Error('unsafe settings');
  return [s.dev,s.ino,s.ctimeNs,s.size].join('/');
}
const valid = (kind,id) => id === 'none' || byId(id)?.kind === kind;
function stored(root, display=false) {
  const f = file(root);
  if (fs.realpathSync(root) !== root) throw Error('unsafe root');
  const id = stamp(path.dirname(f),true) && stamp(f);
  if (!id) return display ? {} : {raw:{}, revision:digest([root,null]), saved:false};
  const text = new TextDecoder('utf8',{fatal:true}).decode(fs.readFileSync(f));
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || stamp(f)!==id) throw Error('invalid settings');
  // A bad code value must not restore disabled mail, chat, document or inbox sources.
  if (display) {
    const clean = {inbox:{}};
    for (const {id} of KINDS) if (id!=='code' && valid(id,raw[id])) clean[id]=raw[id];
    for (const id of SOURCE_ORDER) if (raw.inbox?.[id]===false) clean.inbox[id]=false;
    return clean;
  }
  if (Object.keys(raw).some(k => ![...KINDS.map(k=>k.id),'inbox','savedAt'].includes(k)) ||
      KINDS.some(k=>Object.hasOwn(raw,k.id) && !valid(k.id,raw[k.id])) ||
      ('savedAt' in raw && typeof raw.savedAt !== 'string') ||
      ('inbox' in raw && (!raw.inbox || typeof raw.inbox !== 'object' || Array.isArray(raw.inbox) ||
        Object.entries(raw.inbox).some(([k,v])=>!SOURCE_ORDER.includes(k)||typeof v!=='boolean'))))
    throw Error('invalid settings');
  // Count encoded keys too, including escaped duplicates.
  const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/g) || [];
  if (keys.length !== Object.keys(raw).length + Object.keys(raw.inbox || {}).length) throw Error('duplicate key');
  return {raw, revision:digest([root,id,text]), saved:true};
}

function defaults() {
  const cfg = { inbox: {}, saved: false };
  for (const k of KINDS) cfg[k.id] = (CONNECTORS.find(c => c.kind === k.id) || { id: 'none' }).id;
  for (const s of SOURCE_ORDER) cfg.inbox[s] = true;
  return cfg;
}
function load(root) {
  const cfg = defaults();
  cfg.code = 'none';
  try {
    const {raw,saved,revision} = stored(root);
    return {...cfg,...raw,saved,revision,inbox:{...cfg.inbox,...raw.inbox}};
  } catch {
    try {
      const safe = stored(root,true);
      return {...cfg,...safe,code:'none',inbox:{...cfg.inbox,...safe.inbox},revision:null};
    } catch { return {...cfg,revision:null}; }
  }
}
function connector(root, kind) { return byId(load(root)[kind]); }
function capabilities(root, local=false) {
  const features = Object.fromEntries(Object.keys(FEATURES).map(k=>[k,false]));
  const off = {features,host:null,version:null};
  if (local) return off;
  try {
    const cfg = stored(root);
    const host = byId(cfg.raw.code);
    if (!Object.hasOwn(cfg.raw,'code') || host?.kind !== 'code') return off;
    const f = path.join(root,'settings','tabs.json');
    const id = stamp(f);
    if (!id) return off;
    const t = tabs.load(root);
    if (!t.saved || !t.revision || stamp(f)!==id) return off;
    // An older reader that drops an explicit selection cannot identify a legacy user.
    const text = fs.readFileSync(f,'utf8');
    const raw = JSON.parse(text);
    if (!tabs.uniqueKeys?.(text,raw)) return off;
    if (stamp(f)!==id || Object.hasOwn(raw,'workTypes') !== Object.hasOwn(t,'workTypes')) return off;
    if (Object.hasOwn(t,'workTypes')) {
      const w = t.workTypes;
      if (!Array.isArray(w) || !w.includes('development') || new Set(w).size!==w.length ||
          !w.every(k=>['general','development','design','planning'].includes(k)) ||
          JSON.stringify(w)!==JSON.stringify(raw.workTypes)) return off;
    }
    for (const [key,feature] of Object.entries(FEATURES))
      features[key] = feature.kind===host.kind && feature.needs.every(n=>n==='deployCheck' ? host[n]===true : typeof host[n]==='function');
    return {features,host,version:digest([root,id,t.revision,cfg.revision,features])};
  } catch { return off; }
}
function on(root, feature) { return capabilities(root).features[feature] === true; }
// 출처 상태: none(연동 없음, 화면에 안 보임), off(사용자가 끔), on.
function source(root, id, cfg=load(root)) {
  const c = CONNECTORS.find(x => x.inbox.some(s => s.id === id) && cfg[x.kind] === x.id);
  if (!c) return 'none';
  return cfg.inbox[id] === false ? 'off' : 'on';
}
const sourcesOn = root => SOURCE_ORDER.filter(id => source(root, id) === 'on');
// 새 사본: 설정 파일이 없고 장부도 projects.md의 프로젝트 줄도 없다. 설정 파일이 없어도 프로젝트가 있으면(이미 쓰던 PC) 처음 실행이 아니다.
function firstRun(root, cfg=load(root)) {
  if (cfg.saved) return false;
  try { if (fs.readdirSync(path.join(root, 'ledger')).some(n => n.endsWith('.md'))) return false; } catch { /* 장부 폴더가 없다. */ }
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'projects.md'), 'utf8'); } catch { return true; }
  return !text.split(/\r?\n/).some(l => /^\|\s*[a-z0-9][a-z0-9-]{0,40}\s*\|/.test(l));
}

function view(root, local=false) {
  const cfg = load(root);
  const {features} = capabilities(root,local);
  const sources = {};
  for (const id of SOURCE_ORDER) sources[id] = source(root, id, cfg);
  return {
    revision: cfg.revision, saved: cfg.saved, firstRun: firstRun(root,cfg), features, sources,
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
  let cur;
  const conflict = [409,{error:'연동 설정을 다시 확인하세요. 기존 파일은 변경하지 않았습니다.'}];
  try { cur = stored(root); } catch { return conflict; }
  if (Array.isArray(body) || Object.keys(body).some(k=>!['code','mail','chat','docs','inbox','codeRevision'].includes(k)))
    return [400,{error:'연동 설정 항목을 확인하세요.'}];
  // 명시한 버전은 연결 해제와 부분 저장에도 적용한다.
  if (Object.hasOwn(body,'codeRevision') && body.codeRevision !== cur.revision) return conflict;
  const out = {...cur.raw};
  for (const k of KINDS) {
    if (!Object.hasOwn(body,k.id)) continue;
    const v = body[k.id];
    if (!valid(k.id,v)) return [400,{error:'연동 종류를 확인하세요.'}];
    if (k.id==='code' && v!==cur.raw.code && v!=='none' && body.codeRevision!==cur.revision) return conflict;
    out[k.id] = v;
  }
  if ('inbox' in body) {
    if (!body.inbox || typeof body.inbox!=='object' || Array.isArray(body.inbox) ||
        Object.entries(body.inbox).some(([k,v])=>!SOURCE_ORDER.includes(k)||typeof v!=='boolean'))
      return [400,{error:'인박스 출처를 확인하세요.'}];
    out.inbox = {...cur.raw.inbox,...body.inbox};
  }
  out.savedAt = new Date().toISOString();
  const f = file(root), tmp = f+'.'+randomUUID()+'.tmp';
  fs.mkdirSync(path.dirname(f), {recursive:true});
  try {
    fs.writeFileSync(tmp, JSON.stringify(out,null,2), {flag:'wx',mode:0o600});
    if (stored(root).revision!==cur.revision) return conflict;
    fs.renameSync(tmp,f);
  } catch { return conflict; }
  finally { try { fs.unlinkSync(tmp); } catch {} }
  return [200, { ok: true, integrations: view(root) }];
}

module.exports = { capabilities, CONNECTORS, KINDS, FEATURES, SOURCE_ORDER, load, connector, on, source, sourcesOn, firstRun, view, save, file };
