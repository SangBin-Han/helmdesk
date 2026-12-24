'use strict';
// GitHub 연결 (AP-37). gh CLI로 읽기만 한다. 머지하거나 댓글을 쓰지 않는다.
// 코드 저장소 연결이 서버에 주는 함수: prState(url), myOpenPrs(max). 레지스트리의 FEATURES.needs가 이 이름을 본다.
// deployCheck: 배포 확인(platform/deploy.js, AP-33)은 GitHub Actions를 gh로 읽는다. 그 코드는 deploy.js에 있고 이 연결의 gh 경로(GH)를 쓴다.
//   이 표시가 없는 코드 저장소 연결을 고르면 배포 확인이 꺼진다.
const { spawn } = require('child_process');

const GH = process.env.GH_EXE || 'gh';
const MYPR_QUERY = 'query($q:String!,$after:String){viewer{login} search(query:$q,type:ISSUE,first:100,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number title url createdAt isDraft reviewDecision repository{nameWithOwner name}}}}}';

function ghJson(args) {
  return new Promise(resolve => {
    let out = '', err = '';
    let p;
    try { p = spawn(GH, args, { windowsHide: true, shell: false }); } catch (e) { return resolve({ error: e.message }); }
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { p.kill(); resolve({ error: 'gh 응답 시간 초과' }); }, 30000);
    p.on('error', e => { clearTimeout(timer); resolve({ error: e.message }); });
    p.on('close', code => {
      clearTimeout(timer);
      try { resolve({ data: JSON.parse(out) }); } catch { resolve({ error: (err.trim().split(/\r?\n/)[0] || `gh 종료 코드 ${code}`).slice(0, 200) }); }
    });
  });
}

// PR 하나의 상태. 읽지 못하면 null.
function prState(url) {
  return new Promise(resolve => {
    let out = '';
    let p;
    try { p = spawn(GH, ['pr', 'view', url, '--json', 'state,reviewDecision,title,baseRefName,headRefName'], { windowsHide: true, shell: false }); } catch { return resolve(null); }
    p.stdout.on('data', d => { out += d; });
    const timer = setTimeout(() => { p.kill(); resolve(null); }, 20000);
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => {
      clearTimeout(timer);
      let r = null;
      try { r = JSON.parse(out); } catch { return resolve(null); }
      resolve({ state: r.state || 'UNKNOWN', review: r.reviewDecision || '', title: String(r.title || '').slice(0, 200), base: r.baseRefName || '', head: r.headRefName || '' });
    });
  });
}

// gh 계정이 작성자인 열린 PR. GraphQL 검색 한 번(100건마다 한 번)으로 읽는다.
// 결과: { items, total, login, truncated, calls } 또는 { error, calls }.
async function myOpenPrs(max, current) {
  const items = [];
  let after = null, total = 0, more = false, login = '', calls = 0;
  do {
    const args = ['api', 'graphql', '-f', `query=${MYPR_QUERY}`, '-f', 'q=is:pr is:open author:@me archived:false sort:created-asc'];
    if (after) args.push('-f', `after=${after}`);
    if (!current()) return {calls};
    calls++;
    const r = await ghJson(args);
    if (!current()) return {calls};
    const d = r.data && r.data.data;
    if (!d || !d.search) return { calls, error: r.error || ((r.data && r.data.errors && r.data.errors[0] && r.data.errors[0].message) || 'gh 결과를 읽지 못했습니다.').slice(0, 200) };
    login = (d.viewer && d.viewer.login) || '';
    total = d.search.issueCount || 0;
    for (const n of d.search.nodes || []) {
      if (!n || !n.repository || !/^https:\/\/github\.com\//.test(n.url || '')) continue;
      items.push({ repo: n.repository.name, full: n.repository.nameWithOwner, number: n.number, title: String(n.title || '').slice(0, 200), url: n.url, createdAt: n.createdAt || '', draft: !!n.isDraft, review: n.reviewDecision || '' });
    }
    more = !!(d.search.pageInfo && d.search.pageInfo.hasNextPage);
    after = more ? d.search.pageInfo.endCursor : null;
  } while (more && items.length < max);
  return { items, total, login, truncated: more, calls };
}

module.exports = { id: 'github', kind: 'code', name: 'GitHub', inbox: [], GH, prState, myOpenPrs, deployCheck: true };
