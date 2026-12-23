'use strict';
// Read-only projection. These annotations are never authority to start or release a worker.
const {key, valid} = require('./task-state');
const meta = new WeakMap();
const fields = new Map([['선행조건','needs'],['인계결과','outputs'],['배정단계','stage'],['대기기록','waits'],['점검기록','reviews']]);
const projectOK = s => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(s);
const taskOK = s => typeof s === 'string' && /^[A-Z]{1,6}-\d{1,4}$/.test(s);
const code = s => typeof s === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(s);
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);
const round = n => Number.isSafeInteger(n) && n > 0;
const stage = s => ['isolated','integration'].includes(s);
const role = s => ['pm','worker','design','development','security','human'].includes(s);
const list = a => Array.isArray(a) && a.length <= 100;
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const retroCodes = ['retro_close','retro_event','retro_capacity','retro_denied','retro_dispatch','retro_result'];
function displayLine(line, bag) {
  const m = /^\s*-\s*(선행\s*조건|인계\s*결과|배정\s*단계|대기\s*기록|점검\s*기록)\s*[:：]/u.exec(line);
  if (!m) return false;
  if (!bag) return true;
  const field = fields.get(m[1].replace(/\s/g,''));
  if (Object.hasOwn(bag,field) || Buffer.byteLength(line)>32768) bag[field]=null;
  else {
    try {
      const value=JSON.parse(line.slice(m[0].length));
      bag[field]=(field==='stage' ? record(value) : list(value) && value.every(record)) ? value : null;
    } catch { bag[field]=null; }
  }
  return true;
}
function attach(task,bag,retro) {
  meta.set(task,{...bag,retro});
  return task;
}
function time(s,now) {
  if (typeof s!=='string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(s) || !valid(s.slice(0,10))) return NaN;
  const t=Date.parse(s);
  return t<=now?t:NaN;
}
function history(items,now,reviews) {
  const invalid={rows:[],ms:null,invalid:true};
  if (!items) return {...invalid,invalid:items===null};
  const rows=[], seen=new Set(), latest=new Map(), spans=[], rejections=new Set();
  for (const x of items) {
    const group=reviews?[x.kind,x.role].map(v=>typeof v==='string'?v:'').join('/'):x.reason;
    if (typeof group!=='string'||!round(x.round) || seen.has(group+'/'+x.round)) return invalid;
    seen.add(group+'/'+x.round);
    const start=time(x.start,now), end=x.end===undefined?now:time(x.end,now);
    const ok=start<=end;
    spans.push([start,end]);
    const row={round:x.round,start:ok?start:null,end:ok&&x.end!==undefined?end:null,ms:ok?end-start:null};
    if (reviews) {
      if (!['plan','result'].includes(x.kind) || !['design','development','security'].includes(x.role) ||
          !role(x.nextOwner) || !['pending','pass','revise'].includes(x.verdict) ||
          !list(x.issues) || !x.issues.every(i=>typeof i==="string" && /^[A-Za-z0-9_-]{1,64}$/.test(i)) || new Set(x.issues).size!==x.issues.length || (x.verdict==="revise")!==!!x.issues.length || (x.verdict==='pending')!==(x.end===undefined) ||
          (x.verdict==='pass' && x.issues.length)) return invalid;
      Object.assign(row,{kind:x.kind,role:x.role,verdict:x.verdict,issues:[...new Set(x.issues)],nextOwner:x.nextOwner});
    } else {
      if (!['dependency','decision','review','permission','capacity','external',...retroCodes].includes(x.reason)) return invalid;
      row.reason=x.reason;
    }
    if (!latest.has(group) || latest.get(group).round<x.round) latest.set(group,row);
    rows.push(row);
  }
  const current=new Set(latest.values());
  for (const r of rows.sort((a,b)=>a.round-b.round)) {
    r.current=current.has(r);
    if (!r.current && r.end===null && r.start!==null) return invalid;
    if (r.verdict==='revise') for (const issue of r.issues) {
      const k=r.kind+'/'+r.role+'/'+issue;
      if (rejections.has(k)) r.escalate=true;
      rejections.add(k);
    }
  }
  let until=-Infinity, ms=0;
  for (const [a,b] of spans.sort((a,b)=>a[0]-b[0])) {
    if (!(a<=b)) return {rows,ms:null,invalid:true};
    ms+=Math.max(0,b-Math.max(until,a));
    until=Math.max(until,b);
  }
  return {rows,ms};
}
function validStage(x,now) {
  if (!x || !stage(x.current) || !['working','handoff','waiting','done'].includes(x.phase) || !list(x.attempts)) return false;
  const ids=new Set(), dispatches=new Set();
  let last=-Infinity, integrated=false;
  for (const a of x.attempts) {
    if (!record(a) || !code(a.id) || ids.has(a.id) || !stage(a.stage) || !list(a.inputs) ||
        !a.inputs.every(i=>typeof i==='string' && /^[a-z0-9][a-z0-9-]{0,40}\/[A-Z]{1,6}-\d{1,4}\/[A-Za-z0-9-]{1,64}\/[1-9]\d{0,15}$/.test(i)) ||
        new Set(a.inputs).size!==a.inputs.length || !(time(a.reservedAt,now)>=last)) return false;
    ids.add(a.id);
    if (a.stage==='integration') integrated=true;
    if (integrated && (x.current!=='integration'||a.stage!=='integration')) return false;
    if (a.state==='settled'||a.state==='active') {
      if (typeof a.dispatch!=='string'|| !/^ctx_[0-9a-f]{1,64}$/.test(a.dispatch) || dispatches.has(a.dispatch) ||
          !(time(a.startedAt,now)>=time(a.reservedAt,now))) return false;
      dispatches.add(a.dispatch);
    } else if (a.dispatch || a.startedAt) return false;
    if (a.state==='settled'||a.state==='not_started') {
      last=time(a.endedAt,now);
      if (!(last>=time(a.startedAt??a.reservedAt,now)) ||
        (a.state==='settled' ? !['worker_done','confirmed_exit'].includes(a.evidence) || !['accepted','failed','pending','cancelled'].includes(a.result) : a.evidence!=='unissued')) return false;
    } else {
      if (!['reserved','active'].includes(a.state) || a.stage!==x.current || a.endedAt || a.result) return false;
      last=Infinity;
    }
  }
  const prior=x.attempts.filter(a=>a.stage==='isolated').at(-1);
  return x.current==='isolated' || (prior?.state==='settled' && prior.result==='accepted');
}
function outputMap(items,now) {
  const map=new Map();
  if (items===null) return null;
  for (const x of items||[]) {
    if (!code(x.output)) return null;
    const prev=map.get(x.output);
    const ok=round(x.version) && hash(x.sha256) && ['provided','withdrawn'].includes(x.state) &&
      Number.isFinite(time(x.at,now)) && prev!==null && (!prev || (x.version>prev.version && time(x.at,now)>=time(prev.at,now)));
    map.set(x.output,ok?x:null);
  }
  return map;
}
function dispatch(t,x,workers,ctxs,unique) {
  if (!x || (x.attempts.length && !workers)) return 'unknown';
  const a=x.attempts.at(-1);
  const open=ctxs.filter(w=>!w.ended);
  if (a?.state==='reserved'|| /취소/.test(t.worker||'')) return 'unknown';
  if (a?.state==='active') {
    const w=workers?.get(a.dispatch);
    if (!unique || open.length!==1 || open[0].ctx!==a.dispatch || w?.done!==false || w.disputed ||
        (w.state && !['running','active','started'].includes(w.state))) return 'unknown';
    return ({working:'active',handoff:'handoff'})[x.phase]||'unknown';
  }
  if (open.length || x.attempts.some(a=>a.state==='settled' && (!ctxs.some(w=>w.ctx===a.dispatch && w.ended) || workers?.get(a.dispatch)?.done===false))) return 'unknown';
  if (!a) return !ctxs.length && x.phase==='waiting'?'first_wait':'unknown';
  if (x.phase==='done' && a.stage===x.current && a.result==='accepted') return 'settled';
  return x.phase==='waiting'?'settled_wait':'unknown';
}
function retroState(text,waits) {
  const reasons=waits.rows.filter(x=>x.current && x.end===null && retroCodes.includes(x.reason));
  if (!text && !reasons.length) return null;
  if (waits.invalid || reasons.length>1) return 'unknown';
  if (reasons.length) return reasons[0].reason;
  if (text==='진행 중') return 'running';
  return /^끝남\s*\((?:변경 없음|[0-9a-f]{7,64})\)$/i.test(text)?'done':'unknown';
}
function projectState(s,cache,workerCtxs,failures=[]) {
  const now=Date.parse(s.generatedAt), workers=now>=cache.at && now-cache.at<=40000 && cache.data?.complete!==false ? cache.data:null;
  const entries=[], index=new Map(), counts=new Map();
  const failed=new Set(failures.map(x=>x.project));
  for (const p of s.projects) for (const t of p.tasks.concat(p.archived||[])) {
    if (t.transfer || !projectOK(p.name)||!taskOK(t.id)) continue;
    const k=key(p.name,t.id), bag=meta.get(t)||{}, ctxs=workerCtxs(t.worker);
    for (const w of ctxs) counts.set(w.ctx,1+(counts.get(w.ctx)||0));
    const x=validStage(bag.stage,now)?bag.stage:null;
    const e={t,k,bag,x,ctxs,outputs:outputMap(bag.outputs,now),links:[],back:new Set(),n:{project:p.name,task:t.id,current:x?.current??null,
      phase:x?.phase??null,conditions:[],successors:[],roots:[],cycles:[],errors:[],blockers:[],attempts:x?.attempts.map(a=>({stage:a.stage,state:a.state,result:a.state==='settled'?a.result:null}))||[]}};
    entries.push(e);
    index.set(k,index.has(k)||p.conflicts?.has(t.id)?null:e);
  }
  // Resolve both endpoints before adding any forward or reverse edge.
  const conflicts=new Set();
  for (const e of entries) {
    const {n,k,t,bag,x,ctxs}=e, errors=n.errors;
    if (!index.get(k) || failures.some(f=>f.denied && (!f.project || f.project===n.project))) errors.push('conflict');
    if (!x) errors.push('stage_unknown');
    if (failed.has(n.project)||failed.has(null)) errors.push('read_failed');
    if (!e.outputs || [...e.outputs.values()].includes(null)) errors.push('output_unknown');
    n.dispatchState=dispatch(t,x,workers,ctxs,ctxs.every(w=>counts.get(w.ctx)===1));
    if (!index.get(k) || errors.includes('read_failed')) n.dispatchState='unknown';
    const reviews=history(bag.reviews,now,true), waits=history(bag.waits,now,false);
    Object.assign(n,{reviews:reviews.rows,reviewMs:reviews.ms,waits:waits.rows,waitMs:waits.ms,retro:retroState(bag.retro,waits)});
    if (reviews.invalid || waits.invalid) errors.push('time_unknown');
    if (t.pendingCount || t.status==='결정 대기') n.blockers.push('decision');
    if (t.checks.some(c=>c.state!=='통과') || n.reviews.some(r=>r.current && r.verdict!=='pass')) n.blockers.push('review');
    for (const w of n.waits) if (w.current && w.end===null && !retroCodes.includes(w.reason) && !n.blockers.includes(w.reason)) n.blockers.push(w.reason);
    if (reviewStatus(t,n)==='conflict') {
      conflicts.add(k);
      index.set(k,null);
      n.errors=['conflict'];
    }
  }
  // Failed projects still have visible active rows. Use their needs only to
  // bound uncertainty, never as links. Denial may already look like conflict.
  const incompleteProviders=new Set();
  // Missing active rows may reference any provider, unlike a failed archive.
  let unscoped=failures.some(f=>f.source==='ledger');
  for (const {n,bag} of entries) {
    if (!failed.has(n.project)) continue;
    if (bag.needs===null) unscoped=true;
    for (const c of bag.needs||[]) {
      if (!projectOK(c.project)||!taskOK(c.task)) unscoped=true;
      else incompleteProviders.add(key(c.project,c.task));
    }
  }
  for (const e of entries) {
    const {n,k,bag,x}=e, errors=n.errors;
    if (!index.get(k) || errors.includes('read_failed')) continue;
    const frequencies=new Map();
    const relationKey=c=>JSON.stringify([c.project,c.task,c.stage,c.output]);
    for (const c of bag.needs||[]) {
      const k=relationKey(c);
      frequencies.set(k,(frequencies.get(k)||0)+1);
    }
    if (bag.needs===null) errors.push('needs_unknown');
    for (const c of bag.needs||[]) {
      if (!projectOK(c.project)||!taskOK(c.task)||!code(c.output)||!stage(c.stage)||!role(c.owner)||!role(c.nextOwner)) {
        errors.push('needs_unknown'); continue;
      }
      const target=key(c.project,c.task), provider=failed.has(c.project)?null:index.get(target);
      const duplicate=frequencies.get(relationKey(c))>1;
      const out=provider?.outputs?.get(c.output);
      const missing=failed.has(c.project)||failed.has(null);
      const acceptance=['version','sha256','acceptedAt'].some(k=>Object.hasOwn(c,k));
      const badAcceptance=acceptance&&(!round(c.version)||!hash(c.sha256)||!Number.isFinite(time(c.acceptedAt,now)));
      const issue=missing?'read_failed':!provider||duplicate||badAcceptance||provider.outputs===null||out===null?'target_unknown':null;
      const accepted=!issue && out?.state==='provided' && out.version===c.version && hash(c.sha256) &&
        out.sha256.toLowerCase()===c.sha256.toLowerCase() && time(c.acceptedAt,now)>=time(out.at,now);
      const row={project:c.project,task:c.task,output:c.output,stage:c.stage,owner:c.owner,nextOwner:c.nextOwner,
        accepted,provided:out?.state==='provided',withdrawn:out?.state==='withdrawn',active:!conflicts.has(target) && c.stage===n.current && x.phase!=='done',
        link:!!provider && !!index.get(k) && !duplicate && !missing && !badAcceptance,issue};
      n.conditions.push(row);
      if (issue) errors.push(issue);
      if (!row.link) continue;
      provider.n.successors.push({project:n.project,task:n.task,...pickRelation(row)});
      if (!row.active||accepted) continue;
      e.links.push(provider);
      provider.back.add(e);
    }
    if (n.dispatchState==='active'||n.dispatchState==='handoff') {
      const expected=n.conditions.filter(c=>c.active && c.accepted).map(c=>{
        const provider=index.get(key(c.project,c.task));
        return [c.project,c.task,c.output,provider.outputs.get(c.output).version].join('/');
      });
      const actual=x.attempts.at(-1).inputs;
      if (expected.length!==actual.length || expected.some(i=>!actual.includes(i)) || n.conditions.some(c=>c.active&&!c.accepted)) errors.push('input_changed');
    }
    n.errors=[...new Set(errors)];
    n.error=n.errors[0]||null;
  }
  for (const e of entries) {
    // A three-colour DFS finds back edges without expanding every path in a diamond.
    const path=[], active=new Map(), visited=new Set(), roots=new Set(), stack=[[e,0]];
    while (stack.length) {
      const frame=stack.at(-1), v=frame[0];
      if (!frame[1]) {
        active.set(v,path.length); path.push(v);
        if ((!v.links.length && v!==e) || v.n.blockers.length || v.n.errors.length) roots.add(v);
      }
      if (frame[1]===v.links.length) {
        stack.pop(); path.pop(); active.delete(v); visited.add(v); continue;
      }
      const next=v.links[frame[1]++];
      if (active.has(next)) {
        const loop=path.slice(active.get(next)).concat(next);
        e.n.cycles.push(loop.map(ref)); roots.add(next);
      } else if (!visited.has(next)) stack.push([next,0]);
    }
    e.n.roots=entries.filter(v=>roots.has(v)).map(v=>({...ref(v),blockers:v.n.blockers,unknown:!!v.n.errors.length}));
    const downstream=new Set([e]);
    let incomplete=unscoped || [...visited].some(v=>v.n.errors.some(err=>err!=='time_unknown'));
    for (const v of downstream) {
      if (incompleteProviders.has(v.k) || v.n.errors.some(err=>err!=='time_unknown')) incomplete=true;
      for (const d of v.back) downstream.add(d);
    }
    e.n.downstream=incomplete?null:downstream.size-1;
  }
  return {at:s.generatedAt,failures,nodes:entries.map(({n})=>n.errors.some(x=>x==="conflict"||x==="read_failed") ? unavailable(n) : n)};
}
const ref=e=>({project:e.n.project,task:e.n.task});
const pickRelation=({stage,output,accepted,active,owner,nextOwner})=>({stage,output,accepted,active,owner,nextOwner});
function unavailable({project,task,errors}) {
  return {project,task,errors,dispatchState:'unknown',downstream:null,conditions:[],successors:[],
    attempts:[],roots:[],cycles:[],blockers:[],reviews:[],waits:[],reviewMs:null,waitMs:null};
}
const owners={pm:'PM',worker:'구현 담당자',human:'사용자',design:'디자인',development:'개발',security:'보안'};
const stages={plan:'계획',result:'결과'}, verdicts={pass:'통과',pending:'대기',revise:'수정 요청'};
const iso=t=>t===null?null:new Date(t).toISOString();
const phrases={
  'queue-focus':['대기 순서가 바뀌자 카드가 접히고 초점이 사라졌습니다.','읽던 위치를 잃을 수 있습니다.','카드를 펼친 채 조작한 버튼으로 초점을 돌립니다.'],
  'queue-order':['늦게 도착한 이전 조회가 새 대기 순서를 덮었습니다.','잘못된 순서를 보고 작업을 선택할 수 있습니다.','가장 최근에 시작한 조회만 반영합니다.'],
  'queue-late-response':['처리가 끝난 요청이 늦은 응답으로 다시 나타났습니다.','같은 요청을 다시 보낼 수 있습니다.','응답을 받으면 최신 처리 상태를 확인합니다.'],
  'queue-partial':['이 프로젝트의 대기열을 확인하지 못했는데도 복구됐다고 알렸습니다.','요청이 처리됐다고 오해할 수 있습니다.','이 프로젝트의 대기열을 확인할 때까지 ‘확인 불가’를 유지합니다.'],
  missing:['미기록','미기록','미기록']
};
const codes=new Set(Object.keys(phrases));
const exact=(x,keys)=>record(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
function annotation(row,d) {
  const fields=['project','task','role','kind','round','verdict'];
  if (!exact(d,[...fields,'version','findings','resolved']) || d.version!==1 ||
      fields.some(k=>d[k]!==row[k]) || !list(d.findings) || !list(d.resolved) ||
      Buffer.byteLength(JSON.stringify(d))>32768 ||
      (row.verdict==='pending' && d.resolved.length) ||
      d.findings.length!==row.issues.length ||
      new Set(d.findings.map(f=>f?.issue)).size!==row.issues.length ||
      !d.findings.every(f=>exact(f,['issue','code']) && row.issues.includes(f.issue) && codes.has(f.code)) ||
      !d.resolved.every(ref=>exact(ref,['round','issue']) && round(ref.round) && typeof ref.issue==='string')) return;
  return d;
}
// No display supplier in the GET route. Tests inject synthetic codes in memory only.
function reviewStatus(t,n) {
  if (n.errors.includes('conflict')) return 'conflict';
  const raw=meta.get(t)?.reviews;
  if (n.errors.includes('read_failed') || !raw || raw.length!==n.reviews.length) return 'unknown';
  for (const {start,kind,role,current,verdict} of n.reviews) {
    if (start===null) return 'unknown';
    const match=t.checks.filter(c=>c.kind===stages[kind] && c.role===owners[role]);
    if (current && (match.length!==1 || match[0].state!==verdicts[verdict])) return 'conflict';
  }
  return 'ok';
}
function source(t,n,display) {
  const {project,task}=n, status=reviewStatus(t,n), rows=[];
  if (status!=='ok') return {project,task,status,rows};
  for (const r of n.reviews) {
    const {kind,role,round,verdict,current,issues}=r;
    const row={project,task,kind,role,round,verdict,current,start:iso(r.start),end:iso(r.end),issues,nextOwner:owners[r.nextOwner]};
    let d;
    try { d=annotation(row,display?.({...row,issues:issues.slice()})); } catch { /* omit invalid display */ }
    if (d) row.display=d;
    rows.push(row);
  }
  return {project,task,status:'ok',rows};
}
function publicTask({project,task,status,rows}) {
  const entry={project,task,status};
  if (status!=='ok') return entry;
  const links=new Map(), id=(r,n,i)=>JSON.stringify([r.kind,r.role,n,i]);
  for (const r of rows) {
    const group=rows.filter(x=>x.kind===r.kind && x.role===r.role);
    if (group.some(x=>x.round<r.round && x.end>r.start)) return {...entry,status:'unknown'};
    for (const ref of r.display?.resolved||[]) {
      const k=id(r,ref.round,ref.issue);
      if (ref.round>=r.round || links.has(k) ||
          !group.some(x=>x.round===ref.round && x.issues.includes(ref.issue)) ||
          group.some(x=>x.round>=r.round && x.issues.includes(ref.issue))) return {...entry,status:'conflict'};
      links.set(k,r.round);
    }
  }
  entry.rows=rows.map(r=>({
    kind:r.kind,role:r.role,round:r.round,verdict:r.verdict,nextOwner:r.nextOwner,
    findings:r.issues.map(issue=>{
      const code=r.display?.findings.find(f=>f.issue===issue)?.code;
      return {summary:code ? phrases[code].slice() : null,
        resolution:links.get(id(r,r.round,issue)) ?? (r.current?'open':null)};
    })
  }));
  return entry;
}
function snapshot(s,registry,failures,cache,workerCtxs,synthetic) {
  const scoped=s.projects.filter(p=>registry.get(p.name)===1 && projectOK(p.name));
  const deps=projectState({...s,projects:scoped},cache,workerCtxs,failures);
  const nodes=new Map(deps.nodes.map(n=>[key(n.project,n.task),n]));
  const sources=[];
  for (const p of s.projects) {
    if (!projectOK(p.name)) continue;
    const visible=new Set((p.doneArchived||[]).map(t=>t.id));
    for (const t of p.tasks.concat((p.archived||[]).filter(t=>visible.has(t.id)))) {
      if (!taskOK(t.id)||t.transfer) continue;
      const n=nodes.get(key(p.name,t.id));
      const item=n?source(t,n,synthetic?.display):{project:p.name,task:t.id,status:'conflict',rows:[]};
      sources.push(item);
    }
  }
  for (const n of deps.nodes) n.reviews=n.reviews.map(({issues,...r})=>({...r,issueCount:issues.length}));
  s.dependencies=deps;
  s.reviewDetails={version:1,tasks:sources.map(publicTask)};
  return sources;
}
module.exports={displayLine,attach,snapshot};
