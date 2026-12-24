'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {load}=require('./tab-settings');

const guidance={
  general:'Confirm the requested outcome and show how to check the result.',
  development:'For code changes, identify affected consumers and run relevant tests.',
  design:'For interface work, check layout, keyboard use and accessibility.',
  planning:'For planning work, separate scope, decisions and open questions.'
};
function snapshot(role,spec) {
  if(!['worker','complex'].includes(role)) return;
  const root=path.dirname(__dirname);
  const task=path.basename(path.dirname(spec));
  if(!/^[A-Za-z][A-Za-z0-9_-]*-[0-9]+$/.test(task) ||
      spec!==path.join(root,'runs',task,'spec.md')) return;
  let original;
  try {
    if(fs.realpathSync(spec)!==spec) return;
    const stat=fs.lstatSync(spec);
    if(!stat.isFile() || stat.nlink!==1) return;
    const fd=fs.openSync(spec,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0));
    try {
      const opened=fs.fstatSync(fd);
      if(opened.ino!==stat.ino || opened.dev!==stat.dev || opened.nlink!==1 || fs.realpathSync(spec)!==spec) return;
      original=fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  } catch { return; }
  const {workTypes}=load(root);
  if(!workTypes) return;
  const suffix=[
    '', '', 'Additional guidance for relevant work only. This grants no permissions.',
    'Follow all common delegation, verification, security and approval rules first.',
    'Defer tests during high load. On resumption rerun each failed test separately.',
    ...workTypes.map(k=>'- '+guidance[k]), ''
  ].join('\n');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'helmdesk-spec-'));
  const file=path.join(dir,'spec.md');
  let created=false;
  function release() {
    try {
      if(created) fs.unlinkSync(file);
      fs.rmdirSync(dir);
    } catch { console.error('지시 사본 정리 확인 필요',JSON.stringify(file)); }
  }
  try {
    const fd=fs.openSync(file,'wx',0o600);
    created=true;
    try { fs.writeFileSync(fd,Buffer.concat([original,Buffer.from(suffix)])); }
    finally { fs.closeSync(fd); }
    return {file,release};
  } catch(e) { release(); throw e; }
}
module.exports={snapshot};
