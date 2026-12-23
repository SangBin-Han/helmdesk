'use strict';
// 탭 설정 (AP-37 추가 범위, 사용자 승인 2026-12-11): 처음 열리는 탭, 숨긴 탭, 탭 순서.
// 저장: <ROOT>/settings/tabs.json. 연동 설정과 같이 사람마다 다른 값이라 git과 배포 zip에 넣지 않는다(settings/ 전체).
//   { "start": "decisions", "hidden": ["usage"], "order": ["decisions", "mine", ...], "savedAt": "<ISO>" }
// 탭 목록은 페이지(index.html의 TABS)가 정한다. 서버는 형식만 검사하고, 페이지가 모르는 id는 페이지가 버린다.
const fs = require('fs');
const path = require('path');

const ID = /^[a-z]{1,20}$/;
const MAX = 30;
const file = root => path.join(root, 'settings', 'tabs.json');
const ids = v => (Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && ID.test(x)))].slice(0, MAX) : []);


const { createHash } = require('crypto');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function stamp(p, directory) {
  const st = fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
  if (!st) return null;
  if (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n) throw Error('unsafe');
  return String(st.dev)+'/'+st.ino;
}
function load(root) {
  const empty = {start:'',hidden:[],order:[],saved:false};
  try {
    const id = stamp(root,true);
    if (!id || fs.realpathSync(root)!==root) throw Error();
    const f=file(root);
    const exists=stamp(path.dirname(f),true) && stamp(f,false);
    const text=exists ? new TextDecoder('utf8',{fatal:true}).decode(fs.readFileSync(f)) : null;
    const revision=createHash('sha256').update(JSON.stringify([id,text])).digest('hex');
    if (!exists) return {...empty,revision};
    const raw=JSON.parse(text);
    if (!raw || Array.isArray(raw) || typeof raw!=='object' ||
        !['start','hidden','order'].some(k=>Object.hasOwn(raw,k)) ||
        (raw.start!=null && (typeof raw.start!=='string'||raw.start && !ID.test(raw.start))) ||
        ['hidden','order'].some(k=>raw[k]!=null && (!Array.isArray(raw[k]) || ids(raw[k]).length!==raw[k].length)) ||
        (raw.saveId!=null && !uuid.test(raw.saveId))) throw Error();
    return {start:raw.start||'',hidden:ids(raw.hidden),order:ids(raw.order),saved:true,revision,saveId:raw.saveId||null};
  } catch { return {...empty,revision:null}; }
}

function save(root, body) {
  if (!body || typeof body !== 'object') return [400, { error: '설정 형식이 틀립니다.' }];
  // 빈 값('')은 기본 탭이다(페이지가 기본값을 ''로 보낸다, AP-56). 비어 있지 않은 값은 그대로 ID 규칙으로 검사한다.
  if (body.start != null && body.start !== '' && (typeof body.start !== 'string' || !ID.test(body.start))) return [400, { error: '처음 열리는 탭 값이 틀립니다.' }];
  for (const k of ['hidden', 'order']) if (body[k] != null && (!Array.isArray(body[k]) || body[k].length > MAX || ids(body[k]).length !== body[k].length)) return [400, { error: `${k} 값이 틀립니다.` }];
  const out = { start: body.start || '', hidden: ids(body.hidden), order: ids(body.order), savedAt: new Date().toISOString() };
  if (out.start && out.hidden.includes(out.start)) return [400, { error: '숨긴 탭을 처음 열리는 탭으로 고를 수 없습니다.' }];

  if (!uuid.test(body.saveId)||typeof body.baseRevision!=='string'||Object.keys(body).some(k=>!['start','hidden','order','saveId','baseRevision'].includes(k)))
    return [400,{error:'새로고침 후 다시 편집하세요.'}];
  const f=file(root), dir=path.dirname(f), lock=f+'.lock', tmp=f+'.'+process.pid+'.tmp';
  const conflict=()=>[409,{error:'다른 저장 또는 파일 오류가 있습니다. 최신 설정을 확인하세요.',tabs:load(root)}];
  let locked=false, created=false;
  try {
    if (load(root).revision!==body.baseRevision) return conflict();
    if (!stamp(dir,true)) fs.mkdirSync(dir,{mode:0o700});
    const folder=stamp(dir,true);
    fs.mkdirSync(lock,{mode:0o700});
    locked=true;
    const current=load(root);
    if (current.revision!==body.baseRevision || current.saveId===body.saveId) return conflict();
    out.saveId=body.saveId;
    const fd=fs.openSync(tmp,'wx',0o600);
    created=true;
    const temp=stamp(tmp,false);
    try { fs.writeFileSync(fd,JSON.stringify(out,null,2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (stamp(dir,true)!==folder || stamp(tmp,false)!==temp || load(root).revision!==current.revision) return conflict();
    fs.renameSync(tmp,f);
    created=false;
    const tabs=load(root);
    return tabs.saveId===out.saveId ? [200,{ok:true,tabs}] : conflict();
  } catch { return conflict(); }
  finally {
    if (created) try { fs.unlinkSync(tmp); } catch {}
    if (locked) fs.rmdirSync(lock);
  }
}

module.exports = { load, save, file };
