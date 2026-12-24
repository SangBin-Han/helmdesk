'use strict';
// ---- 배포 확인 (AP-33, D155): 머지된 PR이 개발·운영 서버에 배포됐는지 gh로 읽기만 해서 판정한다 ----
// 판정: PR 머지 커밋 M이 배포 workflow의 성공 실행 커밋에 들어 있으면 배포됨이다.
//   개발: 개발 배포 workflow의 마지막 성공 실행 커밋 H에 대해 M ⊂ H.
//   운영: (1) M ⊂ 운영 브랜치(main/master) 끝 커밋, (2) M ⊂ R ⊂ 운영 브랜치인 성공 운영 배포 실행 R이 있다.
//         R ⊂ 운영 브랜치 조건은 머지 없이 닫은 릴리스 PR에서 돈 실행을 빼려는 것이다.
// 포함 여부는 "H에서 닿는 커밋 목록(since 이후)"을 저장소·커밋마다 한 번 읽어서 본다. 목록이 잘렸으면 compare API로 본다.
// gh 호출: 한 주기(TTL)에 최대 CALL_CAP회. 넘으면 남은 일은 다음 주기로 미룬다. 결과가 바뀌지 않는 것(커밋 쌍의 포함 여부)은 영구 캐시한다.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DAY = 86400000;
const PROD_WF = /(^|\/)(deploy_ecs|deploy_production_server|deploy_prod[a-z_]*)\.ya?ml$/i;
const DEV_WF = /(^|\/)(setup_web_server|update_web_server|deploy_dev_server|deploy_dev[a-z_]*)\.ya?ml$/i;

module.exports = function createDeploy({ GH, ROOT, enabled, version }) {
  const TTL = Number(process.env.DEPLOY_TTL_MS || 15 * 60000);
  const CALL_CAP = Number(process.env.DEPLOY_CALL_CAP || 150);
  const DAYS = Number(process.env.DEPLOY_DAYS || 14);
  const MAX_PRS = 300;
  const MARKS = path.join(ROOT, 'reports', '.deploy-marks.json');
  const CACHE = path.join(ROOT, 'reports', '.deploy-cache.json');

  const st = { at: 0, fetchedAt: null, busy: false, error: '', calls: 0, cycleCalls: 0, deferred: false, truncated: false, total: 0 };
  const prs = new Map();      // 소문자 url → { full, repo, number, url, title, state, base, head, headOid, merge, mergedAt, authored }
  const repos = new Map();    // full → { at, wfAt, dev:[id], prod:[id], any, prodBranch, prodHead, devRuns, prodRuns, runsAt }
  const lists = new Map();    // `${full}|${sha}|${since}` → { set:Set, truncated }
  let contains = {};          // `${full}|${a}|${b}` → true/false (영구)
  let finals = {};            // url → { dev, prod } 다시 조회하지 않는 판정
  const results = new Map();  // url → { dev:{s,at}, prod:{s,at} }
  let ledger = [];            // [{ url, project, task, status }]

  const current = () => !!version && enabled?.()===true;
  const denied = [409,{error:'현재 설정에서는 배포 확인을 사용할 수 없습니다.'}];
  if (current()) try {
    const c = JSON.parse(fs.readFileSync(CACHE,'utf8'));
    if (c.version===version && current()) { contains = c.contains || {}; finals = c.finals || {}; }
  } catch { /* 처음이다. */ }
  function saveCache() {
    try {
      const keys = Object.keys(contains);
      if (keys.length > 20000) keys.slice(0, keys.length - 20000).forEach(k => delete contains[k]);
      const tmp = `${CACHE}.${require('crypto').randomUUID()}.tmp`;
      if (!current()) return;
      fs.mkdirSync(path.dirname(CACHE), { recursive: true });
      if (!current()) return;
      fs.writeFileSync(tmp, JSON.stringify({ version, contains, finals }), {flag:'wx'});
      if (!current()) { fs.unlinkSync(tmp); return; }
      fs.renameSync(tmp, CACHE);
    } catch (e) { console.error('배포 확인 캐시 저장 실패:', e.message); }
  }
  function marks() { try { return JSON.parse(fs.readFileSync(MARKS, 'utf8')) || {}; } catch { return {}; } }

  // gh를 부르고 표준 출력을 돌려준다. 한 주기의 상한을 넘으면 부르지 않는다.
  class Budget extends Error {}
  function gh(args) {
    // enabled(): 연동 설정(AP-37). 실행 중에 코드 저장소를 "없음"으로 바꾸면 진행 중이던 주기도 다음 호출에서 멈춘다.
    if (st.cycleCalls >= CALL_CAP || !current()) throw new Budget();
    st.cycleCalls++; st.calls++;
    return new Promise(resolve => {
      let out = '', err = '', p;
      try { p = spawn(GH, args, { windowsHide: true, shell: false }); } catch (e) { return resolve({ error: e.message }); }
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { err += d; });
      const timer = setTimeout(() => { p.kill(); resolve({ error: 'gh 응답 시간 초과' }); }, 30000);
      p.on('error', e => { clearTimeout(timer); resolve({ error: e.message }); });
      p.on('close', code => { clearTimeout(timer); resolve(code === 0 ? { out } : { out, error: (err.trim().split(/\r?\n/)[0] || `gh 종료 코드 ${code}`).slice(0, 200), notFound: /HTTP 404/.test(err) }); });
    }).then(result=>{ if (!current()) throw new Budget(); return result; });
  }
  async function graphql(query, vars = {}) {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [k, v] of Object.entries(vars)) args.push('-f', `${k}=${v}`);
    const r = await gh(args);
    let j = null;
    try { j = JSON.parse(r.out || ''); } catch { /* 아래에서 오류로 처리한다. */ }
    // 없어진 저장소가 섞이면 gh는 실패 코드로 끝나지만 나머지 결과(data)는 준다. 그 결과를 쓴다.
    if (!j) throw new Error(r.error || 'GraphQL 결과를 읽지 못했습니다.');
    if (!j.data) throw new Error(((j.errors || [])[0] || {}).message || 'GraphQL 결과 없음');
    return j.data;
  }
  const PR_FIELDS = 'number title url state baseRefName headRefName headRefOid mergedAt mergeCommit{oid} repository{name nameWithOwner}';
  function keepPr(n, authored) {
    if (!n || !n.repository || !/^https:\/\/github\.com\//.test(n.url || '')) return;
    const old = prs.get(n.url.toLowerCase());
    prs.set(n.url.toLowerCase(), {
      full: n.repository.nameWithOwner, repo: n.repository.name, number: n.number, url: n.url, title: String(n.title || '').slice(0, 200),
      state: n.state || (n.mergedAt ? 'MERGED' : ''), base: n.baseRefName || '', head: n.headRefName || '', headOid: n.headRefOid || '',
      merge: (n.mergeCommit && n.mergeCommit.oid) || '', mergedAt: n.mergedAt || '', authored: authored || !!(old && old.authored),
    });
  }

  // 1) 내가 작성하고 최근 DAYS일 안에 머지된 PR
  async function loadAuthored() {
    const since = new Date(Date.now() - DAYS * DAY).toISOString().slice(0, 10);
    const q = `is:pr is:merged author:@me merged:>=${since} sort:created-desc`;
    const Q = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${PR_FIELDS}}}}}`;
    let after = '', n = 0, more = false;
    do {
      const d = await graphql(Q, after ? { q, after } : { q });
      st.total = d.search.issueCount || 0;
      for (const x of d.search.nodes || []) { keepPr(x, true); n++; }
      more = !!(d.search.pageInfo && d.search.pageInfo.hasNextPage);
      after = more ? d.search.pageInfo.endCursor : '';
    } while (more && n < MAX_PRS);
    st.truncated = more;
  }

  // 2) 장부에 적힌 PR 중 아직 모르는 것, 열린 PR(머지됐는지 다시 본다). GraphQL 한 번에 40건.
  async function loadLedger() {
    const want = ledger.map(x => x.url).filter(u => { const p = prs.get(u.toLowerCase()); return !p || p.state === 'OPEN' || !p.state; });
    for (let i = 0; i < want.length; i += 40) {
      const part = want.slice(i, i + 40);
      const body = part.map((u, j) => {
        const m = u.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
        return m ? `p${j}: repository(owner:${JSON.stringify(m[1])},name:${JSON.stringify(m[2])}){pullRequest(number:${m[3]}){${PR_FIELDS}}}` : '';
      }).filter(Boolean).join(' ');
      if (!body) continue;
      let d;
      try { d = await graphql(`query{${body}}`); } catch (e) { if (e instanceof Budget) throw e; continue; } // 없어진 저장소가 섞이면 그 묶음은 건너뛴다.
      for (const v of Object.values(d)) if (v && v.pullRequest) keepPr(v.pullRequest, false);
    }
  }

  // 3) 저장소의 운영 브랜치와 끝 커밋. GraphQL 한 번에 40개 저장소.
  async function loadHeads(fulls) {
    for (let i = 0; i < fulls.length; i += 40) {
      const part = fulls.slice(i, i + 40);
      const body = part.map((f, j) => { const [o, n] = f.split('/'); return `r${j}: repository(owner:${JSON.stringify(o)},name:${JSON.stringify(n)}){main: ref(qualifiedName:"refs/heads/main"){target{oid}} master: ref(qualifiedName:"refs/heads/master"){target{oid}}}`; }).join(' ');
      const d = await graphql(`query{${body}}`);
      part.forEach((f, j) => {
        const r = d[`r${j}`] || {};
        const rp = repoOf(f);
        if (r.main) { rp.prodBranch = 'main'; rp.prodHead = r.main.target.oid; }
        else if (r.master) { rp.prodBranch = 'master'; rp.prodHead = r.master.target.oid; }
        else { rp.prodBranch = ''; rp.prodHead = ''; }
      });
    }
  }
  function repoOf(full) { if (!repos.has(full)) repos.set(full, { wfAt: 0, dev: [], prod: [], any: false, prodBranch: '', prodHead: '', devRuns: [], prodRuns: [], runsAt: 0 }); return repos.get(full); }

  async function loadWorkflows(full) {
    const rp = repoOf(full);
    if (rp.wfAt && Date.now() - rp.wfAt < DAY) return;
    const r = await gh(['api', `repos/${full}/actions/workflows?per_page=100`, '--jq', '.workflows[]|select(.state=="active")|[.id,.path]|@tsv']);
    if (r.error && !r.notFound) throw new Error(r.error);
    const rows = (r.out || '').split(/\r?\n/).filter(Boolean).map(l => l.split('\t'));
    rp.any = rows.some(([, p]) => /^\.github\/workflows\//.test(p));
    rp.prod = rows.filter(([, p]) => PROD_WF.test(p)).map(([id]) => id);
    rp.dev = rows.filter(([, p]) => DEV_WF.test(p)).map(([id]) => id);
    rp.wfAt = Date.now();
  }
  // 저장소의 최근 성공 실행 100건을 한 번에 읽고 workflow로 나눈다. 필요할 때만, 주기마다 한 번 읽는다.
  // 시각은 run_started_at이다. updated_at은 오래된 실행도 나중에 바뀐다(예: 7월 실행의 updated_at이 12-09로 바뀐 경우가 있었다, AP-54).
  async function ensureRuns(full, rp) {
    if (rp.runsAt && Date.now() - rp.runsAt < TTL - 60000) return;
    const r = await gh(['api', `repos/${full}/actions/runs?status=success&per_page=100`, '--jq', '.workflow_runs[]|[.workflow_id,.head_sha,(.run_started_at // .created_at)]|@tsv']);
    if (r.error) throw new Error(r.error);
    const rows = (r.out || '').split(/\r?\n/).filter(Boolean).map(l => { const [id, sha, at] = l.split('\t'); return { id, sha, at }; });
    const pick = ids => rows.filter(x => ids.includes(x.id)).sort((a, b) => b.at.localeCompare(a.at));
    rp.devRuns = pick(rp.dev); rp.prodRuns = pick(rp.prod); rp.runsAt = Date.now();
  }

  // a가 b의 조상(또는 같음)인가. since는 이 저장소에서 보는 가장 오래된 머지 시각보다 이틀 앞이다.
  async function within(full, a, b, since) {
    if (!a || !b) return false;
    if (a === b) return true;
    const ck = `${full}|${a}|${b}`;
    if (ck in contains) return contains[ck];
    const lk = `${full}|${b}|${since}`;
    let L = lists.get(lk);
    if (!L) {
      const set = new Set(); let truncated = false;
      for (let page = 1; page <= 3; page++) {
        const r = await gh(['api', `repos/${full}/commits?sha=${b}&since=${since}&per_page=100&page=${page}`, '--jq', '.[].sha']);
        if (r.error) throw new Error(r.error);
        const shas = (r.out || '').split(/\r?\n/).filter(Boolean);
        shas.forEach(x => set.add(x));
        if (shas.length < 100) break;
        if (page === 3) truncated = true;
      }
      L = { set, truncated };
      lists.set(lk, L);
      if (lists.size > 500) lists.delete(lists.keys().next().value);
    }
    if (L.set.has(a)) return (contains[ck] = true);
    if (!L.truncated) return false; // a가 since 뒤의 커밋이면 확실히 없다. 캐시하지 않는다(since가 바뀔 수 있다).
    const r = await gh(['api', `repos/${full}/compare/${a}...${b}?per_page=1`, '--jq', '.status']);
    if (r.error) throw new Error(r.error);
    const s = (r.out || '').trim();
    return (contains[ck] = s === 'ahead' || s === 'identical');
  }

  const isRelease = p => !!p.base && /^(main|master)$/.test(p.base) && /^(dev|develop|dev_.*|release.*)$/i.test(p.head);

  async function judge(p, rp, since) {
    const prev = finals[p.url] || {};
    const res = { dev: prev.dev || { s: 'wait' }, prod: prev.prod || { s: 'wait' } };
    const onProd = rp.prodBranch && p.base === rp.prodBranch;
    if (!rp.any) { res.dev = { s: onProd ? 'na' : 'manual' }; res.prod = { s: 'manual' }; return res; }
    // 개발
    if (!prev.dev) {
      if (onProd) res.dev = { s: 'na' };
      else if (!rp.dev.length) res.dev = { s: 'none' };
      else {
        await ensureRuns(p.full, rp);
        const H = rp.devRuns[0];
        if (!H) res.dev = { s: 'no' };
        else if (await within(p.full, p.merge, H.sha, since)) res.dev = { s: 'ok', at: H.at };
        else res.dev = { s: 'no' };
      }
    }
    // 운영
    if (!prev.prod) {
      // 운영 브랜치로 바로 들어간 PR은 머지 커밋 대신 PR head를 쓴다. 운영 배포 실행의 커밋이 PR head이기 때문이다.
      const M = onProd ? (p.headOid || p.merge) : p.merge;
      if (!rp.prodBranch) res.prod = { s: 'none' };
      else if (!(onProd || await within(p.full, p.merge, rp.prodHead, since))) res.prod = { s: 'unmerged', branch: rp.prodBranch };
      else if (!rp.prod.length) res.prod = { s: 'none', branch: rp.prodBranch };
      else {
        res.prod = { s: 'notDeployed', branch: rp.prodBranch };
        await ensureRuns(p.full, rp);
        for (const R of rp.prodRuns) {
          if (!(await within(p.full, R.sha, rp.prodHead, since))) continue; // 머지 없이 닫은 PR의 실행
          if (await within(p.full, M, R.sha, since)) res.prod = { s: 'ok', at: R.at, branch: rp.prodBranch };
          break; // 운영 브랜치에 들어간 가장 최근 성공 실행에 없으면 그보다 오래된 실행에도 없다.
        }
      }
    }
    if (res.dev.s !== 'wait' && res.dev.s !== 'no') { finals[p.url] = finals[p.url] || {}; if (res.dev.s === 'ok' || res.dev.s === 'na') finals[p.url].dev = res.dev; }
    if (res.prod.s === 'ok') { finals[p.url] = finals[p.url] || {}; finals[p.url].prod = res.prod; }
    return res;
  }

  async function refresh() {
    if (st.busy) return;
    st.busy = true; st.at = Date.now(); st.cycleCalls = 0; st.deferred = false;
    let err = '';
    try {
      await loadAuthored();
      await loadLedger();
      const ledgerUrls = new Set(ledger.map(x => x.url.toLowerCase()));
      const cutoff = Date.now() - DAYS * DAY;
      const merged = [...prs.values()].filter(p => p.state === 'MERGED' && p.merge && (ledgerUrls.has(p.url.toLowerCase()) || (p.authored && Date.parse(p.mergedAt) >= cutoff)));
      const byRepo = new Map();
      merged.forEach(p => { if (!byRepo.has(p.full)) byRepo.set(p.full, []); byRepo.get(p.full).push(p); });
      // 다 판정된 PR만 남은 저장소는 건너뛴다.
      const todo = [...byRepo.entries()].filter(([, list]) => list.some(p => !(finals[p.url] && finals[p.url].dev && finals[p.url].prod)));
      // 머지가 오래된 PR이 있는 저장소부터 본다.
      todo.sort((a, b) => a[1].reduce((m, p) => p.mergedAt < m ? p.mergedAt : m, '9') .localeCompare(b[1].reduce((m, p) => p.mergedAt < m ? p.mergedAt : m, '9')));
      await loadHeads(todo.map(([f]) => f));
      for (const [full, list] of todo) {
        const rp = repoOf(full);
        await loadWorkflows(full);
        const oldest = list.reduce((m, p) => p.mergedAt < m ? p.mergedAt : m, new Date().toISOString());
        const since = new Date(Date.parse(oldest) - 2 * DAY).toISOString().slice(0, 10) + 'T00:00:00Z';
        list.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
        for (const p of list) results.set(p.url, await judge(p, rp, since));
      }
    } catch (e) {
      if (e instanceof Budget) st.deferred = true; else err = String(e.message || e).slice(0, 200);
    } finally {
      if (!current()) { st.busy = false; return; }
      st.error = err; if (!err) st.fetchedAt = new Date().toISOString();
      st.busy = false;
      saveCache();
    }
  }

  // 페이지가 쓰는 판정. finals에 있으면 그것을, 없으면 이번 주기 결과를 준다.
  function resultOf(url, mk) {
    url = prs.has(String(url).toLowerCase()) ? prs.get(String(url).toLowerCase()).url : url;
    const p = prs.get(String(url).toLowerCase());
    if (!p || p.state !== 'MERGED') return null;
    const rp = repos.get(p.full) || {};
    const r = results.get(url) || {};
    const f = finals[url] || {};
    const m = (mk || marks())[url] || {};
    const dev = { ...(f.dev || r.dev || { s: 'wait' }) };
    const prod = { ...(f.prod || r.prod || { s: 'wait' }) };
    if (dev.s === 'manual' && m.dev) Object.assign(dev, { s: 'ok', at: m.dev, manual: true });
    if (prod.s === 'manual' && m.prod) Object.assign(prod, { s: 'ok', at: m.prod, manual: true });
    return { dev, prod, manualRepo: rp.any === false && !!rp.wfAt };
  }
  const undeployed = r => !!r && (r.dev.s === 'no' || r.dev.s === 'manual' || r.prod.s === 'unmerged' || r.prod.s === 'notDeployed' || r.prod.s === 'manual');

  return {
    // projects 순회 결과 { url, project, task, status }를 받아 다음 갱신에 쓴다.
    setLedger(list) { ledger = list; },
    badge(url) { return current() ? resultOf(url) : null; },
    view() {
      if (!current()) return null;
      if (st.at === 0 || Date.now() - st.at >= TTL) refresh().catch(e => console.error('배포 확인 실패:', e && e.message));
      const led = new Map(ledger.map(x => [x.url.toLowerCase(), x]));
      const cutoff = Date.now() - DAYS * DAY;
      const items = [];
      const mk = marks(); // 요청마다 한 번만 읽는다.
      const noWorkflow = new Set(), unknown = new Set();
      for (const p of prs.values()) {
        if (p.state !== 'MERGED') continue;
        if (!led.has(p.url.toLowerCase()) && !(p.authored && Date.parse(p.mergedAt) >= cutoff)) continue;
        const rp = repos.get(p.full);
        if (rp && rp.wfAt && !rp.any) noWorkflow.add(p.repo);
        if (rp && rp.wfAt && rp.any && !rp.dev.length && !rp.prod.length) unknown.add(p.repo);
        const r = resultOf(p.url, mk);
        if (!undeployed(r) || isRelease(p)) continue;
        const l = led.get(p.url.toLowerCase());
        items.push({ url: p.url, label: `${p.repo}#${p.number}`, full: p.full, title: p.title, base: p.base, mergedAt: p.mergedAt, ...r, ledger: l ? { project: l.project, task: l.task, status: l.status } : null });
      }
      items.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
      // 작업 카드용: 장부의 작업마다 머지된 PR의 판정. 키는 "프로젝트/작업".
      const byTask = {};
      for (const l of ledger) {
        const p = prs.get(l.url.toLowerCase());
        const r = p && resultOf(p.url, mk);
        if (!r) continue;
        (byTask[`${l.project}/${l.task}`] = byTask[`${l.project}/${l.task}`] || []).push({ url: p.url, label: `${p.repo}#${p.number}`, release: isRelease(p), ...r });
      }
      const pending = [...prs.values()].filter(p => p.state === 'MERGED' && (led.has(p.url.toLowerCase()) || (p.authored && Date.parse(p.mergedAt) >= cutoff)) && !results.has(p.url) && !(finals[p.url] && finals[p.url].dev && finals[p.url].prod)).length;
      return { fetchedAt: st.fetchedAt, loading: st.busy && !st.fetchedAt, error: st.error, deferred: st.deferred, pending, calls: st.calls, cycleCalls: st.cycleCalls, cap: CALL_CAP, ttlMin: Math.round(TTL / 60000), days: DAYS, truncated: st.truncated, total: st.total, items, byTask, noWorkflow: [...noWorkflow].sort(), unknown: [...unknown].sort() };
    },
    // "배포함" 단추. workflow가 없는 저장소의 PR만 받는다. kind는 dev 또는 prod.
    mark({ url, kind, undo }) {
      if (typeof url !== 'string' || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(url)) return [400, { error: 'PR 주소가 틀립니다.' }];
      if (kind !== 'dev' && kind !== 'prod') return [400, { error: 'kind는 dev 또는 prod입니다.' }];
      if (!current()) return denied;
      const cp = prs.get(url.toLowerCase());
      if (cp) url = cp.url;
      const r = resultOf(url);
      if (!r || !r.manualRepo) return [409, { error: '배포 workflow가 없는 저장소의 머지된 PR만 표시할 수 있습니다.' }];
      const all = marks();
      all[url] = all[url] || {};
      if (undo) delete all[url][kind]; else all[url][kind] = new Date().toISOString();
      if (!Object.keys(all[url]).length) delete all[url];
      const tmp = `${MARKS}.${require('crypto').randomUUID()}.tmp`;
      if (!current()) return denied;
      fs.mkdirSync(path.dirname(MARKS), { recursive: true });
      if (!current()) return denied;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 1), {flag:'wx'});
      if (!current()) { fs.unlinkSync(tmp); return denied; }
      fs.renameSync(tmp, MARKS);
      return [200, { ok: true }];
    },
  };
};
