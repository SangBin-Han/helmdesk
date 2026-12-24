'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const order=new Intl.Collator('en',{numeric:true});
function store(root,pattern,parse,expected){
  let latest;
  function stamp(file,folder,st=fs.lstatSync(file,{bigint:true})){
    if(folder ? !st.isDirectory() : !st.isFile() || st.nlink!==1n) throw Error('unsafe decision');
    return folder ? [st.dev,st.ino,st.ctimeNs,st.mtimeNs].join('/') : st;
  }
  function same(item,stat){
    const a=item.stamp,b=stamp(item.file,false,stat);
    return a.ino===b.ino && a.dev===b.dev && a.size===b.size && a.ctimeNs===b.ctimeNs && a.mtimeNs===b.mtimeNs;
  }
  function directories(){
    const top=fs.lstatSync(root,{bigint:true});
    if(!top.isDirectory()) throw Error('unsafe root');
    const parts=[top.dev,top.ino];
    for(const dir of ['decisions','decisions/archive']){
      const folder=path.join(root,dir);
      try {parts.push(stamp(folder,true));fs.accessSync(folder,fs.constants.R_OK);}
      catch(e){if(e.code!=='ENOENT') throw e;parts.push(null);}
    }
    return parts.join('|');
  }
  // Only reuse parsed entries after this request checked the complete prior list.
  // Re-read changed, newly selected and previously shadowed duplicate entries.
  function collect(authorized){
    const key=directories(), files=[], seen=new Set(), rows=[], revisions=new Map();
    for(const dir of ['decisions','decisions/archive']){
      const folder=path.join(root,dir);
      let names;
      try {names=fs.readdirSync(folder);}
      catch(e){if(e.code==='ENOENT') continue;throw e;}
      for(const name of names.sort()){
        const id=name.slice(0,-3);
        if(!name.endsWith('.md') || !pattern.test(id)) continue;
        const file=path.join(folder,name);
        const item={file,stamp:stamp(file,false)};
        const old=authorized?.key===key && authorized.files[files.length];
        files.push(item);
        if(old?.row && !seen.has(id) && old.file===file && same(old,item.stamp)){
          item.row=old.row;
          seen.add(id);
          rows.push(item.row);
          if(authorized.revisions.has(id)) revisions.set(id,authorized.revisions.get(id));
          continue;
        }
        const d=parse(fs.readFileSync(file,'utf8'));
        if(!d || seen.has(id)) continue;
        seen.add(id);
        const revision=expected(d);
        if(revision) revisions.set(id,revision);
        item.row={...d,id,...(dir==='decisions'?{}:{archived:true})};
        rows.push(item.row);
      }
    }
    rows.sort((a,b)=>order.compare(a.id,b.id));
    const bytes=Buffer.from(JSON.stringify(rows));
    const digest=createHash('sha256').update(bytes).digest('base64url');
    return {rows,key,files,bytes,digest,revisions};
  }
  function valid(generation){
    return directories()===generation.key && generation.files.every(item=>same(item));
  }
  // Bound synchronous work between yields. Every request checks every path.
  async function readable(files){
    for(let i=0;i<files.length;i++){
      if(i && i%128===0) await new Promise(resolve=>setImmediate(resolve));
      fs.accessSync(files[i].file,fs.constants.R_OK);
    }
  }
  async function read(cache,project){
    try {
      const prior=latest;
      let authorized;
      if(cache && prior && directories()===prior.key){
        // Probe the first file while projecting. The caller checks every identity
        // synchronously before headers, and rebuilds once if that check fails.
        const first=prior.files[0];
        const probe=first && fs.promises.lstat(first.file,{bigint:true}).catch(()=>null);
        // Projection is read-only. Do not return any result until access succeeds.
        const permissions=readable(prior.files);
        let state;
        try { state=project(prior); } finally { await permissions; }
        const initial=await probe;
        if(!first || (initial && same(first,initial)))
          return {state,generation:prior,reused:true};
        authorized=prior;
      }
      latest=null;
      const generation=collect(authorized), state=project(generation);
      if(!valid(generation))
        throw Error('changed');
      if(cache && generation.files.length<=2048 && generation.bytes.length<=8*1024*1024) latest=generation;
      return {state,generation};
    } catch(e){latest=null;throw e;}
  }
  return {read,valid};
}
// Factor identical fields out of homogeneous UI rows. Never synthesize absent properties.
function table(rows){
  const base={};
  for(const [k,value] of Object.entries(rows[0]||{})){
    const json=JSON.stringify(value);
    if(rows.every(row=>Object.hasOwn(row,k) && JSON.stringify(row[k])===json)) base[k]=value;
  }
  return {base,rows:rows.map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>!Object.hasOwn(base,k))))};
}
function compact(page,known,scope,cards=false){
  const stable={projects:page.projects,doneLog:page.doneLog,cardFacts:page.cardFacts,
    reviewDetails:page.reviewDetails,closedIds:page.closedIds,nodes:page.dependencies.nodes};
  // The opt-in card view keeps the write revision and loads long backgrounds on expansion.
  if(cards){
    for(const d of page.decisions){
      const text=d.sections['배경'];
      if(text?.length>64){
        d.sections={...d.sections,배경:Array.from(text.slice(0,66)).slice(0,64).join('')+'…'};
        d.moreBackground=true;
      }
    }
    stable.decisions=page.decisions;
  }
  page.layout=createHash('sha256').update(JSON.stringify([scope,stable])).digest('base64url');
  if(known===page.layout){
    for(const key of Object.keys(stable)) delete page[key];
    delete page.dependencies.nodes;
    page.unchanged=true;
    return;
  }
  page.tables=true;
  for(const p of page.projects) p.tasks=table(p.tasks);
  for(const key of ['doneLog','cardFacts']) page[key]=table(page[key]);
  if(cards){
    // Only pack rows whose keys are an exact prefix. A missing suffix stays absent.
    const {rows}=page.cardFacts;
    const columns=rows.reduce((keys,r)=>Object.keys(r).length>keys.length?Object.keys(r):keys,[]);
    if(columns.length && rows.every(r=>Object.keys(r).every((k,i)=>k===columns[i] && r[k]!==undefined))){
      page.cardFacts.columns=columns;
      page.cardFacts.rows=rows.map(r=>Object.values(r));
    }
  }
  page.reviewDetails.tasks=table(page.reviewDetails.tasks);
  page.dependencies.nodes=table(page.dependencies.nodes);
}
module.exports={store,compact};
