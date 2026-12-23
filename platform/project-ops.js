'use strict';
const fs = require('node:fs');
const path = require('node:path');
const team = require('./project-team');
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const sensitive = /glpat-|basic\s+[a-z0-9+/]|token|password|credential|secret|bearer|api[ _-]?key|authorization|(?:^|[ .-])(?:ghp|sk|xox[baprs])[_-]|[a-z0-9_]{24}|비밀번호|토큰/i;
const text = x => typeof x === 'string' && x.length <= 64 && x.trim() && !sensitive.test(x) &&
  /^[\p{L}\p{N} ()%.,+·/_-]+$/u.test(x) ? x.trim() : null;

const {snapshot, safe, received} = require('./guides');
const {createHash} = require('node:crypto');
const settings = 'settings/project-ops.json';
const phases = ['미지정','개발 중','운영 중','일시정지','종료'];

// Only one exact project directory in the ledger header can authorize a read.
// An explicitly registered legacy workspace is also supported.
function target(root,name) {
  const ledger = snapshot(root,'ledger/'+name+'.md').text;
  const lines = ledger?.split(/^## /m,1)[0].split(/\r?\n/).filter(l=>l.includes('대상 폴더'));
  if (lines?.length !== 1) throw Error();
  const dir = lines[0].match(/^- 대상 폴더: (.+)$/)?.[1];
  const sibling = path.join(path.dirname(root),name);
  if (dir === path.join(root,'workspaces',name)) safe(root,'workspaces/'+name,true);
  else if (dir !== sibling || dir === root) throw Error();
  if (!fs.lstatSync(dir).isDirectory() ||
      fs.realpathSync(dir)!==path.join(fs.realpathSync(path.dirname(root)),path.relative(path.dirname(root),dir)))
    throw Error();
  return dir;
}

function status(dir) {
  const file = safe(dir,'STATUS.json');
  if (fs.lstatSync(file).size > 65536) throw Error();
  const raw = snapshot(dir,'STATUS.json').text;
  if (!raw || Buffer.byteLength(raw)>65536) throw Error();
  return JSON.parse(raw);
}

// No URL normalization shortcuts, arbitrary path secrets, query or fragment.
const routes = new Set(['admin','dashboard','console','overview','status','runbook','guide',
  'docs','operations','ops','monitoring','metrics','reports','settings','home','app']);
function shortcut(raw) {
  if (typeof raw !== 'string' || raw.length > 300 || /[^a-zA-Z0-9.:/-]/.test(raw)) return null;
  const match = /^(https?):\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?(\/.*)?$/.exec(raw);
  if (!match) return null;
  const [,scheme,host,,route='/'] = match;
  const local = host === 'localhost' || host === '127.0.0.1';
  if (sensitive.test(host)) return null;
  if (!local && (scheme !== 'https' || host.length > 253 || !/\.[a-z]{2,63}$/.test(host) ||
      /^(localhost|127\.0\.0\.1)\./.test(host) ||
      host.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s) || s.startsWith('xn--')))) return null;
  if (route.includes('//') || route.split('/').some(s => s && !routes.has(s))) return null;
  try {
    const url = new URL(raw);
    return url.hostname === host ? url.href : null;
  } catch { return null; }
}

function metric(item) {
  const label = text(item?.label);
  const tone = item?.tone === undefined ? 'neutral' : item.tone;
  if (!label || !Number.isFinite(item.value) || !['neutral','good','warning','error'].includes(tone))
    return {label, value:null, tone:'neutral'};
  return {label, value:item.value, tone};
}

function observation(dir, now) {
  const unknown = reason => ({health:'확인 불가', reason});
  let data;
  try { data = status(dir); }
  catch (e) { return unknown(e.code === 'ENOENT' ? '자료 없음' : '파일 확인 필요'); }
  const modern = object(data) && (Object.hasOwn(data,'updated_at') || Object.hasOwn(data,'best_score'));
  const observedAt = modern ? data.updated_at : data?.observedAt;
  const {health,reason,kpis} = data || {};
  if (typeof observedAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(Z|[+-]\d\d:\d\d)$/.test(observedAt) ||
      !Number.isFinite(Date.parse(observedAt)) ||
      new Date(observedAt.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10) !== observedAt.slice(0,10) ||
      Date.parse(observedAt) > now) return unknown('관측 시각 확인 필요');
  const expires = Date.parse(observedAt) + 86400000;
  if (now >= expires) return {health:'갱신 지연', observedAt};
  if (modern) {
    const label = new Map([['ok','정상'],['warning','주의'],['error','오류']]).get(health);
    if (!label) return unknown('상태 형식 확인 필요');
    return {health:label,observedAt,expires,kpis:[metric({label:'최고 점수',value:data.best_score})]};
  }
  if (!['정상','주의','오류'].includes(health) || !text(reason)) return unknown('상태 형식 확인 필요');
  return {health, reason:text(reason), observedAt, expires,
    kpis:Array.isArray(kpis) && kpis.length >= 1 && kpis.length <= 3 ? kpis.map(metric) : null};
}

function load(root) {
  if (team.blocked(root) || received(root).size) throw Error();
  const registry = team.registry(root);
  const file = snapshot(root,settings);
  if (file.text !== null && Buffer.byteLength(file.text)>65536) throw Error();
  const config = file.text === null ? {projects:{}} : JSON.parse(file.text);
  if (!object(config?.projects) || Object.keys(config.projects).length>50) throw Error();
  const targets = new Map();
  for (const name of registry.rows.keys()) {
    if (sensitive.test(name)) continue;
    try { targets.set(name,target(root,name)); } catch { /* No approved directory. */ }
  }
  const revision = createHash('sha256').update(JSON.stringify([file.key,registry.table.key,[...targets]])).digest('hex');
  return {revision,targets,config,registered:registry.rows,file};
}

function validLinks(links) {
  return Array.isArray(links) && links.length<=8 && links.every(link=>object(link) &&
    Object.keys(link).length===2 && text(link.label) && shortcut(link.url) && !sensitive.test(link.url));
}

function view(root, now=Date.now()) {
  const rows = [];
  let error = false;
  try {
    const {revision,targets,config,registered} = load(root);
    for (const [name,item] of Object.entries(config.projects)) {
      if (!team.validName(name) || sensitive.test(name) || !registered.has(name) || !object(item)) { error=true; continue; }
      const phase = phases.includes(item.phase) ? item.phase : '미지정';
      const enabled = typeof item.enabled === 'boolean' ? item.enabled : null;
      const links = item.links === undefined ? [] :
        Array.isArray(item.links) && item.links.length <= 8 ? item.links.filter(link =>
          ![link?.label,link?.url].some(value => typeof value === 'string' && sensitive.test(value))
        ).map(link => {
          const href = shortcut(link?.url);
          return href && text(link.label) ? {label:text(link.label),href} : null;
        }) : [null];
      const dir = targets.get(name);
      const editable = !!dir && (item.links===undefined || validLinks(item.links)) &&
        (item.phase===undefined || phases.includes(item.phase));
      rows.push({name,phase,enabled,links,editable,...(dir ? observation(dir,now) :
        {health:'확인 불가',reason:'대상 폴더 확인 필요'})});
    }
    rows.sort((a,b) => Number(b.phase==='운영 중') - Number(a.phase==='운영 중'));
    const available = [...targets.keys()].filter(name=>!Object.hasOwn(config.projects,name));
    return {rows,error,revision,available};
  } catch { return {error:true,rows:[]}; }
}

// Reject ambiguous or lossy JSON before rewriting unrelated settings.
function checkRoundTrip(raw) {
  if (raw===null) return;
  let keys=0;
  JSON.parse(raw, (key,value,ctx)=>{
    if (object(value)) keys+=Object.keys(value).length;
    if (typeof value==='number' && JSON.stringify(value)!==ctx.source) throw Error();
    return value;
  });
  const literals=raw.match(/"(?:[^"\\]|\\.)*"\s*:?/g) || [];
  if (keys!==literals.filter(x=>x.endsWith(':')).length) throw Error();
}

function save(root,body) {
  if (!object(body) || Object.keys(body).length!==4 || !team.validName(body.name) ||
      !phases.includes(body.phase) || !validLinks(body.links) || typeof body.revision!=='string') return 400;
  const {name,phase,links,revision}=body;
  let fd,tmp;
  try {
    const {targets,config,file,revision:current} = load(root);
    if (revision!==current) return 409;
    if (!targets.has(name)) return 400;
    checkRoundTrip(file.text);
    const old = Object.hasOwn(config.projects,name) ? config.projects[name] : {};
    if (!object(old) || (old.links!==undefined && !validLinks(old.links)) ||
        (old.phase!==undefined && !phases.includes(old.phase))) return 409;
    config.projects[name]={...old,phase,links};
    const raw=JSON.stringify(config,null,2)+'\n';
    if (Object.keys(config.projects).length>50 || Buffer.byteLength(raw)>65536) return 413;
    // Exclusive sibling temp doubles as a lock between server processes.
    const folder=safe(root,'settings',true);
    if (!fs.existsSync(folder)) fs.mkdirSync(folder,{mode:0o700});
    tmp=safe(root,settings+'.tmp');
    fd=fs.openSync(tmp,'wx',0o600);
    fs.writeFileSync(fd,raw);
    fs.fsyncSync(fd);
    if (load(root).revision!==revision) return 409;
    fs.renameSync(tmp,safe(root,settings));
    tmp=null;
    return 200;
  } catch { return 409; }
  finally {
    if (fd!==undefined) {
      fs.closeSync(fd);
      if (tmp) fs.unlinkSync(tmp);
    }
  }
}

module.exports = function projectOps(root,now) {
  const {rows,error}=view(root,now);
  return rows.length || error ? {rows,error} : {rows};
};
module.exports.view=view;
module.exports.save=save;
