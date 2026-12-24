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
const workKeys = ['general','development','design','planning'];
function validWork(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= workKeys.length &&
    new Set(value).size === value.length && [...value].every(k=>workKeys.includes(k));
}
// Compare parsed and encoded key counts, including escaped spellings.
function uniqueKeys(text,raw) {
  let count=0;
  const stack=[raw];
  while(stack.length) {
    const next=stack.pop();
    if(!next || typeof next!=='object') continue;
    if(!Array.isArray(next)) count+=Object.keys(next).length;
    for(const v of Object.values(next)) if(v && typeof v==='object') stack.push(v);
  }
  let encoded=0;
  for(const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)/g)) if(token[1]) encoded++;
  return count===encoded;
}
function parseTabs(text) {
  const raw=JSON.parse(text);
  if (!raw || typeof raw!=='object' || Array.isArray(raw) ||
      !uniqueKeys(text,raw) ||
      !['start','hidden','order'].some(k=>Object.hasOwn(raw,k)) ||
      (Object.hasOwn(raw,'start') && (typeof raw.start!=='string'||raw.start && !ID.test(raw.start))) ||
      ['hidden','order'].some(k=>Object.hasOwn(raw,k) && (!Array.isArray(raw[k]) || ids(raw[k]).length!==raw[k].length)) ||
      (Object.hasOwn(raw,'saveId') && (typeof raw.saveId!=='string'||!uuid.test(raw.saveId))) ||
      (Object.hasOwn(raw,'workTypes') && !validWork(raw.workTypes)) ||
      (raw.start && raw.hidden?.includes(raw.start))) throw Error('invalid');
  if (Object.hasOwn(raw,'previousSaveIds')) {
    const ids=raw.previousSaveIds;
    if (!raw.saveId || !Array.isArray(ids) || ids.some(id=>typeof id!=='string' || !uuid.test(id)) ||
        new Set([...ids,raw.saveId]).size!==ids.length+1) throw Error('invalid');
  }
  return raw;
}
function load(root) { return readTabs(root); }
// 저장 이력은 잠금 안에서만 꺼내고 응답에는 현재 번호만 포함한다.
function readTabs(root, used) {
  const empty = {start:'',hidden:[],order:[],saved:false};
  try {
    const id = stamp(root,true);
    if (!id || fs.realpathSync(root)!==root) throw Error('unsafe');
    const f=file(root);
    const folder=stamp(path.dirname(f),true);
    const exists=folder && stamp(f,false);
    const text=exists ? new TextDecoder('utf8',{fatal:true}).decode(fs.readFileSync(f)) : null;
    if (stamp(path.dirname(f),true)!==folder || (folder && stamp(f,false)!==exists)) throw Error('unsafe');
    const revision=createHash('sha256').update(JSON.stringify([id,exists,text])).digest('hex');
    if (!exists) return {...empty,revision};
    const raw=parseTabs(text);
    if (used && raw.saveId) {
      for (const id of raw.previousSaveIds || []) used.add(id);
      used.add(raw.saveId);
    }
    return {start:raw.start||'',hidden:ids(raw.hidden),order:ids(raw.order),saved:true,revision,saveId:raw.saveId||null,
      ...(Object.hasOwn(raw,'workTypes') && {workTypes:raw.workTypes})};
  } catch (e) {
    const reason=e.message==='unsafe'?'unsafe':e.code==='ERR_ENCODING_INVALID_ENCODED_DATA'?'encoding':
      e instanceof SyntaxError || e.message==='invalid'?'invalid':'read';
    return {...empty,revision:null,reason};
  }
}

function save(root, body) {
  if (!body || typeof body !== 'object') return [400, { error: '설정 형식이 틀립니다.' }];
  // 빈 값('')은 기본 탭이다(페이지가 기본값을 ''로 보낸다, AP-56). 비어 있지 않은 값은 그대로 ID 규칙으로 검사한다.
  if (body.start != null && body.start !== '' && (typeof body.start !== 'string' || !ID.test(body.start))) return [400, { error: '처음 열리는 탭 값이 틀립니다.' }];
  for (const k of ['hidden', 'order']) if (body[k] != null && (!Array.isArray(body[k]) || body[k].length > MAX || ids(body[k]).length !== body[k].length)) return [400, { error: `${k} 값이 틀립니다.` }];
  const out = { start: body.start || '', hidden: ids(body.hidden), order: ids(body.order), savedAt: new Date().toISOString() };
  if (out.start && out.hidden.includes(out.start)) return [400, { error: '숨긴 탭을 처음 열리는 탭으로 고를 수 없습니다.' }];

  if ((Object.hasOwn(body,'workTypes') && !validWork(body.workTypes)) || typeof body.saveId!=='string' || !uuid.test(body.saveId)||typeof body.baseRevision!=='string'||Object.keys(body).some(k=>!['start','hidden','order','saveId','baseRevision','workTypes'].includes(k)))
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
    const used=new Set();
    const current=readTabs(root,used);
    if (current.revision!==body.baseRevision || used.has(body.saveId)) return conflict();
    if (Object.hasOwn(body,'workTypes')) out.workTypes=body.workTypes;
    else if (current.workTypes) out.workTypes=current.workTypes;
    else if (!current.saved) out.workTypes=['general'];
    if (body.workTypes) {
      for (const k of ['start','hidden','order']) if (!Object.hasOwn(body,k)) out[k]=current[k];
      if (out.start && out.hidden.includes(out.start)) return [400,{error:'숨긴 탭은 처음 열 수 없습니다.'}];
    }
    out.saveId=body.saveId;
    if (used.size) out.previousSaveIds=[...used];
    const fd=fs.openSync(tmp,'wx',0o600);
    created=true;
    const temp=stamp(tmp,false);
    try { fs.writeFileSync(fd,JSON.stringify(out,null,2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (stamp(dir,true)!==folder || stamp(tmp,false)!==temp || load(root).revision!==current.revision) return conflict();
    fs.renameSync(tmp,f);
    created=false;
    const tabs=load(root);
    return tabs.saveId===out.saveId && ['workTypes','start','hidden','order'].every(k=>
      JSON.stringify(tabs[k])===JSON.stringify(out[k])) ? [200,{ok:true,tabs}] : conflict();
  } catch { return conflict(); }
  finally {
    if (created) try { fs.unlinkSync(tmp); } catch {}
    if (locked) fs.rmdirSync(lock);
  }
}

module.exports = { load, save, file, uniqueKeys, parseTabs };
