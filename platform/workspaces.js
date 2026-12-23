'use strict';
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { overlaps, portOk } = require('./sync-check');
const install = path.resolve(__dirname, '..');
const colors = {blue:'파랑', purple:'보라', green:'초록', orange:'주황'};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clean = s => typeof s === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s);
const normalized = s => s.normalize('NFKC').trim().toLowerCase();
function check(ok) {
  if (!ok) throw Error('등록 정보, 폴더 권한과 중복 여부를 확인하세요.');
}
// AP-91 (D310 선택지 1): Windows에는 process.getuid와 의미 있는 권한 비트가 없다.
// Windows에서는 win-acl.js로 소유자 SID와 DACL을 확인하고, 폴더는 보호 ACL을 지정해 만든다. POSIX 분기는 그대로다.
const win = process.platform === 'win32';
const acl = win ? require('./win-acl') : null;
// batch: Windows에서 홈 폴더 확인을 호출한 쪽이 다른 경로와 함께 PowerShell 한 번으로 하도록 미룬다. POSIX에서는 무시한다.
function storage(batch) {
  const home = require('os').homedir();
  check(path.isAbsolute(home) && fs.realpathSync(home) === home);
  const base = path.join(home,'.mission-control');
  const dir = path.join(base,createHash('sha256').update(install).digest('hex'));
  if (win) {
    check(!overlaps(install,base));
    const where = {home,base,dir,file:path.join(dir,'workspaces.json')};
    if (!batch) winCheck(where,[]);
    return where;
  }
  const owner = fs.statSync(home);
  check(typeof process.getuid === 'function' && owner.uid === process.getuid() && !(owner.mode & 0o022));
  check(!overlaps(install,base));
  return {base,dir,file:path.join(dir,'workspaces.json')};
}
function privatePath(file, directory) {
  if (win) return winCheck(storage(true),[[file,directory]]);
  const s = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!s) return false;
  check(typeof process.getuid === 'function' && s.uid === process.getuid() && !(s.mode & 0o077) &&
    (directory ? s.isDirectory() : s.isFile() && s.nlink === 1));
  return true;
}
// AP-91: Windows 확인. lstat으로 종류·재분석 지점(isDirectory가 거짓)·하드 링크를 보고,
// 홈 폴더와 있는 대상의 SDDL을 PowerShell 한 번으로 읽어 판정한다. 없는 대상에서 멈춘다.
function winTargets(targets) {
  const found = [];
  for (const [file,directory] of targets) {
    const s = fs.lstatSync(file,{throwIfNoEntry:false,bigint:true});
    if (!s) break;
    check(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n);
    found.push([file,directory,s]);
  }
  return found;
}
// 판정 뒤 lstat을 다시 해서 PowerShell이 읽는 동안 대상이 바뀌지 않았는지 본다. 대상이 모두 있으면 true.
function winJudge(found, r, total) {
  check(acl.allowed(r.sddl[0],'home',r.user));
  found.forEach(([file,directory,s],i) => {
    check(acl.allowed(r.sddl[i+1],directory ? 'folder' : 'file',r.user));
    const t = fs.lstatSync(file,{throwIfNoEntry:false,bigint:true});
    check(t && t.dev === s.dev && t.ino === s.ino && (directory ? t.isDirectory() : t.isFile() && t.nlink === 1n));
  });
  return found.length === total;
}
function winCheck(where, targets) {
  const found = winTargets(targets);
  return winJudge(found,acl.inspectSync([where.home,...found.map(x => x[0])]),targets.length);
}
async function winCheckAsync(where, targets) {
  const found = winTargets(targets);
  return winJudge(found,await acl.inspect([where.home,...found.map(x => x[0])]),targets.length);
}
// base와 dir를 보호 ACL(상속 차단, 현재 사용자·SYSTEM·Administrators만 모든 권한)로 만들고 같은 실행에서 SDDL을 읽는다.
function winCreate(where) {
  const r = acl.inspectSync([where.home,where.base,where.dir],{create:[where.base,where.dir]});
  const found = winTargets([[where.base,true],[where.dir,true]]);
  check(found.length === 2);
  return winJudge(found,r,2);
}
async function winCreateAsync(where) {
  const r = await acl.inspect([where.home,where.base,where.dir],{create:[where.base,where.dir]});
  const found = winTargets([[where.base,true],[where.dir,true]]);
  check(found.length === 2);
  return winJudge(found,r,2);
}
// Windows에서 snapshot에 필요한 모든 대상(base, dir, 선택적 file·overlay)을 단일 배치로 수집한다.
function winSnapTargets(where, overlay) {
  const found = winTargets([[where.base,true],[where.dir,true]]);
  let hasFile = false, hasOverlay = false;
  if (found.length === 2) {
    const sf = fs.lstatSync(where.file,{throwIfNoEntry:false,bigint:true});
    if (sf) { check(sf.isFile() && sf.nlink === 1n); found.push([where.file,false,sf]); hasFile = true; }
    const so = fs.lstatSync(overlay,{throwIfNoEntry:false,bigint:true});
    if (so) { check(so.isFile() && so.nlink === 1n); found.push([overlay,false,so]); hasOverlay = true; }
  }
  return {found,hasFile,hasOverlay};
}
const winList = where => [[where.base,true],[where.dir,true],[where.file,false]];
function winLoad(where, present) {
  if (!present) return [];
  const data = JSON.parse(fs.readFileSync(where.file,'utf8'));
  check(data.version === 1 && Object.keys(data).length === 2);
  return validate(data.entries);
}
// 페이지 서버용: PowerShell을 비동기로 실행해 서버가 멈추지 않게 한다(D310). 결과는 캐시하지 않는다.
async function readAsync() {
  if (!win) return read();
  const where = storage(true);
  return winLoad(where,await winCheckAsync(where,winList(where)));
}
// AP-91: Windows에서는 base 경로만 쓰고 홈 폴더 확인은 목록을 읽고 쓰는 쪽(read, update)에 맡긴다.
function validate(entries) {
  const {base} = storage(true);
  check(Array.isArray(entries));
  const ids = new Set(), names = new Set(['개인','personal','프로필 미확인']), ports = new Set();
  const roots = [], identities = new Set();
  for (const e of entries) {
    check(Object.keys(e).sort().join() === 'color,dev,id,ino,name,port,root');
    const {id,name,color,root,dev,ino,port} = e;
    check(typeof id === 'string' && uuid.test(id) && !ids.has(id));
    check(clean(name) && name === name.trim() && name.length <= 80 && normalized(name) && !names.has(normalized(name)));
    check(typeof color === 'string' && Object.hasOwn(colors,color));
    check(clean(root) && path.isAbsolute(root) && path.resolve(root) === root && !overlaps(root,install) && !overlaps(root,base) &&
      !roots.some(r => overlaps(r,root)));
    check([dev,ino].every(n => typeof n === 'string' && /^\d+$/.test(n)) && !identities.has(dev+':'+ino));
    check(portOk(port) && port !== 4517 && !ports.has(port));
    ids.add(id); names.add(normalized(name)); ports.add(port);
    roots.push(root); identities.add(dev+':'+ino);
  }
  return entries;
}
function read() {
  if (win) { const where = storage(true); return winLoad(where,winCheck(where,winList(where))); }
  const {base,dir,file} = storage();
  if (!privatePath(base,true) || !privatePath(dir,true) || !privatePath(file,false)) return [];
  const data = JSON.parse(fs.readFileSync(file,'utf8'));
  check(data.version === 1 && Object.keys(data).length === 2);
  return validate(data.entries);
}
const summary = ({id,name,color}) => ({id,name,color});
function locked(fn) {
  // AP-91: Windows에서는 winCreate가 홈 폴더를 함께 확인한다(PowerShell 실행 횟수를 줄인다).
  const where = storage(true), {base,dir,file} = where;
  if (win) check(winCreate(where));
  else for (const folder of [base,dir]) {
    try { fs.mkdirSync(folder,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    check(privatePath(folder,true));
  }
  const lock = file+'.lock';
  fs.mkdirSync(lock,{mode:0o700});
  try {
    return fn(snapshot());
  } finally { fs.rmdirSync(lock); }
}
async function lockedAsync(fn) {
  const where = storage(true), {base,dir,file} = where;
  if (win) check(await winCreateAsync(where));
  else for (const folder of [base,dir]) {
    try { fs.mkdirSync(folder,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    check(privatePath(folder,true));
  }
  const lock = file+'.lock';
  fs.mkdirSync(lock,{mode:0o700});
  try {
    return await fn(await snapshotAsync(true));
  } finally { fs.rmdirSync(lock); }
}
function contains(parent,child) {
  const s = fs.statSync(parent,{bigint:true});
  for (;;) {
    const t = fs.statSync(child,{bigint:true});
    if (s.dev === t.dev && s.ino === t.ino) return true;
    if (child === path.dirname(child)) return false;
    child = path.dirname(child);
  }
}
function identity(root) {
  check(clean(root) && path.isAbsolute(root) && path.resolve(root) === root && fs.realpathSync(root) === root);
  const s = fs.lstatSync(root,{bigint:true});
  check(s.isDirectory());
  fs.accessSync(root,fs.constants.R_OK | fs.constants.X_OK);
  return {dev:String(s.dev),ino:String(s.ino)};
}
function separate(root,others) {
  // AP-91: Windows에서는 아래 privatePath가 홈 폴더를 함께 확인한다.
  const {base} = storage(true);
  check(!overlaps(root,base));
  const paths = [install];
  if (privatePath(base,true)) paths.push(base);
  else check(!contains(root,path.dirname(base)));
  for (const x of others) {
    const s = identity(x.root);
    check(s.dev === x.dev && s.ino === x.ino);
    paths.push(x.root);
  }
  for (const p of paths) check(!overlaps(root,p) && !contains(root,p) && !contains(p,root));
}
function inspect(entry,others,profile) {
  const {root} = entry;
  const s = identity(root);
  check(s.dev === entry.dev && s.ino === entry.ino);
  separate(root,others);
  const {device,port} = profile(root);
  const mode = Object.hasOwn(device,'mode') ? device.mode : 'local';
  check(['local','folder','git'].includes(mode) && port === entry.port);
  const config = JSON.parse(fs.readFileSync(path.join(root,'platform/config.json'),'utf8'));
  check(['orchestrator','pm','worker','collector'].every(k =>
    typeof config?.agents?.[k] === 'string' && /^[a-z0-9][a-z0-9-]{0,30}$/.test(config.agents[k])));
  let personal;
  try { personal = JSON.parse(fs.readFileSync(path.join(install,'settings/device.json'),'utf8')).port; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  check(port !== 4517 && port !== personal && port !== Number(process.env.PORT));
  return mode;
}
let active;
async function command(id,profile,launch) {
  check((!id || uuid.test(id)) && process.stdin.isTTY && process.stdout.isTTY);
  const rl = require('readline').createInterface({input:process.stdin,output:process.stdout});
  const lines = rl[Symbol.asyncIterator]();
  async function ask(label) {
    process.stdout.write(label+' ');
    const {value,done} = await lines.next();
    check(!done && clean(value));
    return value;
  }
  try {
    const initial = snapshot(), entries = initial.entries;
    const action = id ? '실행' : await ask('등록 또는 등록 해제 입력');
    if (action === '등록 해제') {
      for (const x of entries) console.log(x.id,x.name);
      const key = await ask('해제할 ID');
      const x = entries.find(e => e.id === key);
      check(x);
      if (await ask(x.id+' · '+x.name+' 목록에서만 해제하려면 이름 입력') !== x.name) return;
      update(x,true,null,initial.version);
      console.log('등록 해제 완료');
      return;
    }
    let x;
    if (id) {
      x = entries.find(e => e.id === id);
      check(x);
    } else {
      check(action === '등록');
      const name = (await ask('이름')).trim();
      const label = await ask('색상 (파랑, 보라, 초록, 주황)');
      const color = Object.keys(colors).find(k => colors[k] === label);
      const root = await ask('신뢰하는 폴더의 실제 절대 경로');
      const stat = identity(root);
      separate(root,entries);
      x = {id:randomUUID(),name,color,root,...stat,port:profile(root).port};
      validate([...entries,x]);
    }
    const verify = (item,list) => inspect(item,list,profile);
    const mode = verify(x,entries.filter(e => e.id !== x.id));
    console.log(x.id,x.name,colors[x.color],x.root,x.port,mode,'자동화·동기화 꺼짐');
    if (await ask(action+'하려면 확인 입력') !== '확인') return;
    if (!id) {
      update(x,false,(entry,old) => check(verify(entry,old) === mode),initial.version);
      console.log('등록 완료. 작업 공간 메뉴를 다시 여세요.');
      return;
    }
    const latest=snapshot(), current=latest.entries;
    check(latest.version===initial.version); compatible(latest.rows);
    check(current.some(y => JSON.stringify(y) === JSON.stringify(x)));
    check(verify(x,latest.rows.filter(e=>e.id!=='installation').filter(e => e.id !== id)) === mode);
    active = {...summary(x),mode};
    rl.close();
    launch(x.root,x.port);
  } finally { rl.close(); }
}
module.exports = {command, list:() => read().map(summary), listAsync:async () => (await readAsync()).map(summary),
  current:() => active, forTest:{read,update}};

const installation = () => ({root:install,...identity(install)});
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function buildSnapshot(file, overlay, pair) {
  const entries = pair[0] === null ? [] : (() => {
    const data = JSON.parse(pair[0]);
    check(data.version === 1 && Object.keys(data).length === 2);
    return validate(data.entries);
  })();
  const web=pair[1]===null ? {version:1,installation:installation(),alias:null,state:'shown',replacement:null} : JSON.parse(pair[1]);
  check(Object.keys(web).sort().join()==='alias,installation,replacement,state,version' && web.version===1 &&
    JSON.stringify(web.installation)===JSON.stringify(installation()) && ['hidden','shown','replaced'].includes(web.state));
  if (web.alias!==null) label(web.alias);
  if (web.state==='replaced') validate([web.replacement]); else check(web.replacement===null);
  const a={...web.installation,id:'installation',name:web.alias||path.basename(install),color:'blue'};
  const rows=web.replacement ? [web.replacement,...entries] : web.state==='shown' ? [a,...entries] : entries;
  return {entries,web,rows,a,pair,version:hash(pair),files:[file,overlay]};
}
function snapshot() {
  if (win) {
    const where = storage(true), overlay = path.join(where.dir,'workspace-web.json');
    const {found,hasFile,hasOverlay} = winSnapTargets(where,overlay);
    winJudge(found,acl.inspectSync([where.home,...found.map(x => x[0])]),found.length);
    const pair = [hasFile ? fs.readFileSync(where.file,'utf8') : null, hasOverlay ? fs.readFileSync(overlay,'utf8') : null];
    return buildSnapshot(where.file,overlay,pair);
  }
  const {base,dir,file}=storage(), overlay=path.join(dir,'workspace-web.json');
  const exists=privatePath(base,true) && privatePath(dir,true);
  const raw=f=>exists && privatePath(f,false) ? fs.readFileSync(f,'utf8') : null;
  return buildSnapshot(file,overlay,[raw(file),raw(overlay)]);
}
let pendingSnapshot = null;
async function readSnapshotWin() {
  const where = storage(true), overlay = path.join(where.dir,'workspace-web.json');
  const {found,hasFile,hasOverlay} = winSnapTargets(where,overlay);
  winJudge(found,await acl.inspect([where.home,...found.map(x => x[0])]),found.length);
  const pair = [hasFile ? fs.readFileSync(where.file,'utf8') : null, hasOverlay ? fs.readFileSync(overlay,'utf8') : null];
  return buildSnapshot(where.file,overlay,pair);
}
async function snapshotAsync(fresh = false) {
  if (!win) return snapshot();
  if (fresh) return readSnapshotWin();
  if (pendingSnapshot) return pendingSnapshot;
  pendingSnapshot = readSnapshotWin();
  try { return await pendingSnapshot; }
  finally { pendingSnapshot = null; }
}
function label(name) {
  check(clean(name) && name===name.trim() && name.length<=80 && normalized(name) &&
    !['개인','personal','프로필 미확인'].includes(normalized(name)));
  return name;
}
function compatible(rows) {
  validate(rows.filter(x=>x.id!=='installation'));
  for (const row of rows) label(row.name);
  check(new Set(rows.map(x=>normalized(x.name))).size===rows.length);
}
function postimage(before,index,data) {
  const pair=before.pair.slice();
  pair[index]=JSON.stringify(data)+'\n';
  return pair;
}
function commit(before,index,data) {
  const file=before.files[index], tmp=file+'.'+randomUUID()+'.tmp';
  const pair=postimage(before,index,data);
  check(snapshot().version===before.version);
  const fd=fs.openSync(tmp,'wx',0o600);
  try {
    try { fs.writeFileSync(fd,pair[index]); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    check(privatePath(tmp,false) && snapshot().version===before.version);
    fs.renameSync(tmp,file);
    if (!win) {
      const parent=fs.openSync(path.dirname(file),'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } catch (err) {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    if (snapshot().version!==hash(pair)) throw err;
  }
  check(snapshot().version===hash(pair));
}
// commit의 비동기판(AP-135). 페이지 서버가 쓴다. 마지막 확인이 끝난 뒤 rename까지는 기다림 없이 이어진다.
async function commitAsync(before,index,data) {
  if (!win) return commit(before,index,data);
  const file=before.files[index], tmp=file+'.'+randomUUID()+'.tmp';
  const pair=postimage(before,index,data);
  const version=async()=>(await snapshotAsync(true)).version;
  check(await version()===before.version);
  const fd=fs.openSync(tmp,'wx',0o600);
  try {
    try { fs.writeFileSync(fd,pair[index]); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    check(await winCheckAsync(storage(true),[[tmp,false]]) && await version()===before.version);
    fs.renameSync(tmp,file);
  } catch (err) {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    if (await version()!==hash(pair)) throw err;
  }
  check(await version()===hash(pair));
}
function update(entry,remove,inspect,expected) {
  return locked(before=>{
    if(expected) check(before.version===expected);
    const old=before.entries;
    const next=remove ? old.filter(x=>x.id!==entry.id) : [...old,entry];
    if(remove) check(old.some(x=>JSON.stringify(x)===JSON.stringify(entry)));
    else {
      compatible([...before.rows,entry]);
      inspect(entry,before.rows.filter(x=>x.id!=='installation'));
    }
    commit(before,0,{version:1,entries:validate(next)});
  });
}
function checkedPath(root) {
  check(clean(root) && path.isAbsolute(root) && !/^[\\/]{2}/.test(root) && !/(^|[\\/])\.\.([\\/]|$)/.test(root) && path.resolve(root)===root);
  for (let p=root;;p=path.dirname(p)) {
    const st=fs.lstatSync(p);
    check(st.isDirectory() && !st.isSymbolicLink());
    if (!win) check((st.uid===process.getuid() || (p!==root && st.uid===0)) && (!(st.mode&0o022) || (p!==root && (st.mode&0o1000))));
    if (p===path.dirname(p)) break;
  }
  return identity(root);
}
function facts(row,rows,fresh=false) {
  const {root,id}=row;
  if (id==='installation') {
    check(root===install && row.dev===installation().dev && row.ino===installation().ino);
    return {rights:'installation'};
  }
  const stat=checkedPath(root);
  check(stat.dev===row.dev && stat.ino===row.ino);
  const peers=[];
  for (const x of rows) {
    if (x.id===id || x.id==='installation') continue;
    check(!overlaps(root,x.root));
    for(let p=root;;p=path.dirname(p)) {
      const t=fs.statSync(p,{bigint:true});
      check(String(t.dev)!==x.dev || String(t.ino)!==x.ino);
      if (p===path.dirname(p)) break;
    }
    try {
      const real=checkedPath(x.root);
      check(!contains(root,x.root)&&!contains(x.root,root));
      if(fresh || real.dev===x.dev && real.ino===x.ino) peers.push(x);
    } catch(e) { if(fresh || e.code!=='ENOENT') throw e; }
  }
  const profile=require('./start').profile;
  const mode=inspect(row,peers,profile);
  const pending=path.join(root,'settings/sync-received.json');
  if(fs.lstatSync(pending,{throwIfNoEntry:false})) {
    const received=JSON.parse(fs.readFileSync(pending,'utf8'));
    check(Number.isInteger(received?.seq) && Array.isArray(received.items) && !received.items.length);
  }
  const {agents}=JSON.parse(fs.readFileSync(path.join(root,'platform/config.json'),'utf8'));
  const roles=['orchestrator','pm','worker','collector'].map(k=>agents[k]);
  return {mode,roles,rights:'read-tabs'};
}
function propose(s,input,newId) {
  const {op,id,name,root}=input;
  check(['edit','add','select','remove','restore'].includes(op));
  const old=op==='restore'?s.web.replacement:s.rows.find(x=>x.id===id);
  if (op==='restore') check(s.web.state!=='shown' && id===null);
  else if(op==='add') check(id===null);
  else if(op!=='select'||id!==null) check(old);
  const web={...s.web};
  let row=old||null, proof=null;
  const overlay=old && !s.entries.includes(old) || op==='restore';
  if(op==='select' && id===null) return {row:null,proof:null};
  if(op==='remove') row=null;
  if(op==='restore') row={...s.a,name:label(name.trim()||path.basename(install))};
  if(op==='edit'||op==='add') {
    const stat=checkedPath(root);
    const display=label(name.trim()||path.basename(root));
    if(old && root===old.root) row={...old,name:display};
    else {
      separate(root,s.rows.filter(x=>x.id!=='installation'));
      row={root,...stat,id:newId,name:display,color:'green',port:require('./start').profile(root).port};
    }
  }
  const rows=s.rows.filter(x=>x!==old);
  if(row) {
    compatible([...rows,row]);
    proof=facts(row,rows,row.id===newId);
  }
  if(overlay) {
    web.state=!row?'hidden':row.id==='installation'?'shown':'replaced';
    web.replacement=web.state==='replaced'?row:null;
    if(web.state==='shown') web.alias=row.name;
  }
  const entries=overlay?s.entries:old?s.entries.flatMap(x=>x!==old?[x]:row?[row]:[]):[...s.entries,row];
  return {row,old:old||null,proof,index:overlay?1:0,data:overlay?web:{version:1,entries}};
}

module.exports.web={locked,lockedAsync,snapshot,snapshotAsync,installation,facts,propose,commit,commitAsync,postimage,hash,compatible,summary};
