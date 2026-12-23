// 쓰지 않음(AP-92, D307): 지금은 저장소를 git clone으로 공유한다. 설치 안내는 README.md와 INSTALL.md에 있다.
// 이 스크립트가 읽는 release/ 폴더는 저장소에 없으므로, 다시 쓰려면 그 파일들을 먼저 만들어야 한다. 지우지 않고 남겨 둔다.
// 팀원에게 줄 배포 zip을 만든다: node platform/release.js [--root <ai-team 폴더>] [--out <zip을 둘 폴더>]
// - git의 마지막 커밋(HEAD)에서 포함 목록의 파일만 넣는다. 커밋하지 않은 변경과 git이 관리하지 않는 파일은 넣지 않는다.
// - 장부, 결정, runs 같은 데이터는 넣지 않는다. 그래서 받은 사람이 기존 폴더에 덮어써도 데이터가 남는다.
// - platform/release-scrub.json(git에 올리지 않는 파일)이 있으면 그 치환을 적용한다. 업무 흔적을 일반 값으로 바꾸는 목록이다.
// - 개인 값이나 비밀 값이 남아 있으면 파일과 줄, 종류만 알리고 멈춘다. 값 자체는 출력하지 않는다.
// zip은 만들기만 한다. 누구에게도 보내지 않는다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { versionString, mergedTags } = require('./version-rule');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const ROOT = path.resolve(opt('--root') || path.join(__dirname, '..'));
const OUT = path.resolve(opt('--out') || path.join(ROOT, 'releases'));
const PREFIX = 'ai-team/';
if (typeof zlib.crc32 !== 'function') { console.error('멈춤: Node.js 20.15 이상이 필요합니다.'); process.exit(1); }

const fail = msg => { console.error(`멈춤: ${msg}`); process.exit(1); };
function git(...a) {
  const r = spawnSync('git', ['-C', ROOT, ...a], { encoding: 'buffer', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) fail(`git ${a[0]} 실패: ${String(r.stderr).trim()}`);
  return r.stdout;
}

// 넣는 파일: HEAD에 있는 파일 중 아래 목록에 맞는 것.
const KEEP_PREFIX = ['platform/', 'harness/stages/'];
const KEEP_EXACT = new Set([
  'harness/collector.md', 'harness/orchestrator.md', 'harness/pm.md', 'harness/worker.md',
  'start.sh', 'stop.sh', 'README.md', 'build-prompt.md', '.gitignore', 'CHANGELOG.md',
  'decisions/_template.md', 'tasks/_template.md', '.claude/launch.json',
]);
// release/ 폴더의 파일은 zip의 다른 위치로 들어간다. setup/은 처음 설치할 때만 쓰는 빈 데이터 파일이다.
// INSTALL.md, setup.ps1, setup.sh, CLAUDE.md, .claude/settings.json은 Claude Code가 실행하는 설치 안내와 스크립트다(AP-42, D168).
// CLAUDE.md와 .claude/settings.json은 이 저장소에 두면 이 PC의 세션도 읽으므로 release/에만 두고 zip 루트로 옮긴다.
// .claude/settings.json에는 설치 스크립트 실행 허용만 둔다. 규칙을 더하려면 결정을 받는다(보안 기준 5절).
const MAP_PREFIX = {
  'release/START-HERE.md': 'START-HERE.md', 'release/UPDATE.md': 'UPDATE.md', 'release/setup/': 'setup/',
  'release/INSTALL.md': 'INSTALL.md', 'release/setup.ps1': 'setup.ps1', 'release/setup.sh': 'setup.sh',
  'release/CLAUDE.md': 'CLAUDE.md', 'release/claude-settings.json': '.claude/settings.json',
};
// zip에 있으면 안 되는 데이터 경로. 포함 목록이 바뀌어도 이 검사가 데이터가 섞이는 것을 막는다.
const DATA = [/^ledger\/(?!\.gitkeep$)/, /^decisions\/(?!_template\.md$)/, /^runs\//, /^reports\//, /^requests\//, /^worktrees\//, /^conflicts\//,
  /^workspaces\//, /^handover\/(?!\.gitkeep$)/, /^projects\.md$/, /^platform\/config\.json$/, /^platform\/release-scrub\.json$/,
  /^harness\/repos\//, /^harness\/servers\//, /^harness\/orchestrator-notes\.md$/, /^releases\//, /^settings\//, /^standards\//, /^runtime\//]; // runtime: 설치 스크립트가 사본 폴더에 넣은 Node (AP-42). standards: 팀장 기준 문서와 점검 기록 (AP-40, 보안 기준 7절 4번)
// 덮어써도 되는 빈 폴더 표시 파일
const EXTRA = { 'ledger/.gitkeep': '', 'handover/.gitkeep': '' };
// git이 관리하지 않는 데모 화면. 그림은 글자 검사로 확인할 수 없으므로, 사람이 확인한 파일의 SHA-256을
// release-scrub.json의 demoSha256에 적었을 때만 넣는다. 파일이 바뀌면 다시 보고 값을 고친다.
const DEMO = 'demo/mission-control-demo.gif';

function mapPath(f) {
  if (KEEP_EXACT.has(f) || KEEP_PREFIX.some(p => f.startsWith(p))) return f;
  for (const [from, to] of Object.entries(MAP_PREFIX)) {
    if (from.endsWith('/') ? f.startsWith(from) : f === from) return to + f.slice(from.length);
  }
  return null;
}

// ---- 1. 파일 고르기 ----
const head = git('rev-parse', 'HEAD').toString().trim();
const tracked = git('ls-tree', '-r', '--name-only', '-z', 'HEAD').toString().split('\0').filter(Boolean);
const picked = tracked.map(f => [f, mapPath(f)]).filter(([, to]) => to);
if (!picked.some(([f]) => f === 'CHANGELOG.md')) fail('CHANGELOG.md가 커밋되어 있지 않습니다.');
const dirty = git('status', '--porcelain', '--', ...picked.map(([f]) => f)).toString().split(/\r?\n/).filter(Boolean);
if (dirty.length) fail(`넣을 파일에 커밋하지 않은 변경이 있습니다. 커밋한 뒤 다시 실행하세요:\n  ${dirty.map(l => l.slice(3)).join('\n  ')}`);

const files = new Map(); // zip 안 경로 → Buffer
for (const [from, to] of picked) files.set(to, git('show', `HEAD:${from}`));
for (const [p, t] of Object.entries(EXTRA)) files.set(p, Buffer.from(t));

const changelog = files.get('CHANGELOG.md').toString('utf8');
// 버전: CHANGELOG의 모든 버전 제목과 HEAD에 들어 있는 버전 태그 중 가장 높은 것(AP-108, version-rule.js). 태그를 읽지 못하면 제목만 본다.
const VERSION = versionString(changelog, mergedTags(ROOT, head));
if (!VERSION) fail('CHANGELOG.md에 "## [1.2.3] - 날짜" 형식의 버전 제목(AP-72)이 없습니다.');

// ---- 2. 치환 ----
const scrubFile = path.join(ROOT, 'platform', 'release-scrub.json');
let scrub = { replace: [], allow: [], allowTaskPrefixes: [], allowNames: [], demoSha256: '' };
if (fs.existsSync(scrubFile)) {
  // 오류 문구에 파일 내용 일부가 들어갈 수 있어 출력하지 않는다.
  try { scrub = { ...scrub, ...JSON.parse(fs.readFileSync(scrubFile, 'utf8')) }; } catch { fail('release-scrub.json이 올바른 JSON이 아닙니다.'); }
} else console.log('알림: platform/release-scrub.json이 없어 치환 없이 검사합니다.');
scrub.replace.forEach((r, i) => {
  const key = r.file;
  if (typeof r.old !== 'string' || !r.old || typeof r.new !== 'string') fail(`치환 ${i + 1}번: old와 new가 글자여야 합니다.`);
  if (!files.has(key)) fail(`치환 ${i + 1}번: zip에 ${key} 파일이 없습니다.`);
  const text = files.get(key).toString('utf8');
  const n = text.split(r.old).length - 1;
  if (n !== 1) fail(`치환 ${i + 1}번: ${key}에서 바꿀 문구가 ${n}번 나옵니다(1번이어야 합니다). 원본 문장이 바뀌었으면 release-scrub.json을 고치세요.`);
  files.set(key, Buffer.from(text.replace(r.old, () => r.new), 'utf8'));
});

// ---- 3. 검사 ----
const words = new Set();
const addWord = w => { if (w && w.length >= 4) words.add(w); };
const readNames = (dir, re) => { try { return fs.readdirSync(path.join(ROOT, dir)).map(n => (n.match(re) || [])[1]).filter(Boolean); } catch { return []; } };
// 업무 흔적: 이 PC의 프로젝트 이름, 저장소 이름, 작업 번호 앞글자
readNames('ledger', /^(.+)\.md$/).forEach(addWord);
readNames(path.join('harness', 'repos'), /^(.+)\.md$/).filter(n => n !== 'README').forEach(addWord);
const taskPrefixes = new Set();
for (const n of readNames('ledger', /^(.+\.md)$/)) {
  try { for (const m of fs.readFileSync(path.join(ROOT, 'ledger', n), 'utf8').matchAll(/^## ([A-Z]{2,4})-\d+/gm)) taskPrefixes.add(m[1]); } catch { /* 읽지 못하면 건너뛴다 */ }
}
// 일반 단어와 같은 저장소 이름(예: security)은 release-scrub.json의 allowNames에 적어 검사에서 뺀다.
for (const n of scrub.allowNames || []) words.delete(n);
const who = [];
const gname = spawnSync('git', ['-C', ROOT, 'config', 'user.name'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
if (gname.length >= 3) who.push(gname);
try { const u = os.userInfo().username; if (u.length >= 3) who.push(u); } catch { /* 없으면 건너뛴다 */ }

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STOP = [
  ['이메일 주소', /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[a-z]{2,}/i],
  ['Slack 토큰', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['GitHub 토큰', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['AWS 키', /\bAKIA[0-9A-Z]{16}\b/],
  ['API 키', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
  ['개인 키', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Slack 웹훅', /hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/]+/],
  ['Notion 토큰', /\b(?:ntn_|secret_)[A-Za-z0-9]{20,}/],
  ['Google 키', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['Bearer 토큰', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ['비밀 값 대입', /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
  ['사용자 폴더 경로', /(?:\b[A-Za-z]:|(?<![A-Za-z0-9])\/[a-z]|(?<![A-Za-z0-9.~])(?=\/Users\/))[\\/]+Users[\\/]+(?!Public\b|Shared\b|<)[A-Za-z0-9._-]+/i],
  ['홈 폴더 경로', /(?<![A-Za-z0-9.~])\/home\/(?!<)[A-Za-z0-9._-]+/],
  ['사내 IP', /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
  ['Slack 채널 id', /\bC0[A-Z0-9]{8,10}\b/],
  ['UUID(Notion id 등)', /\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/i],
];
if (who.length) STOP.push(['사용자 이름', new RegExp(who.map(esc).join('|'), 'i')]);
if (words.size) STOP.push(['프로젝트·저장소 이름', new RegExp(`(?<![A-Za-z0-9_])(?:${[...words].map(esc).join('|')})(?![A-Za-z0-9_])`, 'i')]);
// 플랫폼 자체의 작업 번호처럼 코드 주석에 남겨도 되는 앞글자는 release-scrub.json의 allowTaskPrefixes에 적는다.
for (const p of scrub.allowTaskPrefixes || []) taskPrefixes.delete(p);
if (taskPrefixes.size) STOP.push(['작업 번호', new RegExp(`\\b(?:${[...taskPrefixes].join('|')})-\\d+\\b`)]);
const WARN = [
  ['설치 경로 D:\\workspace\\ai-team', /[Dd]:[\\/]+workspace[\\/]+ai-team|\/d\/workspace\/ai-team/],
];
// 너무 짧은 허용 문구는 그 줄의 다른 검사까지 끌 수 있어 6자 이상만 쓴다.
const allow = (scrub.allow || []).filter(s => typeof s === 'string' && s.length >= 6);
const allowNote = [allow.length && `허용 문구 ${allow.length}개`, (scrub.allowNames || []).length && `허용 이름 ${scrub.allowNames.length}개`, (scrub.allowTaskPrefixes || []).length && `허용 작업 번호 앞글자 ${scrub.allowTaskPrefixes.length}개`].filter(Boolean);
if (allowNote.length) console.log(`알림: release-scrub.json의 검사 예외를 적용합니다(${allowNote.join(', ')}).`);

const stops = [], warns = {};
for (const p of [...files.keys()].sort()) {
  if (DATA.some(re => re.test(p))) stops.push(`${p}: 데이터 경로`);
  const text = files.get(p).toString('utf8');
  text.split(/\r?\n/).forEach((line, i) => {
    let l = line; for (const a of allow) l = l.split(a).join(' ');
    for (const [kind, re] of STOP) if (re.test(l)) stops.push(`${p}:${i + 1}: ${kind}`);
    for (const [kind, re] of WARN) if (re.test(l)) (warns[kind] = warns[kind] || new Set()).add(p);
  });
}
for (const [kind, set] of Object.entries(warns)) console.log(`경고: ${kind}이(가) ${set.size}개 파일에 있습니다 (${[...set].slice(0, 6).join(', ')}${set.size > 6 ? ' 등' : ''}).`);
if (stops.length) fail(`개인 값이나 비밀 값이 남아 있습니다. 값은 출력하지 않습니다.\n  ${stops.join('\n  ')}\n원본을 고치거나 platform/release-scrub.json에 치환을 더한 뒤 다시 실행하세요.`);

// ---- 4. zip 만들기 ----
const demoPath = path.join(ROOT, DEMO);
if (fs.existsSync(demoPath)) {
  const buf = fs.readFileSync(demoPath);
  const sum = crypto.createHash('sha256').update(buf).digest('hex');
  if (scrub.demoSha256 && sum === scrub.demoSha256) files.set(DEMO, buf);
  else console.log(`경고: ${DEMO}을 넣지 않았습니다. 화면을 확인한 뒤 release-scrub.json의 demoSha256에 ${sum}을 적으면 넣습니다.`);
}
files.set('VERSION.json', Buffer.from(JSON.stringify({ version: VERSION, commit: head, date: new Date().toISOString() }, null, 2) + '\n'));

fs.mkdirSync(OUT, { recursive: true });
const zipPath = path.join(OUT, `ai-team-${VERSION}.zip`);
if (fs.existsSync(zipPath)) fail(`${zipPath}이 이미 있습니다. CHANGELOG.md에 새 버전을 더하거나 이 파일을 지운 뒤 다시 실행하세요.`);
const entries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, b]) => [PREFIX + p, b]);
const zipBuf = makeZip(entries);
const bad = checkZip(zipBuf, entries);
if (bad) fail(`만든 zip을 다시 읽어 보니 내용이 다릅니다: ${bad}`);
fs.writeFileSync(zipPath, zipBuf);
console.log(`만들었습니다: ${zipPath}`);
console.log(`버전 ${VERSION}, 커밋 ${head.slice(0, 7)}, 파일 ${files.size}개 (다시 읽어 확인함)`);
for (const p of [...files.keys()].sort()) console.log(`  ${p}`);

// 외부 패키지 없이 zip을 만든다. 파일 이름은 UTF-8로 적는다.
function makeZip(entries) {
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(0x0314, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(time, 12); cen.writeUInt16LE(date, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(((name.endsWith('.sh') ? 0o100755 : 0o100644) << 16) >>> 0, 38); // macOS·Linux에서 start.sh의 실행 권한을 지킨다.
    cen.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, comp); central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cdir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdir, end]);
}

// 만든 zip을 중앙 목록부터 다시 읽어, 항목 수와 이름, 압축을 푼 내용, CRC가 원본과 같은지 확인한다.
function checkZip(buf, entries) {
  const endAt = buf.length - 22;
  if (buf.readUInt32LE(endAt) !== 0x06054b50) return '끝 레코드 없음';
  const count = buf.readUInt16LE(endAt + 10);
  if (count !== entries.length) return `항목 수 ${count} / ${entries.length}`;
  let p = buf.readUInt32LE(endAt + 16);
  for (const [name, data] of entries) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return `${name}: 중앙 목록 오류`;
    const crc = buf.readUInt32LE(p + 16), clen = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30), klen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nlen) !== name) return `${name}: 이름이 다름`;
    if (buf.readUInt32LE(off) !== 0x04034b50) return `${name}: 파일 머리 오류`;
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const out = zlib.inflateRawSync(buf.subarray(start, start + clen));
    if (!out.equals(data) || zlib.crc32(out) !== crc) return `${name}: 내용이 다름`;
    p += 46 + nlen + elen + klen;
  }
  return '';
}
