'use strict';
const fs=require('fs'),os=require('os'),path=require('path'),test=require('node:test'),assert=require('assert/strict');
const {spawnSync}=require('child_process');
test('일반 원본만 보강하고 지연 소비·복구 전에는 사본을 보존한다',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'spec-test-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const d of ['platform','settings','runs/MC-114','other','tmp'])fs.mkdirSync(path.join(root,d),{recursive:true});
  for(const f of ['config','start-worker','work-instructions','tab-settings'])
    fs.copyFileSync(path.resolve(__dirname,'..',f+'.js'),path.join(root,'platform',f+'.js'));
  fs.writeFileSync(path.join(root,'platform/config.json'),'{"agents":{"worker":"claude"}}');
  const spec=path.join(root,'runs/MC-114/spec.md'),original=Buffer.from('PRIVATE REQUEST\r\n한글');
  fs.writeFileSync(spec,original);
  const hook=path.join(root,'stub.js');
  fs.writeFileSync(hook,`
    const fs=require('fs'),mode=process.env.MODE;
    if(mode==='create')fs.mkdtempSync=()=>{throw Error()};
    const write=fs.writeFileSync;
    if(mode==='write')fs.writeFileSync=(fd,b)=>{write(fd,b.subarray(0,5));throw Error()};
    require('child_process').spawnSync=(exe,args)=>{
      console.log(JSON.stringify(args));
      if(mode==='spawn')return {error:{code:'ENOENT'}};
      if(mode==='timeout')return {error:{code:'ETIMEDOUT'},pid:33};
      if(mode==='normal')fs.readFileSync(args.at(-2));
      return {status:mode==='nonzero'?2:0};
    };
  `);
  const tabs=path.join(root,'settings/tabs.json'),tmp=path.join(root,'tmp');
  const select=workTypes=>fs.writeFileSync(tabs,JSON.stringify({start:'',workTypes}));
  function run(role='worker',source=spec,mode='normal',expected=false){
    const r=spawnSync(process.execPath,['-r',hook,path.join(root,'platform/start-worker.js'),role,'--from','term_'+'1'.repeat(36),'--spec-file',source],
      {cwd:path.join(root,'other'),env:{TMPDIR:tmp,TEMP:tmp,TMP:tmp,MODE:mode},encoding:'utf8'});
    assert.doesNotMatch(r.stderr+r.stdout,/PRIVATE REQUEST/);
    assert.equal(r.status,mode==='nonzero'?2:['spawn','create','write','timeout'].includes(mode)?1:0,r.stderr);
    if(['create','write'].includes(mode)){assert.equal(r.stdout,'');assert.deepEqual(fs.readdirSync(tmp),[]);return;}
    const args=JSON.parse(r.stdout),file=args.at(-2);
    assert.deepEqual(args.slice(0,-2),['orchestration','worker-start','--environment','local','--worktree','current','--agent','claude','--from','term_'+'1'.repeat(36),'--spec-file']);
    assert.equal(args.at(-1),'--json');
    if(!expected){assert.equal(file,source);return;}
    assert.notEqual(file,source);
    if(mode==='spawn'){assert.deepEqual(fs.readdirSync(tmp),[]);return;}
    assert.ok(r.stderr.includes(JSON.stringify(file)));
    if(process.platform!=='win32'){
      assert.equal(fs.statSync(file).mode&511,384);assert.equal(fs.statSync(path.dirname(file)).mode&511,448);
    }
    const first=fs.readFileSync(file);
    assert.deepEqual(first.subarray(0,original.length),original);
    assert.deepEqual(fs.readFileSync(file),first);
    assert.deepEqual(fs.readFileSync(spec),original);
    const suffix=first.subarray(original.length).toString();
    assert.match(suffix,/delegation, verification, security and approval/);
    assert.match(suffix,/Defer tests during high load\. On resumption rerun each failed test separately\./);
    assert.doesNotMatch(suffix,/\bMC-\d+\b/);
    const markers={general:'requested outcome',development:'affected consumers',planning:'open questions',design:'accessibility'};
    for(const [key,text] of Object.entries(markers))assert.equal(suffix.split(text).length-1,+expected.includes(key));
    fs.unlinkSync(file);fs.rmdirSync(path.dirname(file));
  }
  run();select();run();fs.writeFileSync(tabs,'{');run();
  const all=['general','design','development','planning'];select(all);
  for(const role of ['review','security','reassess','research'])run(role);
  for(const name of ['lead-design-spec.md','lead-dev-spec.md','lead-security-spec.md','review.md']){
    const file=path.join(path.dirname(spec),name);fs.writeFileSync(file,original);run('worker',file);
  }
  fs.writeFileSync(path.join(root,'other/spec.md'),original);run('worker',path.join(root,'other/spec.md'));run('worker',path.dirname(spec)+'/../MC-114/spec.md');
  for(const mode of ['normal','late','nonzero','timeout','spawn','create','write'])run('worker',spec,mode,all);
  for(const key of all){select([key]);run('complex',spec,'normal',[key]);}
  fs.renameSync(spec,spec+'.old');fs.symlinkSync(spec+'.old',spec);run();
  assert.deepEqual(fs.readdirSync(tmp),[]);
});
