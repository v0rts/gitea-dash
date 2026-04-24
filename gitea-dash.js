#!/usr/bin/env node
/**
 * gitea-dash.js — Gitea CI dashboard
 * Usage: node gitea-dash.js
 * Opens on: http://localhost:4242
 *
 * Reads token from $XDG_CONFIG_HOME/tea/config.yml (same source as `tea` CLI).
 * Override with: GITEA_TOKEN=xxx node gitea-dash.js
 * Override host with: GITEA_HOST=https://gitea.example.com node gitea-dash.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ── Config ────────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '4242', 10);
const GITEA_HOST = (process.env.GITEA_HOST || 'http://localhost:3000').replace(/\/$/, '');
const GITEA_OWNERS = (process.env.GITEA_OWNER || '').split(',').map(s => s.trim()).filter(Boolean);

function readTokenFromTeaConfig() {
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const teaConfig = path.join(xdgConfig, 'tea', 'config.yml');
  try {
    const raw = fs.readFileSync(teaConfig, 'utf8');
    const lines = raw.split('\n');
    let inClaude = false;
    for (const line of lines) {
      if (/name.*claude/i.test(line)) { inClaude = true; continue; }
      if (inClaude && /^\s+token:\s+(\S+)/.test(line)) {
        return line.match(/^\s+token:\s+(\S+)/)[1];
      }
      if (inClaude && /^[a-z]/.test(line)) inClaude = false;
    }
  } catch (_) {}
  return null;
}

const GITEA_TOKEN = process.env.GITEA_TOKEN || readTokenFromTeaConfig();
if (!GITEA_TOKEN) {
  console.error('No Gitea token found. Set GITEA_TOKEN env var or ensure tea config has a claude login.');
  process.exit(1);
}

// ── SQLite Database ───────────────────────────────────────────────────────────

const DB_PATH = path.join(__dirname, 'data', 'dash.db');
let db;
try {
  const Database = require('better-sqlite3');
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      uid TEXT PRIMARY KEY,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS repo_config (
      uid TEXT NOT NULL,
      repo TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (uid, repo),
      FOREIGN KEY (uid) REFERENCES profiles(uid)
    );
    CREATE TABLE IF NOT EXISTS org_config (
      uid TEXT NOT NULL,
      org TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (uid, org),
      FOREIGN KEY (uid) REFERENCES profiles(uid)
    );
    CREATE TABLE IF NOT EXISTS acked_failures (
      uid TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      acked_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (uid, run_id),
      FOREIGN KEY (uid) REFERENCES profiles(uid)
    );
    CREATE TABLE IF NOT EXISTS dashboard_tabs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      name TEXT NOT NULL,
      filter_text TEXT DEFAULT '',
      status_filter TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (uid) REFERENCES profiles(uid)
    );
  `);
  console.log(`SQLite DB : ${DB_PATH}`);
} catch (e) {
  console.log(`SQLite unavailable (${e.message}) — running without profiles`);
  db = null;
}

function getOrCreateProfile(uid) {
  if (!db || !uid) return null;
  db.prepare('INSERT OR IGNORE INTO profiles (uid) VALUES (?)').run(uid);
  return uid;
}

function getEnabledRepos(uid) {
  if (!db || !uid) return null; // null = no filter, show all
  const orgConf = getOrgConfig(uid);
  const repoRows = db.prepare('SELECT repo, enabled FROM repo_config WHERE uid = ?').all(uid);
  const hasAnyConfig = Object.keys(orgConf).length > 0 || repoRows.length > 0;
  if (!hasAnyConfig) return null; // no config yet = show all

  const repoOverrides = {};
  repoRows.forEach(r => { repoOverrides[r.repo] = !!r.enabled; });

  // Return a filter function wrapped in a Set-like interface
  return {
    _orgConf: orgConf,
    _repoOverrides: repoOverrides,
    has(repoFullName) {
      const owner = repoFullName.split('/')[0];
      // Repo-level override takes priority
      if (this._repoOverrides.hasOwnProperty(repoFullName)) return this._repoOverrides[repoFullName];
      // Then org-level (default true if org not configured)
      if (this._orgConf.hasOwnProperty(owner)) return this._orgConf[owner];
      return true; // default: show
    }
  };
}

function setRepoConfig(uid, repo, enabled) {
  if (!db || !uid) return;
  db.prepare('INSERT OR REPLACE INTO repo_config (uid, repo, enabled) VALUES (?, ?, ?)').run(uid, repo, enabled ? 1 : 0);
}

function bulkSetRepoConfig(uid, configs) {
  if (!db || !uid) return;
  getOrCreateProfile(uid);
  const stmt = db.prepare('INSERT OR REPLACE INTO repo_config (uid, repo, enabled) VALUES (?, ?, ?)');
  const tx = db.transaction((items) => {
    for (const { repo, enabled } of items) {
      stmt.run(uid, repo, enabled ? 1 : 0);
    }
  });
  tx(configs);
}

function getProfileRepoConfig(uid) {
  if (!db || !uid) return [];
  return db.prepare('SELECT repo, enabled FROM repo_config WHERE uid = ?').all(uid);
}

function getOrgConfig(uid) {
  if (!db || !uid) return {};
  const rows = db.prepare('SELECT org, enabled FROM org_config WHERE uid = ?').all(uid);
  const map = {};
  rows.forEach(r => { map[r.org] = !!r.enabled; });
  return map;
}

function setOrgConfig(uid, org, enabled) {
  if (!db || !uid) return;
  getOrCreateProfile(uid);
  db.prepare('INSERT OR REPLACE INTO org_config (uid, org, enabled) VALUES (?, ?, ?)').run(uid, org, enabled ? 1 : 0);
}

function bulkSetOrgConfig(uid, configs) {
  if (!db || !uid) return;
  getOrCreateProfile(uid);
  const stmt = db.prepare('INSERT OR REPLACE INTO org_config (uid, org, enabled) VALUES (?, ?, ?)');
  const tx = db.transaction((items) => {
    for (const { org, enabled } of items) stmt.run(uid, org, enabled ? 1 : 0);
  });
  tx(configs);
}

function listProfiles() {
  if (!db) return [];
  return db.prepare('SELECT uid, created_at FROM profiles ORDER BY created_at').all();
}

function getTabs(uid) {
  if (!db || !uid) return [];
  return db.prepare('SELECT id, name, filter_text, status_filter FROM dashboard_tabs WHERE uid = ? ORDER BY created_at').all(uid);
}

function createTab(uid, name, filterText, statusFilter) {
  if (!db || !uid) return null;
  getOrCreateProfile(uid);
  const result = db.prepare('INSERT INTO dashboard_tabs (uid, name, filter_text, status_filter) VALUES (?, ?, ?, ?)').run(uid, name, filterText || '', statusFilter || '');
  return result.lastInsertRowid;
}

function deleteTab(uid, tabId) {
  if (!db || !uid) return;
  db.prepare('DELETE FROM dashboard_tabs WHERE id = ? AND uid = ?').run(tabId, uid);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  (cookieHeader || '').split(';').forEach(c => {
    const [k, ...v] = c.trim().split('=');
    if (k) cookies[k.trim()] = decodeURIComponent(v.join('='));
  });
  return cookies;
}

function getUidFromRequest(req) {
  return parseCookies(req.headers.cookie || '').dash_uid || null;
}

// ── Gitea API proxy ───────────────────────────────────────────────────────────

function giteaFetch(apiPath) {
  return new Promise((resolve, reject) => {
    const url = `${GITEA_HOST}/api/v1${apiPath}`;
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'Authorization': `token ${GITEA_TOKEN}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
      rejectUnauthorized: false,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (_) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function giteaPost(apiPath, body) {
  return new Promise((resolve, reject) => {
    const url = `${GITEA_HOST}/api/v1${apiPath}`;
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body || {});
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Authorization': `token ${GITEA_TOKEN}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      rejectUnauthorized: false,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (_) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ── Data aggregation ──────────────────────────────────────────────────────────

// Cached repo list with metadata — refreshed every 5 min
let _repoCache = null;
let _repoCacheTime = 0;
const REPO_CACHE_TTL = 12 * 60 * 60 * 1000; // 12 hours

async function discoverAllOwners() {
  const userRes = await giteaFetch('/user');
  const username = userRes.body?.login;
  const owners = new Set();
  if (username) owners.add(username);

  // Paginate orgs
  for (let page = 1; ; page++) {
    const orgsRes = await giteaFetch(`/user/orgs?limit=50&page=${page}`);
    const orgs = Array.isArray(orgsRes.body) ? orgsRes.body : [];
    orgs.forEach(org => owners.add(org.username || org.name));
    if (orgs.length < 50) break;
  }

  GITEA_OWNERS.forEach(o => owners.add(o));
  return [...owners];
}

async function fetchAllReposForOwner(owner) {
  // Try org endpoint first, then user endpoint — both paginated
  for (const endpoint of [`/orgs/${owner}/repos`, `/users/${owner}/repos`]) {
    const allRepos = [];
    for (let page = 1; ; page++) {
      const r = await giteaFetch(`${endpoint}?limit=50&page=${page}`);
      const repos = Array.isArray(r.body) ? r.body : [];
      allRepos.push(...repos);
      if (repos.length < 50) break;
    }
    if (allRepos.length > 0) return allRepos;
  }
  return [];
}

async function getAllReposWithMeta() {
  const now = Date.now();
  if (_repoCache && (now - _repoCacheTime) < REPO_CACHE_TTL) return _repoCache;

  const owners = await discoverAllOwners();
  const fetchers = owners.map(owner =>
    fetchAllReposForOwner(owner).then(repos =>
      repos.map(repo => ({
        owner: repo.owner?.login || owner,
        name: repo.name,
        fullName: repo.full_name || `${owner}/${repo.name}`,
        hasActions: repo.has_actions || false,
        description: repo.description || '',
        updatedAt: repo.updated_at || '',
        empty: repo.empty || false,
        archived: repo.archived || false,
      }))
    )
  );
  const results = await Promise.allSettled(fetchers);
  _repoCache = results
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value || []);
  _repoCacheTime = now;
  console.log(`[cache] Discovered ${_repoCache.length} repos across ${owners.length} owners`);
  return _repoCache;
}

async function getAllRepos() {
  const allRepos = await getAllReposWithMeta();
  return allRepos.map(r => ({ owner: r.owner, name: r.name }));
}

async function getOpenPRs(repos) {
  const results = await Promise.allSettled(
    repos.map(repo =>
      giteaFetch(`/repos/${repo.owner}/${repo.name}/pulls?state=open&limit=20&type=pulls`)
        .then(r => (r.body || []).map(pr => ({ ...pr, _repo: `${repo.owner}/${repo.name}` })))
    )
  );
  const prs = results
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value || [])
    .sort((a, b) => new Date(b.created_at || b.created) - new Date(a.created_at || a.created));

  // Enrich with review conversation counts (resolved/unresolved)
  await Promise.allSettled(prs.map(async (pr) => {
    const [owner, repo] = pr._repo.split('/');
    const reviewsRes = await giteaFetch(`/repos/${owner}/${repo}/pulls/${pr.number}/reviews`);
    const reviews = Array.isArray(reviewsRes.body) ? reviewsRes.body : [];
    let resolved = 0, unresolved = 0;
    const commentFetches = reviews
      .filter(r => r.comments_count > 0)
      .map(r => giteaFetch(`/repos/${owner}/${repo}/pulls/${pr.number}/reviews/${r.id}/comments`)
        .then(res => {
          const comments = Array.isArray(res.body) ? res.body : [];
          comments.forEach(c => { if (c.resolver) resolved++; else unresolved++; });
        })
      );
    await Promise.allSettled(commentFetches);
    pr._resolved = resolved;
    pr._unresolved = unresolved;
  }));

  return prs;
}

async function getMergedPRs(repos) {
  const results = await Promise.allSettled(
    repos.map(repo =>
      giteaFetch(`/repos/${repo.owner}/${repo.name}/pulls?state=closed&sort=newest&limit=50&type=pulls`)
        .then(r => (r.body || [])
          .filter(pr => pr.merged)
          .map(pr => ({
            _repo: `${repo.owner}/${repo.name}`,
            number: pr.number,
            title: pr.title || '',
            branch: pr.head?.label || pr.head?.ref || '',
            base: pr.base?.ref || 'main',
            author: pr.user?.login || '',
            mergedBy: pr.merged_by?.login || pr.user?.login || '',
            mergedAt: pr.merged_at || '',
            createdAt: pr.created_at || '',
            sha: pr.head?.sha ? pr.head.sha.slice(0, 7) : '',
            htmlUrl: pr.html_url || '',
            body: (pr.body || '').slice(0, 200),
            labels: (pr.labels || []).map(l => l.name),
          }))
        )
    )
  );
  return results
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value || [])
    .sort((a, b) => new Date(b.mergedAt || 0) - new Date(a.mergedAt || 0));
}

async function getActionRuns(repos) {
  const results = await Promise.allSettled(
    repos.map(repo =>
      giteaFetch(`/repos/${repo.owner}/${repo.name}/actions/runs?limit=20`)
        .then(r => {
          const runs = r.body?.workflow_runs || [];
          return runs.map(run => ({
            ...run,
            _repo: `${repo.owner}/${repo.name}`,
            _workflow: (run.path || '').replace(/@.*$/, '').replace(/^.*\//, '') || 'unknown',
            _displayStatus: run.status === 'completed' ? (run.conclusion || 'unknown') : (run.status || 'unknown'),
            _started: run.started_at || run.created_at || run.created,
            _completed: run.completed_at,
            _duration: (run.completed_at && run.started_at &&
              new Date(run.completed_at) > new Date(run.started_at) &&
              Math.floor((new Date(run.completed_at) - new Date(run.started_at)) / 1000) < 86400)
              ? Math.floor((new Date(run.completed_at) - new Date(run.started_at)) / 1000)
              : null,
            _commit: run.display_title || '',
            _branch: run.head_branch || '',
            _sha: run.head_sha ? run.head_sha.slice(0, 7) : '',
            _actor: run.actor?.login || run.trigger_actor?.login || '',
          }));
        })
    )
  );
  return results
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value || []);
}

async function getBranchHealth(repos, openPRs) {
  // Only check repos that have pipelines (active repos)
  const activeRepoKeys = new Set();
  // We'll populate this after we know which repos have runs — for now check all org repos
  const orgRepos = repos;

  const results = await Promise.allSettled(
    orgRepos.map(async (repo) => {
      const fullName = `${repo.owner}/${repo.name}`;

      // Fetch branches and closed PRs in parallel
      const [branchRes, closedPRRes] = await Promise.all([
        giteaFetch(`/repos/${repo.owner}/${repo.name}/branches?limit=50`),
        giteaFetch(`/repos/${repo.owner}/${repo.name}/pulls?state=closed&limit=50`),
      ]);

      const branches = Array.isArray(branchRes.body) ? branchRes.body : [];
      const closedPRs = Array.isArray(closedPRRes.body) ? closedPRRes.body : [];

      // Non-default branches
      const nonDefault = branches.filter(b => b.name !== 'main' && b.name !== 'master');
      if (nonDefault.length === 0) return null;

      // Open PR branch names for this repo
      const openPRBranches = new Set(
        openPRs.filter(pr => pr._repo === fullName).map(pr => pr.head?.ref || pr.head?.label)
      );

      // Merged PR branch names
      const mergedBranches = new Set(
        closedPRs.filter(pr => pr.merged).map(pr => pr.head?.label || pr.head?.ref)
      );

      const branchDetails = nonDefault.map(b => {
        const hasOpenPR = openPRBranches.has(b.name);
        const wasMerged = mergedBranches.has(b.name);
        const lastCommit = b.commit?.timestamp || b.commit?.created || null;
        const ageDays = lastCommit ? Math.floor((Date.now() - new Date(lastCommit)) / 86400000) : null;

        let status = 'active'; // has open PR
        if (wasMerged) status = 'stale-merged'; // merged but branch still exists
        else if (!hasOpenPR) status = 'orphan'; // no PR at all

        return {
          name: b.name,
          status,
          hasOpenPR,
          wasMerged,
          lastCommit,
          ageDays,
        };
      });

      const orphans = branchDetails.filter(b => b.status === 'orphan');
      const staleMerged = branchDetails.filter(b => b.status === 'stale-merged');
      const active = branchDetails.filter(b => b.status === 'active');

      return {
        repo: fullName,
        totalBranches: branches.length,
        nonDefaultCount: nonDefault.length,
        orphans,
        staleMerged,
        active,
        issues: orphans.length + staleMerged.length,
      };
    })
  );

  return results
    .filter(r => r.status === 'fulfilled' && r.value != null)
    .map(r => r.value)
    .sort((a, b) => b.issues - a.issues || b.nonDefaultCount - a.nonDefaultCount);
}

// ── SonarQube integration ─────────────────────────────────────────────────────

const SONAR_HOST = (process.env.SONAR_HOST || '').replace(/\/$/, '');
const SONAR_TOKEN = process.env.SONAR_TOKEN || '';
const SONAR_AUTH = SONAR_TOKEN ? Buffer.from(SONAR_TOKEN + ':').toString('base64') : '';

let _sonarCache = {};
let _sonarCacheTime = 0;
const SONAR_CACHE_TTL = 10 * 60 * 1000; // 10 min

function sonarFetch(apiPath) {
  return new Promise((resolve, reject) => {
    const url = `${SONAR_HOST}${apiPath}`;
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'Authorization': `Basic ${SONAR_AUTH}`,
        'Accept': 'application/json',
      },
      rejectUnauthorized: false,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (_) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', () => resolve({ status: 0, body: null }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ status: 0, body: null }); });
    req.end();
  });
}

// Try common project key patterns for a repo name
function sonarKeyVariants(repoName) {
  return [
    repoName.toUpperCase(),
    repoName,
    repoName.toLowerCase(),
  ];
}

async function getSonarQualityGates(repos) {
  if (!SONAR_HOST || !SONAR_TOKEN) return {};
  const now = Date.now();
  if (Object.keys(_sonarCache).length > 0 && (now - _sonarCacheTime) < SONAR_CACHE_TTL) return _sonarCache;

  const results = {};
  // Known keys + try repo names
  const keysToTry = new Map();
  repos.forEach(r => {
    sonarKeyVariants(r.name).forEach(k => keysToTry.set(k, r.name));
  });

  const fetches = [...keysToTry.entries()].map(async ([key, repoName]) => {
    // Skip if we already found this repo
    if (results[repoName]) return;
    const res = await sonarFetch(`/api/qualitygates/project_status?projectKey=${encodeURIComponent(key)}`);
    if (res.status === 200 && res.body?.projectStatus) {
      results[repoName] = {
        status: res.body.projectStatus.status,
        projectKey: key,
      };
    }
  });

  await Promise.allSettled(fetches);
  _sonarCache = results;
  _sonarCacheTime = now;
  return results;
}

async function getRunners() {
  try {
    const res = await giteaFetch('/admin/actions/runners');
    const runners = res.body?.runners || [];
    return runners.map(r => ({
      id: r.id,
      name: r.name,
      status: r.status || 'unknown',
      busy: r.busy || false,
      labels: (r.labels || []).map(l => l.name),
    }));
  } catch (_) {
    return [];
  }
}

async function buildPayload(uid) {
  let repos = await getAllRepos();
  // Filter repos by profile config
  const enabledSet = getEnabledRepos(uid);
  if (enabledSet) {
    repos = repos.filter(r => enabledSet.has(`${r.owner}/${r.name}`));
  }
  const allReposMeta = await getAllReposWithMeta();
  const [prs, allRuns, runners, sonarGates, mergedPRs] = await Promise.all([
    getOpenPRs(repos),
    getActionRuns(repos),
    getRunners(),
    getSonarQualityGates(allReposMeta),
    getMergedPRs(repos),
  ]);

  const running = allRuns
    .filter(r => r.status === 'running' || r.status === 'waiting' || r.status === 'queued')
    .sort((a, b) => new Date(b._started || 0) - new Date(a._started || 0));

  // Recently completed (< 5 min ago) — so you can see builds that just finished
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  const recentlyCompleted = allRuns
    .filter(r => r.status === 'completed' && r._completed && new Date(r._completed) > fiveMinAgo)
    .sort((a, b) => new Date(b._completed || 0) - new Date(a._completed || 0));

  // Last 10 runs per pipeline key
  const pipelineMap = {};
  for (const run of allRuns) {
    const key = `${run._repo}::${run._workflow}`;
    if (!pipelineMap[key]) pipelineMap[key] = [];
    if (pipelineMap[key].length < 10) pipelineMap[key].push(run);
  }
  const pipelines = Object.entries(pipelineMap).map(([key, runs]) => {
    const [repo, workflow] = key.split('::');
    const completed = runs.filter(r => r._displayStatus === 'success' || r._displayStatus === 'failure');
    const successes = completed.filter(r => r._displayStatus === 'success').length;
    const successRate = completed.length > 0 ? Math.round((successes / completed.length) * 100) : null;
    const durations = runs.map(r => r._duration).filter(Boolean);
    const avgDuration = durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
    // Flaky detection: count status transitions (success->failure or failure->success)
    let flips = 0;
    for (let i = 1; i < completed.length; i++) {
      if (completed[i - 1]._displayStatus !== completed[i]._displayStatus) flips++;
    }
    const isFlaky = completed.length >= 4 && flips >= 3;

    // MTTR: average time from failure to next success (in seconds)
    let mttrValues = [];
    for (let i = 0; i < completed.length - 1; i++) {
      if (completed[i]._displayStatus === 'success') {
        // Look back for the preceding failure
        for (let j = i + 1; j < completed.length; j++) {
          if (completed[j]._displayStatus === 'failure') {
            const recoveryTime = Math.floor((new Date(completed[i]._started) - new Date(completed[j]._started)) / 1000);
            if (recoveryTime > 0 && recoveryTime < 7 * 86400) mttrValues.push(recoveryTime);
            break;
          }
          break; // only look at adjacent pairs
        }
      }
    }
    const mttr = mttrValues.length > 0 ? Math.round(mttrValues.reduce((a, b) => a + b, 0) / mttrValues.length) : null;

    // Deploy frequency: runs per week over last 4 weeks
    const now = Date.now();
    const weekBuckets = [0, 0, 0, 0];
    runs.forEach(r => {
      const age = now - new Date(r._started || 0).getTime();
      const weekIdx = Math.floor(age / (7 * 86400000));
      if (weekIdx >= 0 && weekIdx < 4) weekBuckets[weekIdx]++;
    });

    return { repo, workflow, runs, successRate, avgDuration, totalRuns: runs.length, isFlaky, flips, mttr, weekBuckets };
  }).sort((a, b) => {
    const aLast = new Date(a.runs[0]?._started || 0);
    const bLast = new Date(b.runs[0]?._started || 0);
    return bLast - aLast;
  });

  // Global stats
  const totalRuns = allRuns.length;
  const completedRuns = allRuns.filter(r => r._displayStatus === 'success' || r._displayStatus === 'failure');
  const globalSuccessRate = completedRuns.length > 0
    ? Math.round((completedRuns.filter(r => r._displayStatus === 'success').length / completedRuns.length) * 100)
    : null;
  const recentFailures = allRuns
    .filter(r => r._displayStatus === 'failure')
    .sort((a, b) => new Date(b._started || 0) - new Date(a._started || 0));

  const flakyCount = pipelines.filter(p => p.isFlaky).length;
  const mttrPipelines = pipelines.filter(p => p.mttr != null);
  const avgMttr = mttrPipelines.length > 0 ? Math.round(mttrPipelines.reduce((s, p) => s + p.mttr, 0) / mttrPipelines.length) : null;

  // Branch health — run after PRs are known
  const branchHealth = await getBranchHealth(repos, prs);
  const totalOrphans = branchHealth.reduce((s, r) => s + r.orphans.length, 0);
  const totalStale = branchHealth.reduce((s, r) => s + r.staleMerged.length, 0);

  const onlineRunners = runners.filter(r => r.status === 'online').length;
  const busyRunners = runners.filter(r => r.busy).length;

  return {
    repos: repos.map(r => `${r.owner}/${r.name}`),
    prs,
    running,
    pipelines,
    recentFailures,
    branchHealth,
    recentlyCompleted,
    runners,
    mergedPRs,
    sonarGates,
    stats: {
      totalRuns, globalSuccessRate, pipelineCount: pipelines.length,
      repoCount: repos.length, activeRuns: running.length,
      recentCount: recentlyCompleted.length,
      orphanBranches: totalOrphans, staleBranches: totalStale,
      runnersOnline: onlineRunners, runnersTotal: runners.length, runnersBusy: busyRunners,
      flakyCount, avgMttr,
    },
    fetchedAt: new Date().toISOString(),
  };
}

// ── HTML ──────────────────────────────────────────────────────────────────────

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gitea CI Dashboard</title>
<link id="favicon" rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>⬡</text></svg>">
<style>
  :root {
    --bg: #06080a;
    --bg2: #0d1117;
    --bg3: #161b22;
    --bg4: #1c2129;
    --border: rgba(255,255,255,0.06);
    --border-bright: rgba(255,255,255,0.12);
    --text: #d0d8e8;
    --text-bright: #eaf0ff;
    --dim: rgba(176,196,222,0.55);
    --dim2: rgba(176,196,222,0.35);
    --accent: #58a6ff;
    --accent-glow: rgba(88,166,255,0.15);
    --green: #3fb950;
    --green-glow: rgba(63,185,80,0.12);
    --yellow: #d29922;
    --yellow-glow: rgba(210,153,34,0.12);
    --red: #f85149;
    --red-glow: rgba(248,81,73,0.12);
    --purple: #bc8cff;
    --cyan: #79c0ff;
    --orange: #f0883e;
    --mono: 'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'SF Mono', monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
    min-height: 100vh;
  }

  /* ── Header ──────────────────────────────── */
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 24px;
    background: linear-gradient(180deg, var(--bg3) 0%, var(--bg2) 100%);
    border-bottom: 1px solid var(--border-bright);
    position: sticky; top: 0; z-index: 100;
    backdrop-filter: blur(12px);
  }
  .header-left { display: flex; align-items: center; gap: 12px; }
  .logo {
    font-size: 18px; font-weight: 800; letter-spacing: .04em;
    background: linear-gradient(135deg, var(--accent) 0%, var(--purple) 100%);
    -webkit-background-clip: text; -webkit-text-fill-color: transparent;
    background-clip: text;
  }
  .header-status {
    display: flex; align-items: center; gap: 6px;
    padding: 3px 10px; border-radius: 12px; font-size: 10px; font-weight: 600;
  }
  .header-status.ok { background: var(--green-glow); color: var(--green); border: 1px solid rgba(63,185,80,0.25); }
  .header-status.warn { background: var(--yellow-glow); color: var(--yellow); border: 1px solid rgba(210,153,34,0.25); }
  .header-status.bad { background: var(--red-glow); color: var(--red); border: 1px solid rgba(248,81,73,0.25); }
  .header-status.neutral { background: rgba(255,255,255,0.05); color: var(--dim); border: 1px solid var(--border); }
  .header-status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .header-status.ok::before { box-shadow: 0 0 6px currentColor; }
  .header-status.bad::before { animation: blink 1.5s infinite; }
  @keyframes blink { 0%,100%{opacity:1} 50%{opacity:.3} }

  .header-right { display: flex; align-items: center; gap: 16px; }
  .meta-info { color: var(--dim); font-size: 10px; display: flex; align-items: center; gap: 8px; }
  #refresh-bar {
    position: absolute; bottom: 0; left: 0; height: 2px;
    background: linear-gradient(90deg, var(--accent), var(--purple));
    transition: width 1s linear;
    opacity: 0.6;
  }
  #refresh-btn {
    background: rgba(88,166,255,0.08); border: 1px solid rgba(88,166,255,0.2);
    color: var(--accent); padding: 5px 14px; border-radius: 6px; cursor: pointer;
    font-family: var(--mono); font-size: 11px; font-weight: 600;
    transition: all 0.15s;
  }
  #refresh-btn:hover { background: rgba(88,166,255,0.15); border-color: rgba(88,166,255,0.4); }
  #refresh-btn:disabled { opacity: .3; cursor: default; }
  #kiosk-btn {
    background: rgba(188,140,255,0.08); border: 1px solid rgba(188,140,255,0.2);
    color: var(--purple); padding: 5px 14px; border-radius: 6px; cursor: pointer;
    font-family: var(--mono); font-size: 11px; font-weight: 600;
    transition: all 0.15s;
  }
  #kiosk-btn:hover { background: rgba(188,140,255,0.15); border-color: rgba(188,140,255,0.4); }
  body.kiosk #kiosk-btn { background: rgba(188,140,255,0.2); border-color: rgba(188,140,255,0.5); }
  .kbd { font-size: 9px; color: var(--dim); margin-left: 4px; padding: 1px 4px;
         background: rgba(255,255,255,0.06); border-radius: 3px; border: 1px solid var(--border); }

  /* ── Stats Bar ───────────────────────────── */
  .stats-bar {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 12px; padding: 16px 24px;
  }
  .stat-card {
    background: linear-gradient(135deg, var(--bg2) 0%, var(--bg3) 100%);
    border: 1px solid var(--border); border-radius: 8px;
    padding: 14px 16px; position: relative; overflow: hidden;
    cursor: pointer; transition: border-color 0.15s, transform 0.15s;
  }
  .stat-card:hover { border-color: var(--border-bright); transform: translateY(-1px); }
  .stat-card::before {
    content: ''; position: absolute; top: 0; left: 0; right: 0; height: 2px;
    background: var(--accent); opacity: 0.4;
  }
  .stat-card.green::before { background: var(--green); }
  .stat-card.red::before { background: var(--red); }
  .stat-card.yellow::before { background: var(--yellow); }
  .stat-card.purple::before { background: var(--purple); }
  .stat-label { font-size: 9px; font-weight: 700; letter-spacing: .12em;
                text-transform: uppercase; color: var(--dim); margin-bottom: 6px; }
  .stat-value { font-size: 22px; font-weight: 800; color: var(--text-bright); }
  .stat-sub { font-size: 10px; color: var(--dim); margin-top: 2px; }

  /* ── Filter Bar ──────────────────────────── */
  .filter-bar {
    display: flex; align-items: center; gap: 10px;
    padding: 0 24px 12px;
  }
  .filter-input {
    background: var(--bg3); border: 1px solid var(--border); border-radius: 6px;
    color: var(--text); font-family: var(--mono); font-size: 11px;
    padding: 6px 12px 6px 30px; width: 240px; outline: none;
    transition: border-color 0.15s;
  }
  .filter-input:focus { border-color: rgba(88,166,255,0.4); }
  .filter-input::placeholder { color: var(--dim2); }
  .filter-wrap { position: relative; }
  .filter-icon { position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
                 color: var(--dim); font-size: 11px; pointer-events: none; }
  .filter-tags { display: flex; gap: 4px; flex-wrap: wrap; }
  .filter-tag {
    font-size: 10px; font-weight: 600; padding: 3px 10px; border-radius: 12px;
    cursor: pointer; border: 1px solid var(--border); background: var(--bg3);
    color: var(--dim); transition: all 0.15s; user-select: none;
  }
  .filter-tag:hover { border-color: var(--border-bright); color: var(--text); }
  .filter-tag.active { background: var(--accent-glow); border-color: rgba(88,166,255,0.3); color: var(--accent); }
  .filter-tag.active-red { background: var(--red-glow); border-color: rgba(248,81,73,0.3); color: var(--red); }
  .filter-tag.active-green { background: var(--green-glow); border-color: rgba(63,185,80,0.3); color: var(--green); }

  /* ── Layout ──────────────────────────────── */
  main { padding: 0 24px 24px; display: flex; flex-direction: column; gap: 16px; }

  section {
    background: var(--bg2); border: 1px solid var(--border); border-radius: 10px;
    overflow: hidden; transition: opacity 0.2s;
  }
  section.collapsed .section-body { display: none; }
  .section-header {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 16px; border-bottom: 1px solid var(--border);
    background: var(--bg3); cursor: pointer; user-select: none;
    transition: background 0.15s;
  }
  .section-header:hover { background: var(--bg4); }
  .section-chevron {
    font-size: 10px; color: var(--dim); transition: transform 0.2s;
    width: 16px; text-align: center;
  }
  section.collapsed .section-chevron { transform: rotate(-90deg); }
  .section-header h2 {
    font-size: 11px; font-weight: 700; letter-spacing: .1em;
    text-transform: uppercase; color: var(--dim);
  }
  .badge {
    font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 10px;
    background: rgba(255,255,255,0.06); color: var(--dim);
  }
  .badge.active { background: var(--accent-glow); color: var(--accent); }
  .badge.red { background: var(--red-glow); color: var(--red); }

  /* ── Tables ──────────────────────────────── */
  table { width: 100%; border-collapse: collapse; }
  th {
    padding: 8px 16px; text-align: left; font-size: 10px; font-weight: 700;
    letter-spacing: .08em; text-transform: uppercase; color: var(--dim);
    border-bottom: 1px solid var(--border);
    position: sticky; top: 44px; background: var(--bg2); z-index: 10;
  }
  td {
    padding: 10px 16px; border-bottom: 1px solid rgba(255,255,255,0.03);
    vertical-align: middle;
  }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: rgba(255,255,255,0.015); }

  .repo { color: var(--text); font-size: 11px; }
  .repo a { color: var(--text); text-decoration: none; transition: color 0.15s; }
  .repo a:hover { color: var(--accent); }
  .pr-title a { color: var(--accent); text-decoration: none; font-weight: 500; transition: color 0.15s; }
  .pr-title a:hover { color: var(--cyan); text-decoration: underline; }
  .branch {
    display: inline-flex; align-items: center; gap: 4px;
    color: var(--purple); font-size: 10px; font-weight: 500;
    padding: 2px 8px; border-radius: 4px;
    background: rgba(188,140,255,0.08); border: 1px solid rgba(188,140,255,0.15);
  }
  .author { color: var(--text); }
  .age { color: var(--text); white-space: nowrap; font-size: 11px; }

  /* ── Status pills ────────────────────────── */
  .status {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 10px; font-weight: 700; letter-spacing: .04em;
    padding: 2px 8px; border-radius: 4px; white-space: nowrap;
  }
  .status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
  .status.success { background: var(--green-glow); color: var(--green); border: 1px solid rgba(63,185,80,.2); }
  .status.failure, .status.failed { background: var(--red-glow); color: var(--red); border: 1px solid rgba(248,81,73,.2); }
  .status.running { background: rgba(88,166,255,.1); color: var(--accent); border: 1px solid rgba(88,166,255,.2); }
  .status.running::before { animation: pulse 2s ease-in-out infinite; }
  .recent-tag {
    display: inline-flex; align-items: center; gap: 3px;
    font-size: 9px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
    background: rgba(88,166,255,0.1); color: var(--cyan); border: 1px solid rgba(88,166,255,0.15);
    letter-spacing: .03em; animation: fade-recent 3s ease-in-out infinite;
  }
  @keyframes fade-recent { 0%,100%{opacity:1} 50%{opacity:.6} }
  .status.waiting, .status.queued { background: var(--yellow-glow); color: var(--yellow); border: 1px solid rgba(210,153,34,.2); }
  .status.cancelled, .status.skipped { background: rgba(255,255,255,.04); color: var(--dim); border: 1px solid var(--border); }
  .status.unknown { background: rgba(255,255,255,.04); color: var(--dim); border: 1px solid var(--border); }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }

  /* ── Build history blocks ────────────────── */
  .build-blocks { display: flex; gap: 2px; align-items: flex-end; }
  .build-block {
    width: 14px; height: 22px; border-radius: 3px; cursor: pointer;
    transition: transform 0.1s, opacity 0.1s; position: relative;
  }
  .build-block:hover { transform: scaleY(1.3); opacity: 0.85; }
  .build-block.success { background: var(--green); }
  .build-block.failure, .build-block.failed { background: var(--red); }
  .build-block.running { background: var(--accent); animation: pulse 2s infinite; }
  .build-block.waiting, .build-block.queued { background: var(--yellow); }
  .build-block.cancelled, .build-block.skipped { background: rgba(255,255,255,0.12); }
  .build-block.unknown { background: rgba(255,255,255,0.06); }
  .build-block.empty { background: rgba(255,255,255,0.04); pointer-events: none; }

  /* ── Tooltips ────────────────────────────── */
  .tt-wrap { position: relative; }
  .tt-wrap:hover .tt { display: block; }
  .tt {
    display: none; position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
    background: var(--bg4); border: 1px solid var(--border-bright); border-radius: 6px;
    padding: 8px 12px; white-space: nowrap; z-index: 200; font-size: 10px; color: var(--text);
    box-shadow: 0 8px 24px rgba(0,0,0,0.4); pointer-events: none;
  }
  .tt::after {
    content: ''; position: absolute; top: 100%; left: 50%; transform: translateX(-50%);
    border: 5px solid transparent; border-top-color: var(--border-bright);
  }
  .tt .tt-status { font-weight: 700; }
  .tt .tt-commit { color: var(--dim); max-width: 300px; overflow: hidden; text-overflow: ellipsis; margin-top: 3px; }
  .tt .tt-meta { color: var(--dim2); margin-top: 3px; }

  /* ── Success rate bar ────────────────────── */
  .rate-bar { display: flex; align-items: center; gap: 6px; }
  .rate-track {
    width: 50px; height: 4px; background: rgba(255,255,255,0.06);
    border-radius: 2px; overflow: hidden;
  }
  .rate-fill { height: 100%; border-radius: 2px; transition: width 0.3s; }
  .rate-fill.high { background: var(--green); }
  .rate-fill.mid { background: var(--yellow); }
  .rate-fill.low { background: var(--red); }
  .rate-pct { font-size: 11px; font-weight: 700; min-width: 30px; }
  .rate-pct.high { color: var(--green); }
  .rate-pct.mid { color: var(--yellow); }
  .rate-pct.low { color: var(--red); }

  /* ── Commit message ──────────────────────── */
  .commit-msg {
    color: var(--text); font-size: 10px; max-width: 280px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .commit-msg a { color: var(--text); text-decoration: none; }
  .commit-msg a:hover { color: var(--accent); }
  .sha { color: var(--cyan); font-size: 10px; font-weight: 500; }

  .workflow-name { color: var(--text); font-weight: 500; }
  .workflow-name a { color: var(--text); text-decoration: none; }
  .workflow-name a:hover { color: var(--accent); }
  .trigger { color: var(--dim); font-size: 11px; }
  .duration { color: var(--text); white-space: nowrap; font-size: 11px; }
  .run-num { color: var(--text); }
  .run-num a { color: var(--text); text-decoration: none; }
  .run-num a:hover { color: var(--accent); }

  .empty { padding: 24px 16px; color: var(--dim); font-size: 11px; text-align: center; }

  /* ── Recent Failures ─────────────────────── */
  .failure-row { display: flex; align-items: center; gap: 12px; padding: 8px 0; }
  .failure-row + .failure-row { border-top: 1px solid rgba(255,255,255,0.03); }
  .failure-repo { color: var(--dim); font-size: 10px; min-width: 140px; }
  .failure-msg { color: var(--text); font-size: 11px; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .failure-msg a { color: var(--red); text-decoration: none; opacity: 0.8; }
  .failure-msg a:hover { opacity: 1; text-decoration: underline; }
  .failure-time { color: var(--dim); font-size: 10px; white-space: nowrap; }
  .failure-ack {
    font-size: 9px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase;
    padding: 2px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap;
    background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1);
    color: var(--dim); font-family: var(--mono); transition: all 0.15s;
  }
  .failure-ack:hover { background: rgba(63,185,80,0.1); border-color: rgba(63,185,80,0.3); color: var(--green); }
  .failure-row.acked { opacity: 0.35; }
  .failure-row.acked .failure-ack { background: rgba(63,185,80,0.08); border-color: rgba(63,185,80,0.2); color: var(--green); }
  tr.acked td { opacity: 0.35; }
  tr.acked .failure-ack { background: rgba(63,185,80,0.08); border-color: rgba(63,185,80,0.2); color: var(--green); opacity: 1; }

  #loading {
    display: flex; align-items: center; justify-content: center;
    height: 300px; color: var(--dim); font-size: 13px;
    flex-direction: column; gap: 12px;
  }
  .spinner {
    width: 24px; height: 24px; border: 2px solid var(--border);
    border-top-color: var(--accent); border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  #error-msg { padding: 24px; color: var(--red); font-size: 12px; text-align: center; }

  /* ── Toast Notifications ──────────────────── */
  #toast-container {
    position: fixed; top: 60px; right: 20px; z-index: 500;
    display: flex; flex-direction: column; gap: 8px;
    pointer-events: none;
  }
  .toast {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 16px; border-radius: 8px; min-width: 280px; max-width: 400px;
    background: var(--bg4); border: 1px solid var(--border-bright);
    box-shadow: 0 8px 32px rgba(0,0,0,0.5);
    animation: toast-in 0.3s ease-out;
    pointer-events: auto; cursor: pointer;
    transition: opacity 0.3s, transform 0.3s;
  }
  .toast.toast-out { opacity: 0; transform: translateX(40px); }
  .toast-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .toast-dot.green { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .toast-dot.red { background: var(--red); box-shadow: 0 0 8px var(--red); }
  .toast-dot.blue { background: var(--accent); box-shadow: 0 0 8px var(--accent); }
  .toast-dot.yellow { background: var(--yellow); box-shadow: 0 0 8px var(--yellow); }
  .toast-body { flex: 1; }
  .toast-title { font-size: 11px; font-weight: 700; color: var(--text-bright); }
  .toast-sub { font-size: 10px; color: var(--dim); margin-top: 2px; }
  .toast-time { font-size: 9px; color: var(--dim2); align-self: flex-start; }
  @keyframes toast-in { from { opacity: 0; transform: translateX(40px); } to { opacity: 1; transform: none; } }

  /* ── Log Viewer ──────────────────────────── */
  .log-overlay {
    position: fixed; inset: 0; z-index: 400;
    background: rgba(0,0,0,0.7); backdrop-filter: blur(4px);
    display: flex; align-items: center; justify-content: center;
    animation: fade-in 0.15s ease-out;
  }
  @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
  .log-panel {
    background: var(--bg); border: 1px solid var(--border-bright); border-radius: 10px;
    width: 90vw; max-width: 900px; height: 80vh; display: flex; flex-direction: column;
    box-shadow: 0 20px 60px rgba(0,0,0,0.6);
  }
  .log-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 16px; border-bottom: 1px solid var(--border);
    background: var(--bg3); border-radius: 10px 10px 0 0;
  }
  .log-header-info { display: flex; align-items: center; gap: 10px; }
  .log-header-title { font-size: 12px; font-weight: 700; color: var(--text-bright); }
  .log-header-sub { font-size: 10px; color: var(--dim); }
  .log-close {
    background: rgba(255,255,255,0.06); border: 1px solid var(--border);
    color: var(--dim); width: 28px; height: 28px; border-radius: 6px; cursor: pointer;
    font-size: 14px; display: flex; align-items: center; justify-content: center;
    font-family: var(--mono); transition: all 0.15s;
  }
  .log-close:hover { background: rgba(255,255,255,0.1); color: var(--text); }
  .log-tabs { display: flex; gap: 1px; background: var(--border); }
  .log-tab {
    padding: 6px 14px; font-size: 10px; font-weight: 600; cursor: pointer;
    background: var(--bg2); color: var(--dim); transition: all 0.15s;
    font-family: var(--mono); border: none;
  }
  .log-tab:hover { color: var(--text); }
  .log-tab.active { background: var(--bg); color: var(--accent); }
  .log-content {
    flex: 1; overflow: auto; padding: 12px 16px;
    font-size: 11px; line-height: 1.6; white-space: pre-wrap; word-break: break-all;
    color: var(--text); background: var(--bg);
    border-radius: 0 0 10px 10px;
  }
  .log-content .log-ts { color: var(--dim2); user-select: none; }
  .log-content .log-err { color: var(--red); }
  .log-content .log-ok { color: var(--green); }
  .log-loading { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--dim); }

  /* ── Branch Health ────────────────────────── */
  .branch-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 1px; background: var(--border); }
  .branch-card { background: var(--bg2); padding: 14px 16px; }
  .branch-card-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
  .branch-card-repo { font-weight: 600; color: var(--text); font-size: 12px; }
  .branch-card-repo a { color: var(--text); text-decoration: none; }
  .branch-card-repo a:hover { color: var(--accent); }
  .branch-count { font-size: 10px; color: var(--dim); }
  .branch-list { display: flex; flex-direction: column; gap: 4px; }
  .branch-item {
    display: flex; align-items: center; gap: 8px;
    font-size: 11px; padding: 4px 8px; border-radius: 4px;
  }
  .branch-item.orphan { background: rgba(240,136,62,0.06); border: 1px solid rgba(240,136,62,0.15); }
  .branch-item.stale-merged { background: rgba(248,81,73,0.06); border: 1px solid rgba(248,81,73,0.12); }
  .branch-item.active { background: rgba(63,185,80,0.04); border: 1px solid rgba(63,185,80,0.1); }
  .branch-indicator {
    width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  }
  .branch-item.orphan .branch-indicator { background: var(--orange); box-shadow: 0 0 6px rgba(240,136,62,0.4); }
  .branch-item.stale-merged .branch-indicator { background: var(--red); box-shadow: 0 0 6px rgba(248,81,73,0.3); }
  .branch-item.active .branch-indicator { background: var(--green); }
  .branch-name { color: var(--purple); font-weight: 500; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .branch-name a { color: var(--purple); text-decoration: none; }
  .branch-name a:hover { color: var(--accent); text-decoration: underline; }
  .branch-age.age-green { color: var(--green); }
  .branch-age.age-yellow { color: var(--yellow); }
  .branch-age.age-red { color: var(--red); }
  .branch-tag {
    font-size: 9px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
    letter-spacing: .04em; text-transform: uppercase; white-space: nowrap;
  }
  .branch-tag.orphan { background: rgba(240,136,62,0.12); color: var(--orange); }
  .branch-tag.stale { background: rgba(248,81,73,0.1); color: var(--red); }
  .branch-tag.pr { background: rgba(63,185,80,0.1); color: var(--green); }
  .branch-age { color: var(--dim); font-size: 10px; white-space: nowrap; }
  .branch-summary {
    display: flex; gap: 12px; padding: 12px 16px;
    font-size: 11px; color: var(--dim); border-top: 1px solid var(--border);
  }
  .branch-summary-item { display: flex; align-items: center; gap: 5px; }
  .branch-summary-dot { width: 6px; height: 6px; border-radius: 50%; }
  .branch-summary-dot.orange { background: var(--orange); }
  .branch-summary-dot.red { background: var(--red); }
  .branch-summary-dot.green { background: var(--green); }

  /* ── Top Sections ────────────────────────────── */
  .top-section {
    background: var(--bg2); border: 1px solid var(--border); border-radius: 10px;
    overflow: hidden; margin: 0 24px 8px;
  }
  .top-section.collapsed .section-body { display: none; }

  /* ── Status Buttons (repo health grid) ──── */
  .status-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 6px; padding: 10px 12px;
  }
  .status-btn {
    position: relative; display: flex; align-items: flex-start; gap: 8px;
    padding: 8px 10px; border-radius: 6px; cursor: pointer;
    background: var(--bg2); border: 1px solid var(--border);
    transition: all 0.2s; user-select: none;
    height: 44px; overflow: hidden;
  }
  .status-btn:hover { border-color: var(--border-bright); transform: translateY(-1px); }
  .status-btn .sb-dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    margin-top: 3px; transition: box-shadow 0.3s;
  }
  .status-btn.sb-success .sb-dot { background: var(--green); box-shadow: 0 0 8px var(--green), 0 0 16px rgba(63,185,80,0.3); }
  .status-btn.sb-failure .sb-dot { background: var(--red); box-shadow: 0 0 8px var(--red), 0 0 16px rgba(248,81,73,0.3); animation: glow-pulse 2s infinite; }
  .status-btn.sb-running .sb-dot { background: var(--accent); box-shadow: 0 0 8px var(--accent), 0 0 16px rgba(88,166,255,0.3); animation: glow-pulse 1.5s infinite; }
  .status-btn.sb-waiting .sb-dot, .status-btn.sb-queued .sb-dot { background: var(--yellow); box-shadow: 0 0 6px var(--yellow); }
  .status-btn.sb-cancelled .sb-dot, .status-btn.sb-skipped .sb-dot { background: rgba(255,255,255,0.2); }
  .status-btn.sb-unknown .sb-dot { background: rgba(255,255,255,0.15); }

  .status-btn.sb-success { border-color: rgba(63,185,80,0.15); }
  .status-btn.sb-success:hover { border-color: rgba(63,185,80,0.35); background: rgba(63,185,80,0.04); }
  .status-btn.sb-failure { border-color: rgba(248,81,73,0.15); }
  .status-btn.sb-failure:hover { border-color: rgba(248,81,73,0.35); background: rgba(248,81,73,0.04); }
  .status-btn.sb-running { border-color: rgba(88,166,255,0.15); }
  .status-btn.sb-running:hover { border-color: rgba(88,166,255,0.35); background: rgba(88,166,255,0.04); }

  @keyframes glow-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.5; }
  }

  a.status-btn { text-decoration: none; color: inherit; }
  a.profile-link { color: var(--dim); text-decoration: none; transition: color 0.15s; }
  a.profile-link:hover { color: var(--accent); }
  a.jira-link {
    color: var(--orange); text-decoration: none; font-weight: 600; font-size: 10px;
    padding: 1px 5px; border-radius: 3px;
    background: rgba(240,136,62,0.08); border: 1px solid rgba(240,136,62,0.15);
    transition: all 0.15s; white-space: nowrap;
  }
  a.jira-link:hover { background: rgba(240,136,62,0.18); border-color: rgba(240,136,62,0.35); color: var(--orange); }
  .jira-badge {
    color: var(--orange); font-weight: 600; font-size: 10px;
    padding: 1px 4px; border-radius: 3px;
    background: rgba(240,136,62,0.08);
  }

  /* ── Runner Health ──────────────────────────── */
  .runner-grid {
    display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 16px;
  }
  .runner-card {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 14px; border-radius: 8px;
    background: var(--bg3); border: 1px solid var(--border);
    min-width: 180px; transition: border-color 0.15s;
  }
  .runner-card:hover { border-color: var(--border-bright); }
  .runner-card.online { border-color: rgba(63,185,80,0.15); }
  .runner-card.offline { border-color: rgba(248,81,73,0.15); opacity: 0.6; }
  .runner-dot {
    width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0;
  }
  .runner-card.online .runner-dot { background: var(--green); box-shadow: 0 0 8px rgba(63,185,80,0.4); }
  .runner-card.offline .runner-dot { background: var(--red); box-shadow: 0 0 8px rgba(248,81,73,0.3); }
  .runner-card.online.busy .runner-dot { background: var(--yellow); box-shadow: 0 0 8px rgba(210,153,34,0.4); animation: pulse 2s infinite; }
  .runner-name { font-size: 11px; font-weight: 600; color: var(--text); }
  .runner-labels { display: flex; gap: 3px; flex-wrap: wrap; }
  .runner-label {
    font-size: 8px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
    padding: 1px 5px; border-radius: 3px;
    background: rgba(188,140,255,0.08); color: var(--purple);
    border: 1px solid rgba(188,140,255,0.15);
  }
  .runner-status-text { font-size: 9px; color: var(--dim); text-transform: uppercase; letter-spacing: .04em; }

  /* ── Queue Warning ──────────────────────────── */
  .queue-warn {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 16px; font-size: 11px;
    background: var(--yellow-glow); border-bottom: 1px solid rgba(210,153,34,0.15);
    color: var(--yellow);
  }
  .queue-warn::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--yellow); animation: pulse 2s infinite; flex-shrink: 0; }
  .queue-time { font-weight: 700; font-variant-numeric: tabular-nums; }

  /* ── Re-run Button ──────────────────────────── */
  .rerun-btn {
    font-size: 9px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
    padding: 2px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap;
    background: rgba(88,166,255,0.06); border: 1px solid rgba(88,166,255,0.15);
    color: var(--accent); font-family: var(--mono); transition: all 0.15s;
  }
  .rerun-btn:hover { background: rgba(88,166,255,0.15); border-color: rgba(88,166,255,0.35); }
  .rerun-btn:disabled { opacity: 0.3; cursor: default; }
  .rerun-btn.rerun-ok { background: rgba(63,185,80,0.1); border-color: rgba(63,185,80,0.2); color: var(--green); }
  .rerun-btn.rerun-fail { background: rgba(248,81,73,0.1); border-color: rgba(248,81,73,0.2); color: var(--red); }

  /* ── Flaky Badge ────────────────────────────── */
  .flaky-badge {
    font-size: 8px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase;
    padding: 1px 6px; border-radius: 3px; margin-left: 6px;
    background: rgba(210,153,34,0.12); color: var(--yellow);
    border: 1px solid rgba(210,153,34,0.2);
    animation: fade-recent 3s ease-in-out infinite;
  }

  /* ── MTTR ────────────────────────────────────── */
  .mttr { font-size: 10px; color: var(--dim); white-space: nowrap; }
  .mttr-value { font-weight: 600; }
  .mttr-value.fast { color: var(--green); }
  .mttr-value.mid { color: var(--yellow); }
  .mttr-value.slow { color: var(--red); }

  /* ── Frequency Sparkline ────────────────────── */
  .freq-spark { display: flex; align-items: flex-end; gap: 2px; height: 16px; }
  .freq-bar {
    width: 8px; min-height: 2px; border-radius: 1px;
    background: var(--purple); opacity: 0.4;
    transition: opacity 0.15s;
  }
  .freq-bar:first-child { opacity: 1; }
  .freq-bar:hover { opacity: 1; }

  /* ── SonarQube Badge ────────────────────────── */
  .sonar-badge {
    display: inline-flex; align-items: center; gap: 3px;
    font-size: 8px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
    padding: 1px 6px; border-radius: 3px; margin-left: 6px;
    text-decoration: none; transition: all 0.15s; white-space: nowrap;
  }
  .sonar-badge.sonar-ok { background: rgba(63,185,80,0.1); color: var(--green); border: 1px solid rgba(63,185,80,0.2); }
  .sonar-badge.sonar-ok:hover { background: rgba(63,185,80,0.2); }
  .sonar-badge.sonar-error { background: rgba(248,81,73,0.1); color: var(--red); border: 1px solid rgba(248,81,73,0.2); }
  .sonar-badge.sonar-error:hover { background: rgba(248,81,73,0.2); }
  .sonar-badge.sonar-warn { background: rgba(210,153,34,0.1); color: var(--yellow); border: 1px solid rgba(210,153,34,0.2); }

  /* ── Dashboard Tabs ─────────────────────────── */
  .tabs-bar {
    display: flex; align-items: center; gap: 4px;
    padding: 0 24px 8px; overflow-x: auto;
  }
  .dash-tab {
    display: flex; align-items: center; gap: 4px;
    font-size: 10px; font-weight: 600; padding: 4px 12px; border-radius: 6px;
    cursor: pointer; border: 1px solid var(--border); background: var(--bg3);
    color: var(--dim); transition: all 0.15s; user-select: none;
    font-family: var(--mono); white-space: nowrap;
  }
  .dash-tab:hover { border-color: var(--border-bright); color: var(--text); }
  .dash-tab.active { background: var(--accent-glow); border-color: rgba(88,166,255,0.3); color: var(--accent); }
  .dash-tab .tab-x {
    font-size: 8px; opacity: 0; transition: opacity 0.15s;
    padding: 0 2px; border-radius: 2px; margin-left: 2px;
  }
  .dash-tab:hover .tab-x { opacity: 0.5; }
  .dash-tab .tab-x:hover { opacity: 1; background: rgba(248,81,73,0.2); color: var(--red); }
  .tab-save {
    font-size: 10px; font-weight: 600; padding: 4px 10px; border-radius: 6px;
    cursor: pointer; border: 1px dashed var(--border); background: transparent;
    color: var(--dim2); transition: all 0.15s; font-family: var(--mono);
  }
  .tab-save:hover { border-color: var(--accent); color: var(--accent); border-style: solid; }
  body.kiosk .tabs-bar { display: none; }
  .sb-info { min-width: 0; overflow: hidden; }
  .sb-name { font-size: 11px; font-weight: 600; color: var(--text); line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sb-workflow { font-size: 9px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sb-workflow-bold { font-weight: 700; color: var(--cyan); font-size: 10px; }
  .sb-detail { font-size: 9px; color: var(--dim2); }

  /* ── Header Nav Tabs ─────────────────────────── */
  .header-nav { display: flex; align-items: center; gap: 2px; }
  .header-nav a {
    padding: 5px 12px; border-radius: 6px; font-size: 11px; font-weight: 600;
    color: var(--dim); text-decoration: none; font-family: var(--mono);
    transition: all 0.15s; display: flex; align-items: center; gap: 5px;
    border: 1px solid transparent;
  }
  .header-nav a:hover { color: var(--text); background: rgba(255,255,255,0.04); }
  .header-nav a.nav-active { color: var(--accent); background: rgba(88,166,255,0.08); border-color: rgba(88,166,255,0.2); }
  .header-nav .nav-badge {
    font-size: 9px; font-weight: 700; padding: 1px 5px; border-radius: 8px;
    background: rgba(255,255,255,0.06);
  }
  .header-nav a.nav-active .nav-badge { background: var(--accent-glow); color: var(--accent); }
  .header-nav .nav-badge.red { background: var(--red-glow); color: var(--red); }

  /* ── Page-specific visibility ───────────────── */
  .tabs-bar, .filter-bar { display: none !important; }
  body.page-pipelines .tabs-bar, body.page-pipelines .filter-bar { display: flex !important; }
  body.page-failures .top-section,
  body.page-failures .stats-bar,
  body.page-failures .timeline-wrap,
  body.page-pipelines .top-section,
  body.page-pipelines .stats-bar,
  body.page-pipelines .timeline-wrap,
  body.page-merges .top-section,
  body.page-merges .stats-bar,
  body.page-merges .timeline-wrap { display: none !important; }
  body.page-failures th, body.page-merges th { top: 88px; }
  body.page-pipelines th { top: 44px; }

  /* ── Merge Filters ──────────────────────────── */
  .merge-filters {
    display: flex; align-items: center; gap: 8px; padding: 12px 16px;
    border-bottom: 1px solid var(--border); flex-wrap: wrap;
    position: sticky; top: 44px; background: var(--bg2); z-index: 11;
  }
  .merge-filter-input {
    background: var(--bg3); border: 1px solid var(--border); border-radius: 6px;
    color: var(--text); font-family: var(--mono); font-size: 11px;
    padding: 6px 12px; width: 200px; outline: none;
  }
  .merge-filter-input:focus { border-color: rgba(88,166,255,0.4); }
  .merge-filter-input::placeholder { color: var(--dim2); }
  .merge-date-input {
    background: var(--bg3); border: 1px solid var(--border); border-radius: 6px;
    color: var(--text); font-family: var(--mono); font-size: 10px;
    padding: 5px 8px; outline: none; color-scheme: dark;
  }
  .merge-date-input:focus { border-color: rgba(88,166,255,0.4); }
  .merge-date-label { font-size: 9px; color: var(--dim); font-weight: 600; text-transform: uppercase; letter-spacing: .05em; }
  .merge-count { font-size: 10px; color: var(--dim); margin-left: auto; }
  .merge-repo-filter {
    background: var(--bg3); border: 1px solid var(--border); border-radius: 6px;
    color: var(--text); font-family: var(--mono); font-size: 10px;
    padding: 5px 8px; outline: none; appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='5'%3E%3Cpath d='M0 0l4 5 4-5z' fill='%23666'/%3E%3C/svg%3E");
    background-repeat: no-repeat; background-position: right 8px center; padding-right: 22px;
  }

  /* ── Failures Filter ────────────────────────── */
  .fail-filters {
    display: flex; align-items: center; gap: 8px; padding: 12px 16px;
    border-bottom: 1px solid var(--border); flex-wrap: wrap;
    position: sticky; top: 44px; background: var(--bg2); z-index: 11;
  }
  .fail-filter-input {
    background: var(--bg3); border: 1px solid var(--border); border-radius: 6px;
    color: var(--text); font-family: var(--mono); font-size: 11px;
    padding: 6px 12px; width: 200px; outline: none;
  }
  .fail-filter-input:focus { border-color: rgba(88,166,255,0.4); }
  .fail-filter-input::placeholder { color: var(--dim2); }
  .fail-filter-tag {
    font-size: 10px; font-weight: 600; padding: 3px 10px; border-radius: 12px;
    cursor: pointer; border: 1px solid var(--border); background: var(--bg3);
    color: var(--dim); transition: all 0.15s; user-select: none;
    font-family: var(--mono);
  }
  .fail-filter-tag:hover { border-color: var(--border-bright); color: var(--text); }
  .fail-filter-tag.active { background: var(--accent-glow); border-color: rgba(88,166,255,0.3); color: var(--accent); }
  .fail-filter-tag.active-red { background: var(--red-glow); border-color: rgba(248,81,73,0.3); color: var(--red); }
  .fail-count { font-size: 10px; color: var(--dim); margin-left: auto; }
  .ack-all-btn {
    font-size: 9px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
    padding: 3px 10px; border-radius: 4px; cursor: pointer;
    background: rgba(63,185,80,0.06); border: 1px solid rgba(63,185,80,0.15);
    color: var(--green); font-family: var(--mono); transition: all 0.15s;
  }
  .ack-all-btn:hover { background: rgba(63,185,80,0.15); border-color: rgba(63,185,80,0.3); }

  /* ── Sortable Headers ───────────────────────── */
  th.sortable { cursor: pointer; user-select: none; position: relative; padding-right: 20px; }
  th.sortable:hover { color: var(--accent); }
  th.sortable::after {
    content: ''; position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
    border: 4px solid transparent; border-top-color: currentColor; opacity: 0.3;
  }
  th.sortable.sort-asc::after { border-top-color: transparent; border-bottom-color: var(--accent); transform: translateY(-70%); opacity: 1; }
  th.sortable.sort-desc::after { border-top-color: var(--accent); opacity: 1; }

  /* Status button popover */
  .sb-popover {
    display: none; position: absolute; top: calc(100% + 8px); left: 50%; transform: translateX(-50%);
    background: var(--bg4); border: 1px solid var(--border-bright); border-radius: 8px;
    padding: 12px 16px; min-width: 280px; z-index: 300;
    box-shadow: 0 12px 36px rgba(0,0,0,0.5);
    font-size: 11px; color: var(--text);
    pointer-events: none;
  }
  .sb-popover::before {
    content: ''; position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%);
    border: 6px solid transparent; border-bottom-color: var(--border-bright);
  }
  .status-btn:hover .sb-popover { display: block; }
  .sb-pop-row { display: flex; justify-content: space-between; align-items: center; padding: 4px 0; }
  .sb-pop-row + .sb-pop-row { border-top: 1px solid rgba(255,255,255,0.04); }
  .sb-pop-label { color: var(--dim); font-size: 10px; }
  .sb-pop-val { font-weight: 600; }
  .sb-pop-commit { color: var(--dim); font-size: 10px; margin-top: 6px; padding-top: 6px;
                   border-top: 1px solid rgba(255,255,255,0.06);
                   overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px; }
  .sb-pop-link { display: block; text-align: center; margin-top: 8px; padding-top: 8px;
                 border-top: 1px solid rgba(255,255,255,0.06);
                 color: var(--accent); text-decoration: none; font-size: 10px; font-weight: 600; }
  .sb-pop-link:hover { text-decoration: underline; }

  /* ── Deploy Timeline ──────────────────────── */
  .timeline-wrap {
    padding: 8px 24px 4px; overflow: hidden;
  }
  .timeline {
    position: relative; height: 48px;
    background: var(--bg2); border: 1px solid var(--border); border-radius: 8px;
    overflow: hidden;
  }
  .timeline-track { position: relative; height: 100%; }
  .timeline-hours {
    position: absolute; bottom: 0; left: 0; right: 0; height: 14px;
    display: flex; justify-content: space-between; padding: 0 8px;
    font-size: 8px; color: var(--dim2); letter-spacing: .04em;
  }
  .timeline-gridline {
    position: absolute; top: 0; bottom: 14px; width: 1px;
    background: rgba(255,255,255,0.04);
  }
  .timeline-dot {
    position: absolute; width: 10px; height: 10px; border-radius: 50%;
    transform: translate(-50%, -50%); top: 45%; cursor: pointer;
    transition: transform 0.15s, box-shadow 0.15s;
    z-index: 2;
  }
  .timeline-dot:hover { transform: translate(-50%, -50%) scale(1.6); z-index: 3; }
  .timeline-dot.success { background: var(--green); box-shadow: 0 0 6px rgba(63,185,80,0.4); }
  .timeline-dot.failure { background: var(--red); box-shadow: 0 0 6px rgba(248,81,73,0.4); }
  .timeline-dot.running { background: var(--accent); box-shadow: 0 0 6px rgba(88,166,255,0.4); animation: pulse 2s infinite; }
  .timeline-dot.cancelled, .timeline-dot.skipped { background: rgba(255,255,255,0.2); }
  .timeline-dot.unknown { background: rgba(255,255,255,0.15); }
  .timeline-label {
    position: absolute; font-size: 8px; color: var(--dim); white-space: nowrap;
    transform: translateX(-50%); top: 2px; pointer-events: none;
  }
  .timeline-now {
    position: absolute; top: 0; bottom: 14px; width: 1px;
    background: var(--accent); opacity: 0.4; z-index: 1;
  }
  .timeline-now-label {
    position: absolute; top: -1px; font-size: 7px; color: var(--accent);
    transform: translateX(-50%); letter-spacing: .06em; font-weight: 700;
  }

  /* ── Duration Trend (sparkline bars) ─────── */
  .dur-trend { display: flex; align-items: flex-end; gap: 1px; height: 18px; }
  .dur-bar {
    width: 4px; min-height: 2px; border-radius: 1px;
    background: var(--accent); opacity: 0.5;
    transition: opacity 0.15s;
  }
  .dur-bar:last-child { opacity: 1; }
  .dur-bar.slow { background: var(--yellow); }
  .dur-bar.fast { background: var(--green); }
  .dur-bar:hover { opacity: 1; }

  /* ── Kiosk Mode ──────────────────────────── */
  body.kiosk .filter-bar { display: none; }
  body.kiosk main { display: none; }
  body.kiosk #toast-container { top: 80px; right: 32px; }
  body.kiosk header { padding: 16px 32px; }
  body.kiosk header .logo { font-size: 28px; }
  body.kiosk .header-status { font-size: 12px; padding: 4px 14px; }
  body.kiosk #refresh-btn { display: none; }
  body.kiosk #kiosk-btn { font-size: 13px; padding: 6px 18px; }
  body.kiosk .meta-info { font-size: 12px; }

  body.kiosk .stats-bar {
    padding: 24px 32px; gap: 16px;
    grid-template-columns: repeat(6, 1fr);
  }
  body.kiosk .stat-card { padding: 20px 24px; }
  body.kiosk .stat-value { font-size: 36px; }
  body.kiosk .stat-label { font-size: 10px; letter-spacing: .15em; }
  body.kiosk .stat-sub { font-size: 11px; }

  body.kiosk .status-grid {
    padding: 8px 32px 16px; gap: 10px;
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  }
  body.kiosk .status-btn {
    padding: 12px 18px; border-radius: 10px; height: 56px;
  }
  body.kiosk .sb-dot { width: 12px; height: 12px; }
  body.kiosk .sb-name { font-size: 14px; }
  body.kiosk .sb-workflow { font-size: 11px; }
  body.kiosk .sb-popover { display: none !important; }

  body.kiosk .timeline-wrap { padding: 0 32px 24px; }
  body.kiosk .timeline { height: 72px; border-radius: 10px; }
  body.kiosk .timeline-dot { width: 14px; height: 14px; }
  body.kiosk .timeline-hours span { font-size: 10px; }

  /* ── Responsive ──────────────────────────── */
  @media (max-width: 768px) {
    header { flex-wrap: wrap; gap: 8px; padding: 10px 12px; }
    .stats-bar { padding: 12px; gap: 8px; }
    main { padding: 0 12px 12px; }
    .filter-bar { padding: 0 12px 8px; flex-wrap: wrap; }
    .filter-input { width: 100%; }
    td, th { padding: 6px 10px; }
    .commit-msg { max-width: 160px; }
    .timeline-wrap { padding: 0 12px 4px; }
  }
</style>
</head>
<body>
<header>
  <div class="header-left">
    <a class="logo" href="${GITEA_HOST}" target="_blank" style="text-decoration:none">GITEA CI</a>
    <span id="header-status" class="header-status neutral">loading</span>
  </div>
  <nav class="header-nav" id="header-nav">
    <a href="#" data-page="dashboard" class="nav-active">Dashboard</a>
    <a href="#failures" data-page="failures">Failures <span class="nav-badge" id="nav-fail-badge">0</span></a>
    <a href="#pipelines" data-page="pipelines">Pipelines <span class="nav-badge" id="nav-pipe-badge">0</span></a>
    <a href="#merges" data-page="merges">Merges <span class="nav-badge" id="nav-merge-badge">0</span></a>
  </nav>
  <div class="header-right">
    <span class="meta-info">
      <span id="fetched-at">-</span>
    </span>
    <span id="profile-label" style="font-size:10px;color:var(--dim)"></span>
    <a href="/config" id="config-btn" style="background:rgba(255,255,255,0.04);border:1px solid var(--border);color:var(--dim);padding:5px 14px;border-radius:6px;font-family:var(--mono);font-size:11px;font-weight:600;text-decoration:none;transition:all 0.15s">&#x2699; Config</a>
    <button id="kiosk-btn" onclick="toggleKiosk()">Kiosk <span class="kbd">K</span></button>
    <button id="refresh-btn" onclick="loadData()">Refresh <span class="kbd">R</span></button>
  </div>
  <div id="refresh-bar"></div>
</header>

<div class="timeline-wrap" id="timeline-wrap"></div>

<div class="stats-bar" id="stats-bar"></div>

<section class="top-section" id="sec-status-grid">
  <div class="section-header" data-section="sec-status-grid">
    <span class="section-chevron">&#x25BC;</span>
    <h2>Pipelines</h2>
    <span class="badge" id="status-grid-count">0</span>
  </div>
  <div class="section-body">
    <div class="status-grid" id="status-grid"></div>
  </div>
</section>

<section class="top-section" id="sec-runners-top">
  <div class="section-header" data-section="sec-runners-top">
    <span class="section-chevron">&#x25BC;</span>
    <h2>Runners</h2>
    <span class="badge" id="runners-badge">0</span>
  </div>
  <div class="section-body" id="runners-body"></div>
</section>

<div class="tabs-bar" id="tabs-bar"></div>

<div class="filter-bar" id="filter-bar">
  <div class="filter-wrap">
    <span class="filter-icon">&#x1F50D;</span>
    <input type="text" class="filter-input" id="filter-input" placeholder="Filter repos..." />
    <span class="kbd" style="position:absolute;right:8px;top:50%;transform:translateY(-50%)">/</span>
  </div>
  <div class="filter-tags" id="filter-tags"></div>
</div>

<main id="main">
  <div id="loading"><div class="spinner"></div>Loading dashboard...</div>
</main>
<div id="toast-container"></div>
<div id="log-overlay" style="display:none"></div>

<script>
const REFRESH_INTERVAL = 30;
let countdown = REFRESH_INTERVAL;
let timer;
let lastData = null;
let filterText = '';
let statusFilter = null;
let previousFailureIds = new Set();
var ackedFailures = new Set();
// Persist acks in localStorage
try { JSON.parse(localStorage.getItem('ackedFailures') || '[]').forEach(function(id) { ackedFailures.add(id); }); } catch(_) {}
let activeInterval = REFRESH_INTERVAL;

// ── Utilities ──────────────────────────────────
function ago(iso) {
  if (!iso) return '-';
  const s = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (s < 0) return 'just now';
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s/60) + 'm ago';
  if (s < 86400) return Math.floor(s/3600) + 'h ago';
  return Math.floor(s/86400) + 'd ago';
}

function dur(seconds) {
  if (seconds == null) return '-';
  if (seconds < 60) return seconds + 's';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m + 'm ' + s + 's';
}

function durFromDates(start, end) {
  if (!start) return '-';
  const s = Math.floor((new Date(end || Date.now()) - new Date(start)) / 1000);
  return dur(s);
}

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

var JIRA_BASE = '${process.env.JIRA_BASE_URL || ''}';
var JIRA_KEYS = '${process.env.JIRA_PROJECT_KEYS || ''}';
var JIRA_RE = JIRA_KEYS ? new RegExp('\\\\b(' + JIRA_KEYS.split(',').join('|') + ')-\\\\d+', 'g') : null;

function jiraLink(text, inline) {
  var escaped = esc(text);
  if (!JIRA_RE || !JIRA_BASE) return escaped;
  if (inline) {
    return escaped.replace(JIRA_RE, function(m) {
      return '<span class="jira-badge">' + m + '</span>';
    });
  }
  return escaped.replace(JIRA_RE, function(m) {
    return '<a class="jira-link" href="' + JIRA_BASE + m + '" target="_blank" onclick="event.stopPropagation()">' + m + '</a>';
  });
}

function extractJiraKeys(text) {
  if (!JIRA_RE) return [];
  return (text || '').match(JIRA_RE) || [];
}

function statusPill(status) {
  const s = (status || 'unknown').toLowerCase();
  return '<span class="status ' + s + '">' + s + '</span>';
}

function rateClass(pct) {
  return pct >= 80 ? 'high' : pct >= 50 ? 'mid' : 'low';
}

function giteaLink(p) { return '${GITEA_HOST}/' + p; }

// ── Favicon ────────────────────────────────────
function updateFavicon(status) {
  const colors = { ok: '%233fb950', warn: '%23d29922', bad: '%23f85149', neutral: '%23666' };
  const c = colors[status] || colors.neutral;
  document.getElementById('favicon').href =
    "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'>" +
    "<circle cx='50' cy='50' r='40' fill='" + c + "'/></svg>";
}

// ── Browser Notifications ──────────────────────
// ── Sound Alerts (kiosk mode) ─────────────────
var audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch(_) {} }
  return audioCtx;
}

function playTone(freq, duration, type) {
  if (!document.body.classList.contains('kiosk')) return;
  var ctx = getAudioCtx();
  if (!ctx) return;
  var osc = ctx.createOscillator();
  var gain = ctx.createGain();
  osc.type = type || 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.15, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (duration || 0.3));
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(ctx.currentTime);
  osc.stop(ctx.currentTime + (duration || 0.3));
}

function playFailureSound() {
  // Two descending tones — subtle alarm
  playTone(440, 0.15, 'triangle');
  setTimeout(function() { playTone(330, 0.25, 'triangle'); }, 160);
}

function playSuccessSound() {
  // Quick ascending chirp
  playTone(520, 0.1, 'sine');
  setTimeout(function() { playTone(660, 0.15, 'sine'); }, 120);
}

function notifyFailure(run) {
  playFailureSound();
  if (Notification.permission !== 'granted') return;
  new Notification('Build Failed', {
    body: run._repo + ' / ' + run._workflow + '\\n' + (run._commit || '').slice(0, 80),
    icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='40' fill='%23f85149'/></svg>",
    tag: 'gitea-dash-fail-' + run.id,
  });
}

function checkForNewFailures(data) {
  const currentFailureIds = new Set();
  data.pipelines.forEach(p => {
    p.runs.forEach(r => {
      if (r._displayStatus === 'failure') currentFailureIds.add(r.id);
    });
  });
  if (previousFailureIds.size > 0) {
    currentFailureIds.forEach(id => {
      if (!previousFailureIds.has(id)) {
        const run = data.pipelines.flatMap(p => p.runs).find(r => r.id === id);
        if (run) notifyFailure(run);
      }
    });
  }
  previousFailureIds = currentFailureIds;
}

// ── Stats Bar ──────────────────────────────────
function renderStats(stats) {
  const rateColor = stats.globalSuccessRate >= 80 ? 'green' : stats.globalSuccessRate >= 50 ? 'yellow' : 'red';
  return [
    { label: 'Pipelines', value: stats.pipelineCount, sub: stats.repoCount + ' repos', cls: 'purple', scroll: 'sec-pipelines' },
    { label: 'Success Rate', value: stats.globalSuccessRate != null ? stats.globalSuccessRate + '%' : '-', sub: 'last 20 runs/pipeline', cls: rateColor, scroll: 'sec-pipelines' },
    { label: 'Total Runs', value: stats.totalRuns, sub: 'across all repos', cls: '', scroll: 'sec-pipelines' },
    { label: 'Active Now', value: stats.activeRuns, sub: stats.activeRuns ? 'running' : 'idle', cls: stats.activeRuns ? 'yellow' : '', scroll: 'sec-running' },
    { label: 'Branches', value: (stats.orphanBranches || 0) + (stats.staleBranches || 0), sub: (stats.orphanBranches || 0) + ' orphan / ' + (stats.staleBranches || 0) + ' stale', cls: ((stats.orphanBranches || 0) + (stats.staleBranches || 0)) > 0 ? 'red' : 'green', scroll: 'sec-branches' },
    { label: 'Runners', value: (stats.runnersOnline || 0) + '/' + (stats.runnersTotal || 0), sub: (stats.runnersBusy || 0) + ' busy', cls: stats.runnersOnline < stats.runnersTotal ? 'red' : 'green', scroll: 'sec-runners' },
  ].map(s =>
    '<div class="stat-card ' + s.cls + '" data-scroll="' + s.scroll + '">' +
      '<div class="stat-label">' + s.label + '</div>' +
      '<div class="stat-value">' + s.value + '</div>' +
      '<div class="stat-sub">' + s.sub + '</div>' +
    '</div>'
  ).join('');
}

// ── Filter Tags ────────────────────────────────
function renderFilterTags(data) {
  const hasFailures = data.pipelines.some(p => p.runs[0]?._displayStatus === 'failure');
  const hasRunning = data.running.length > 0;
  let html = '';
  html += '<span class="filter-tag' + (statusFilter === 'failure' ? ' active-red' : '') + '" data-filter="failure">Failed</span>';
  html += '<span class="filter-tag' + (statusFilter === 'success' ? ' active-green' : '') + '" data-filter="success">Passing</span>';
  html += '<span class="filter-tag' + (statusFilter === 'running' ? ' active' : '') + '" data-filter="running">Running</span>';
  var flakyCount = data.pipelines.filter(function(p) { return p.isFlaky; }).length;
  if (flakyCount > 0) {
    html += '<span class="filter-tag' + (statusFilter === 'flaky' ? ' active' : '') + '" data-filter="flaky" style="' + (statusFilter !== 'flaky' ? 'border-color:rgba(210,153,34,0.2);color:var(--yellow)' : 'background:var(--yellow-glow);border-color:rgba(210,153,34,0.3);color:var(--yellow)') + '">Flaky ' + flakyCount + '</span>';
  }
  return html;
}

function toggleStatusFilter(s) {
  statusFilter = statusFilter === s ? null : s;
  if (lastData) renderAll(lastData);
}

// ── Status Buttons (repo health grid) ──────────
function renderStatusGrid(pipelines, sonarGates) {
  // Detect duplicate repo names to emphasize workflow
  var repoCount = {};
  pipelines.forEach(function(p) { var r = p.repo.split('/')[1] || p.repo; repoCount[r] = (repoCount[r] || 0) + 1; });

  return pipelines.map((p, i) => {
    const latest = p.runs[0];
    const st = (latest?._displayStatus || 'unknown').toLowerCase();
    const repoShort = p.repo.split('/')[1] || p.repo;
    const isDupe = repoCount[repoShort] > 1;
    const href = latest?.html_url || giteaLink(p.repo + '/actions');
    var sonarHtml = renderSonarBadge(repoShort, sonarGates);
    return '<a class="status-btn sb-' + st + '" href="' + href + '" target="_blank" title="' + esc(repoShort) + ' / ' + esc(p.workflow) + (sonarHtml ? ' [SonarQube]' : '') + '">' +
      '<div class="sb-dot"></div>' +
      '<div class="sb-info">' +
        '<div class="sb-name">' + esc(repoShort) + '</div>' +
        '<div class="sb-workflow' + (isDupe ? ' sb-workflow-bold' : '') + '">' + esc(p.workflow.replace(/\\.ya?ml$/, '')) + '</div>' +
      '</div>' +
      '<div class="sb-popover">' +
        '<div class="sb-pop-row"><span class="sb-pop-label">Status</span><span class="sb-pop-val">' + statusPill(st) + '</span></div>' +
        '<div class="sb-pop-row"><span class="sb-pop-label">Run</span><span class="sb-pop-val">#' + (latest?.run_number || '-') + '</span></div>' +
        '<div class="sb-pop-row"><span class="sb-pop-label">Trigger</span><span class="sb-pop-val">' + esc(latest?.event || '-') + '</span></div>' +
        '<div class="sb-pop-row"><span class="sb-pop-label">Duration</span><span class="sb-pop-val">' + (latest?._duration != null ? dur(latest._duration) : '-') + '</span></div>' +
        '<div class="sb-pop-row"><span class="sb-pop-label">When</span><span class="sb-pop-val">' + ago(latest?._started) + '</span></div>' +
        (p.successRate != null ? '<div class="sb-pop-row"><span class="sb-pop-label">Success Rate</span><span class="sb-pop-val rate-pct ' + rateClass(p.successRate) + '">' + p.successRate + '%</span></div>' : '') +
        (sonarHtml ? '<div class="sb-pop-row"><span class="sb-pop-label">Quality</span><span class="sb-pop-val">' + sonarHtml + '</span></div>' : '') +
        '<div class="sb-pop-commit" title="' + esc(latest?._commit) + '">' + (latest?._sha ? '<span class="sha">' + latest._sha + '</span> ' : '') + esc((latest?._commit || '').slice(0, 70)) + '</div>' +
      '</div>' +
    '</a>';
  }).join('');
}

// Event delegation
document.addEventListener('click', (e) => {
  // Filter tag click delegation
  const tag = e.target.closest('[data-filter]');
  if (tag) { toggleStatusFilter(tag.dataset.filter); }
  // Section collapse delegation
  const sec = e.target.closest('[data-section]');
  if (sec) { toggleSection(sec.dataset.section); }
  // Log viewer trigger
  const logTrig = e.target.closest('.log-trigger');
  if (logTrig) {
    e.preventDefault();
    openLogViewer(logTrig.dataset.owner, logTrig.dataset.repo, logTrig.dataset.runId, logTrig.dataset.runNum, logTrig.dataset.workflow);
  }
  // Stat card scroll-to-section
  const statCard = e.target.closest('[data-scroll]');
  if (statCard) {
    var scrollTarget = statCard.dataset.scroll;
    // Navigate to page if needed
    if (scrollTarget === 'sec-pipelines' && activePage !== 'pipelines') { activePage = 'pipelines'; if (lastData) renderAll(lastData); }
    if (scrollTarget === 'sec-failures' && activePage !== 'failures') { activePage = 'failures'; if (lastData) renderAll(lastData); }
    var target = document.getElementById(scrollTarget);
    if (target) {
      target.classList.remove('collapsed');
      collapsedSections[scrollTarget] = false;
      try { localStorage.setItem('collapsedSections', JSON.stringify(collapsedSections)); } catch(_) {}
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  // Merge sort
  var mergeSort = e.target.closest('[data-merge-sort]');
  if (mergeSort) {
    var col = mergeSort.dataset.mergeSort;
    if (mergeSortCol === col) mergeSortDir = mergeSortDir === 'asc' ? 'desc' : 'asc';
    else { mergeSortCol = col; mergeSortDir = col === 'merged' || col === 'pr' ? 'desc' : 'asc'; }
    if (lastData) renderAll(lastData); return;
  }
  // Merge load more
  if (e.target.id === 'merge-load-more') { mergeVisibleCount += 30; if (lastData) renderAll(lastData); return; }
  // Failure sort
  var failSort = e.target.closest('[data-fail-sort]');
  if (failSort) {
    var col = failSort.dataset.failSort;
    if (failSortCol === col) failSortDir = failSortDir === 'asc' ? 'desc' : 'asc';
    else { failSortCol = col; failSortDir = col === 'when' || col === 'run' || col === 'duration' ? 'desc' : 'asc'; }
    if (lastData) renderAll(lastData); return;
  }
  // Failure filter ack toggle
  var failAck = e.target.closest('[data-fail-ack]');
  if (failAck) { failFilterAck = failAck.dataset.failAck; failVisibleCount = 20; if (lastData) renderAll(lastData); return; }
  // Ack all visible failures
  if (e.target.id === 'ack-all-btn') {
    if (lastData) {
      var filtered = filterFailures(lastData.recentFailures);
      filtered.slice(0, failVisibleCount).forEach(function(r) { ackedFailures.add(r.id); });
      try { localStorage.setItem('ackedFailures', JSON.stringify([...ackedFailures])); } catch(_) {}
      renderAll(lastData);
    }
    return;
  }
  // Failure load more
  if (e.target.id === 'fail-load-more') { failVisibleCount += 20; if (lastData) renderAll(lastData); return; }
  // Page nav switching
  var navLink = e.target.closest('[data-page]');
  if (navLink) {
    e.preventDefault();
    activePage = navLink.dataset.page;
    if (activePage === 'failures') failVisibleCount = 20;
    if (activePage === 'merges') mergeVisibleCount = 30;
    window.location.hash = activePage === 'dashboard' ? '' : activePage;
    if (lastData) renderAll(lastData);
    window.scrollTo(0, 0);
    return;
  }
  // Re-run workflow
  var rerunBtn = e.target.closest('[data-rerun-owner]');
  if (rerunBtn) {
    e.stopPropagation();
    rerunBtn.disabled = true;
    rerunBtn.textContent = '...';
    fetch('/api/rerun/' + rerunBtn.dataset.rerunOwner + '/' + rerunBtn.dataset.rerunRepo + '/' + rerunBtn.dataset.rerunWorkflow, { method: 'POST' })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        if (d.ok) { rerunBtn.textContent = 'queued'; rerunBtn.className = 'rerun-btn rerun-ok'; showToast('Re-run triggered', rerunBtn.dataset.rerunRepo + ' / ' + rerunBtn.dataset.rerunWorkflow, 'green'); setTimeout(loadData, 2000); }
        else { rerunBtn.textContent = 'failed'; rerunBtn.className = 'rerun-btn rerun-fail'; }
      })
      .catch(function() { rerunBtn.textContent = 'error'; rerunBtn.className = 'rerun-btn rerun-fail'; });
    return;
  }
  // Ack failure
  const ackBtn = e.target.closest('[data-ack-id]');
  if (ackBtn) {
    var id = parseInt(ackBtn.dataset.ackId);
    if (ackedFailures.has(id)) { ackedFailures.delete(id); } else { ackedFailures.add(id); }
    try { localStorage.setItem('ackedFailures', JSON.stringify([...ackedFailures])); } catch(_) {}
    if (lastData) renderAll(lastData);
  }
});

// ── PR Section ─────────────────────────────────
function renderPRs(prs) {
  if (!prs.length) return '<div class="empty">No open pull requests</div>';
  return '<table>' +
    '<thead><tr><th>Repo</th><th>PR</th><th>Title</th><th>Branch</th><th>Author</th><th>Comments</th><th>Conversations</th><th>Age</th></tr></thead>' +
    '<tbody>' + prs.map(function(pr) {
      var unres = pr._unresolved || 0;
      var res = pr._resolved || 0;
      var convHtml = '';
      if (unres + res > 0) {
        convHtml = '<span style="font-size:10px">';
        if (unres > 0) convHtml += '<span style="color:var(--red);font-weight:600" title="' + unres + ' unresolved">' + unres + ' open</span>';
        if (unres > 0 && res > 0) convHtml += '<span style="color:var(--dim2);margin:0 3px">/</span>';
        if (res > 0) convHtml += '<span style="color:var(--green);font-weight:600" title="' + res + ' resolved">' + res + ' done</span>';
        convHtml += '</span>';
      } else {
        convHtml = '<span style="color:var(--dim2)">-</span>';
      }
      return '<tr>' +
        '<td class="repo"><a href="' + giteaLink(pr._repo) + '" target="_blank">' + esc(pr._repo.split('/')[1]) + '</a></td>' +
        '<td><a href="' + (pr.html_url || pr.url || '#') + '" target="_blank" style="color:var(--accent);text-decoration:none;font-weight:500">#' + pr.number + '</a></td>' +
        '<td class="pr-title"><a href="' + (pr.html_url || pr.url || '#') + '" target="_blank">' + esc(pr.title) + '</a></td>' +
        '<td><span class="branch">' + esc(pr.head?.ref || '?') + '</span>' +
          (extractJiraKeys(pr.head?.ref).length ? ' <a class="jira-link" href="' + JIRA_BASE + extractJiraKeys(pr.head?.ref)[0] + '" target="_blank">' + extractJiraKeys(pr.head?.ref)[0] + '</a>' : '') + '</td>' +
        '<td class="author">' + esc(pr.user?.login || '?') + '</td>' +
        '<td style="text-align:center">' + ((pr.comments || 0) > 0 ? '<span style="color:var(--accent);font-weight:600;font-size:11px">' + pr.comments + '</span>' : '<span style="color:var(--dim2)">-</span>') + '</td>' +
        '<td style="text-align:center">' + convHtml + '</td>' +
        '<td class="age">' + ago(pr.created_at || pr.created) + '</td>' +
      '</tr>';
    }).join('') + '</tbody></table>';
}

// ── Running Section ────────────────────────────
function renderActionRow(r, isRecent) {
  var parts = r._repo.split('/');
  var isQueued = r.status === 'waiting' || r.status === 'queued';
  var isFailed = r._displayStatus === 'failure';
  var queueTime = isQueued ? durFromDates(r._started || r.created_at) : '';
  return '<tr>' +
    '<td class="repo"><a href="' + giteaLink(r._repo) + '" target="_blank">' + esc(r._repo.split('/')[1]) + '</a></td>' +
    '<td class="workflow-name"><a href="' + giteaLink(r._repo + '/actions') + '" target="_blank">' + esc(r._workflow) + '</a></td>' +
    '<td class="run-num"><a href="#" class="log-trigger" data-owner="' + esc(parts[0]) + '" data-repo="' + esc(parts[1]) + '" data-run-id="' + r.id + '" data-run-num="' + (r.run_number || 0) + '" data-workflow="' + esc(r._workflow || '') + '">#' + (r.run_number || '?') + ' &#x1F4CB;</a></td>' +
    '<td class="commit-msg" title="' + esc(r._commit) + '">' + jiraLink((r._commit || '').slice(0, 60)) + '</td>' +
    '<td>' + statusPill(r._displayStatus) +
      (isRecent ? ' <span class="recent-tag">just now</span>' : '') +
      (isQueued ? ' <span class="queue-time">' + queueTime + '</span>' : '') +
    '</td>' +
    '<td class="duration">' +
      (r._duration != null ? dur(r._duration) : durFromDates(r._started)) +
      (isFailed ? ' <button class="rerun-btn" data-rerun-owner="' + esc(parts[0]) + '" data-rerun-repo="' + esc(parts[1]) + '" data-rerun-workflow="' + esc(r._workflow || '') + '">re-run</button>' : '') +
    '</td>' +
  '</tr>';
}

function renderRunning(running, recentlyCompleted) {
  if (!running.length && !recentlyCompleted.length) return '<div class="empty">All quiet - no actions running</div>';
  // Deduplicate: don't show recently completed if also in running
  var runningIds = new Set(running.map(r => r.id));
  var recent = (recentlyCompleted || []).filter(r => !runningIds.has(r.id));
  var allRows = running.concat(recent);

  // Queue warning banner
  var queued = running.filter(r => r.status === 'waiting' || r.status === 'queued');
  var queueBanner = '';
  if (queued.length > 0) {
    queueBanner = '<div class="queue-warn">' + queued.length + ' job' + (queued.length > 1 ? 's' : '') + ' waiting in queue — check runner availability</div>';
  }

  return queueBanner + '<table>' +
    '<thead><tr><th>Repo</th><th>Workflow</th><th>Run</th><th>Commit</th><th>Status</th><th>Duration</th></tr></thead>' +
    '<tbody>' + allRows.map(r => renderActionRow(r, !runningIds.has(r.id) && recent.includes(r))).join('') + '</tbody></table>';
}

// ── Pipeline History ───────────────────────────
function renderPipelines(pipelines, sonarGates) {
  if (!pipelines.length) return '<div class="empty">No pipeline runs found</div>';
  return '<table>' +
    '<thead><tr><th>Pipeline</th><th>Build History</th><th>Rate</th><th>Avg</th><th>Trend</th><th>Freq</th><th>MTTR</th><th>Last Commit</th><th>Last Run</th></tr></thead>' +
    '<tbody>' + pipelines.map(p => {
      const latestRun = p.runs[0];
      const rCls = rateClass(p.successRate || 0);

      // Build history blocks (newest on right)
      const blocks = [...p.runs].reverse();
      var repoParts = p.repo.split('/');
      const blockHtml = blocks.map(r =>
        '<a class="tt-wrap" href="' + (r.html_url || giteaLink(p.repo + '/actions')) + '" target="_blank" style="text-decoration:none;cursor:pointer">' +
          '<div class="build-block ' + (r._displayStatus || 'unknown').toLowerCase() + '"></div>' +
          '<div class="tt">' +
            '<div class="tt-status">#' + (r.run_number || '?') + ' ' + (r._displayStatus || 'unknown') + '</div>' +
            '<div class="tt-commit">' + esc((r._commit || '').slice(0, 80)) + '</div>' +
            '<div class="tt-meta">' + ago(r._started) + (r._duration != null ? ' / ' + dur(r._duration) : '') + '</div>' +
          '</div>' +
        '</a>'
      ).join('');
      // Pad empty blocks
      const padCount = 10 - blocks.length;
      const padHtml = Array(padCount).fill('<div class="build-block empty"></div>').join('');

      // Success rate bar
      const rateHtml = p.successRate != null
        ? '<div class="rate-bar">' +
            '<div class="rate-track"><div class="rate-fill ' + rCls + '" style="width:' + p.successRate + '%"></div></div>' +
            '<span class="rate-pct ' + rCls + '">' + p.successRate + '%</span>' +
          '</div>'
        : '<span class="dim">-</span>';

      return '<tr>' +
        '<td>' +
          '<div class="workflow-name"><a href="' + giteaLink(p.repo + '/actions') + '" target="_blank">' + esc(p.repo.split('/')[1]) + '</a>' +
            (p.isFlaky ? '<span class="flaky-badge">flaky</span>' : '') +
            renderSonarBadge(p.repo.split('/')[1], sonarGates) +
          '</div>' +
          '<div style="color:var(--dim);font-size:10px;margin-top:2px">' + esc(p.workflow) + '</div>' +
        '</td>' +
        '<td><div class="build-blocks">' + padHtml + blockHtml + '</div></td>' +
        '<td>' + rateHtml + '</td>' +
        '<td class="duration">' + (p.avgDuration != null ? dur(p.avgDuration) : '-') + '</td>' +
        '<td>' + renderDurTrend(p.runs) + '</td>' +
        '<td>' + renderFreqSpark(p.weekBuckets) + '</td>' +
        '<td>' + renderMttr(p.mttr) + '</td>' +
        '<td class="commit-msg"><a href="' + (latestRun?.html_url || '#') + '" target="_blank" title="' + esc(latestRun?._commit) + '">' +
          (latestRun?._sha ? '<span class="sha">' + latestRun._sha + '</span> ' : '') +
          jiraLink((latestRun?._commit || '').slice(0, 50), true) +
        '</a></td>' +
        '<td class="age">' + ago(latestRun?._started) + '</td>' +
      '</tr>';
    }).join('') + '</tbody></table>';
}

// ── Recent Failures ────────────────────────────
function renderFailures(failures) {
  if (!failures.length) return '';
  return '<div style="padding:12px 16px">' +
    failures.map(r => {
      var isAcked = ackedFailures.has(r.id);
      return '<div class="failure-row' + (isAcked ? ' acked' : '') + '">' +
        '<span class="failure-repo">' + esc(r._repo.split('/')[1]) + ' / ' + esc(r._workflow) + '</span>' +
        '<span class="failure-msg"><a href="' + (r.html_url || '#') + '" target="_blank">' +
          '#' + (r.run_number || '?') + ' ' + jiraLink((r._commit || '').slice(0, 60), true) + '</a></span>' +
        '<span class="failure-time">' + ago(r._started) + '</span>' +
        '<button class="rerun-btn" data-rerun-owner="' + esc(r._repo.split('/')[0]) + '" data-rerun-repo="' + esc(r._repo.split('/')[1]) + '" data-rerun-workflow="' + esc(r._workflow || '') + '">re-run</button>' +
        '<button class="failure-ack" data-ack-id="' + r.id + '">' + (isAcked ? 'acked' : 'ack') + '</button>' +
      '</div>';
    }).join('') + '</div>';
}

// ── Expanded Failures (full page) ─────────────
var failFilterText = '';
var failFilterAck = 'all'; // 'all', 'unacked', 'acked'
var failVisibleCount = 20;
var failSortCol = 'when'; // 'repo', 'workflow', 'run', 'commit', 'branch', 'actor', 'duration', 'when'
var failSortDir = 'desc'; // 'asc' or 'desc'

function failSortKey(r, col) {
  switch (col) {
    case 'repo': return (r._repo || '').toLowerCase();
    case 'workflow': return (r._workflow || '').toLowerCase();
    case 'run': return r.run_number || 0;
    case 'commit': return (r._commit || '').toLowerCase();
    case 'branch': return (r._branch || '').toLowerCase();
    case 'actor': return (r._actor || '').toLowerCase();
    case 'duration': return r._duration || 0;
    case 'when': return new Date(r._started || 0).getTime();
    default: return 0;
  }
}

function filterFailures(failures) {
  var filtered = failures.slice();
  if (failFilterText) {
    var q = failFilterText.toLowerCase();
    filtered = filtered.filter(function(r) {
      return (r._repo || '').toLowerCase().includes(q) ||
        (r._workflow || '').toLowerCase().includes(q) ||
        (r._commit || '').toLowerCase().includes(q) ||
        (r._branch || '').toLowerCase().includes(q) ||
        (r._actor || '').toLowerCase().includes(q);
    });
  }
  if (failFilterAck === 'unacked') filtered = filtered.filter(function(r) { return !ackedFailures.has(r.id); });
  if (failFilterAck === 'acked') filtered = filtered.filter(function(r) { return ackedFailures.has(r.id); });
  // Sort
  filtered.sort(function(a, b) {
    var av = failSortKey(a, failSortCol);
    var bv = failSortKey(b, failSortCol);
    var cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
    return failSortDir === 'asc' ? cmp : -cmp;
  });
  return filtered;
}

function renderFailureRow(r) {
  var parts = r._repo.split('/');
  var isAcked = ackedFailures.has(r.id);
  return '<tr class="' + (isAcked ? 'acked' : '') + '">' +
    '<td class="repo"><a href="' + giteaLink(r._repo) + '" target="_blank">' + esc(parts[1]) + '</a></td>' +
    '<td class="workflow-name"><a href="' + giteaLink(r._repo + '/actions') + '" target="_blank">' + esc(r._workflow) + '</a></td>' +
    '<td class="run-num"><a href="#" class="log-trigger" data-owner="' + esc(parts[0]) + '" data-repo="' + esc(parts[1]) + '" data-run-id="' + r.id + '" data-run-num="' + (r.run_number || 0) + '" data-workflow="' + esc(r._workflow || '') + '">#' + (r.run_number || '?') + ' &#x1F4CB;</a></td>' +
    '<td class="commit-msg" title="' + esc(r._commit) + '">' + jiraLink((r._commit || '').slice(0, 50)) + '</td>' +
    '<td><span class="branch">' + esc(r._branch || '-') + '</span>' +
      (extractJiraKeys(r._branch).length ? ' <a class="jira-link" href="' + JIRA_BASE + extractJiraKeys(r._branch)[0] + '" target="_blank">' + extractJiraKeys(r._branch)[0] + '</a>' : '') +
    '</td>' +
    '<td class="author">' + esc(r._actor || '-') + '</td>' +
    '<td class="duration">' + (r._duration != null ? dur(r._duration) : '-') + '</td>' +
    '<td class="age">' + ago(r._started) + '</td>' +
    '<td><button class="rerun-btn" data-rerun-owner="' + esc(parts[0]) + '" data-rerun-repo="' + esc(parts[1]) + '" data-rerun-workflow="' + esc(r._workflow || '') + '">re-run</button></td>' +
    '<td><button class="failure-ack" data-ack-id="' + r.id + '">' + (isAcked ? 'acked' : 'ack') + '</button></td>' +
  '</tr>';
}

function renderFailuresExpanded(failures) {
  var filtered = filterFailures(failures);
  var visible = filtered.slice(0, failVisibleCount);
  var hasMore = filtered.length > failVisibleCount;

  function sortHdr(label, col) {
    var cls = 'sortable' + (failSortCol === col ? ' sort-' + failSortDir : '');
    return '<th class="' + cls + '" data-fail-sort="' + col + '">' + label + '</th>';
  }

  var unackedVisible = visible.filter(function(r) { return !ackedFailures.has(r.id); }).length;
  var html = '<div class="fail-filters">' +
    '<input type="text" class="fail-filter-input" id="fail-filter-input" placeholder="Search failures..." value="' + esc(failFilterText) + '" />' +
    '<span class="fail-filter-tag' + (failFilterAck === 'all' ? ' active' : '') + '" data-fail-ack="all">All</span>' +
    '<span class="fail-filter-tag' + (failFilterAck === 'unacked' ? ' active-red' : '') + '" data-fail-ack="unacked">Unacked</span>' +
    '<span class="fail-filter-tag' + (failFilterAck === 'acked' ? ' active' : '') + '" data-fail-ack="acked">Acked</span>' +
    (unackedVisible > 0 ? '<button class="ack-all-btn" id="ack-all-btn">Ack All (' + unackedVisible + ')</button>' : '') +
    '<span class="fail-count">' + visible.length + ' of ' + filtered.length + ' failures' + (filtered.length !== failures.length ? ' (' + failures.length + ' total)' : '') + '</span>' +
  '</div>';

  if (!filtered.length) return html + '<div class="empty">No failures match filters</div>';

  html += '<table>' +
    '<thead><tr>' + sortHdr('Repo', 'repo') + sortHdr('Workflow', 'workflow') + sortHdr('Run', 'run') + '<th>Commit</th>' + sortHdr('Branch', 'branch') + sortHdr('Actor', 'actor') + sortHdr('Duration', 'duration') + sortHdr('When', 'when') + '<th></th><th></th></tr></thead>' +
    '<tbody>' + visible.map(renderFailureRow).join('') + '</tbody></table>';

  if (hasMore) {
    html += '<div style="text-align:center;padding:16px"><button class="rerun-btn" id="fail-load-more" style="padding:6px 24px;font-size:11px">Load more (' + (filtered.length - failVisibleCount) + ' remaining)</button></div>';
  }

  return html;
}

// ── Branch Health ──────────────────────────────
function renderBranchHealth(branchHealth) {
  if (!branchHealth.length) return '<div class="empty">No non-default branches found</div>';

  // Summary bar
  const totalOrphans = branchHealth.reduce((s, r) => s + r.orphans.length, 0);
  const totalStale = branchHealth.reduce((s, r) => s + r.staleMerged.length, 0);
  const totalActive = branchHealth.reduce((s, r) => s + r.active.length, 0);

  let html = '<div class="branch-summary">' +
    '<span class="branch-summary-item"><span class="branch-summary-dot orange"></span>' + totalOrphans + ' orphan' + (totalOrphans !== 1 ? 's' : '') + ' (no PR)</span>' +
    '<span class="branch-summary-item"><span class="branch-summary-dot red"></span>' + totalStale + ' stale (merged, not deleted)</span>' +
    '<span class="branch-summary-item"><span class="branch-summary-dot green"></span>' + totalActive + ' with open PR</span>' +
  '</div>';

  html += '<div class="branch-grid">';
  html += branchHealth.map(repo => {
    const allBranches = [...repo.staleMerged, ...repo.orphans, ...repo.active];
    return '<div class="branch-card">' +
      '<div class="branch-card-header">' +
        '<span class="branch-card-repo"><a href="' + giteaLink(repo.repo) + '" target="_blank">' + esc(repo.repo.split('/')[1]) + '</a></span>' +
        '<span class="branch-count">' + repo.totalBranches + ' branch' + (repo.totalBranches !== 1 ? 'es' : '') + '</span>' +
      '</div>' +
      '<div class="branch-list">' +
        allBranches.map(b => {
          var ageCls = b.ageDays != null ? (b.ageDays < 7 ? 'age-green' : b.ageDays < 30 ? 'age-yellow' : 'age-red') : '';
          return '<div class="branch-item ' + b.status + '">' +
            '<span class="branch-indicator"></span>' +
            '<span class="branch-name"><a href="' + giteaLink(repo.repo + '/src/branch/' + encodeURIComponent(b.name)) + '" target="_blank">' + esc(b.name) + '</a></span>' +
            (extractJiraKeys(b.name).length ? ' <a class="jira-link" href="' + JIRA_BASE + extractJiraKeys(b.name)[0] + '" target="_blank">' + extractJiraKeys(b.name)[0] + '</a>' : '') +
            (b.status === 'orphan' ? '<span class="branch-tag orphan">no PR</span>' :
             b.status === 'stale-merged' ? '<span class="branch-tag stale">merged</span>' :
             '<span class="branch-tag pr">has PR</span>') +
            '<span class="branch-age ' + ageCls + '">' + (b.ageDays != null ? b.ageDays + 'd' : '-') + '</span>' +
          '</div>';
        }).join('') +
      '</div>' +
    '</div>';
  }).join('');
  html += '</div>';

  return html;
}

// ── Merges Page ───────────────────────────────
var mergeFilterText = '';
var mergeRepoFilter = '';
var mergeDateFrom = '';
var mergeDateTo = '';
var mergeVisibleCount = 30;
var mergeSortCol = 'merged';
var mergeSortDir = 'desc';

function mergeSortKey(m, col) {
  switch (col) {
    case 'repo': return (m._repo || '').toLowerCase();
    case 'pr': return m.number || 0;
    case 'title': return (m.title || '').toLowerCase();
    case 'branch': return (m.branch || '').toLowerCase();
    case 'author': return (m.author || '').toLowerCase();
    case 'merged': return new Date(m.mergedAt || 0).getTime();
    default: return 0;
  }
}

function filterMerges(merges) {
  var filtered = merges.slice();
  if (mergeFilterText) {
    var q = mergeFilterText.toLowerCase();
    filtered = filtered.filter(function(m) {
      return (m._repo || '').toLowerCase().includes(q) ||
        (m.title || '').toLowerCase().includes(q) ||
        (m.branch || '').toLowerCase().includes(q) ||
        (m.author || '').toLowerCase().includes(q) ||
        (m.body || '').toLowerCase().includes(q) ||
        ('#' + m.number).includes(q);
    });
  }
  if (mergeRepoFilter) {
    filtered = filtered.filter(function(m) { return m._repo === mergeRepoFilter; });
  }
  if (mergeDateFrom) {
    var from = new Date(mergeDateFrom).getTime();
    filtered = filtered.filter(function(m) { return new Date(m.mergedAt).getTime() >= from; });
  }
  if (mergeDateTo) {
    var to = new Date(mergeDateTo + 'T23:59:59').getTime();
    filtered = filtered.filter(function(m) { return new Date(m.mergedAt).getTime() <= to; });
  }
  filtered.sort(function(a, b) {
    var av = mergeSortKey(a, mergeSortCol);
    var bv = mergeSortKey(b, mergeSortCol);
    var cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
    return mergeSortDir === 'asc' ? cmp : -cmp;
  });
  return filtered;
}

function renderMergeRow(m) {
  var repoShort = m._repo.split('/')[1] || m._repo;
  var mergedDate = m.mergedAt ? new Date(m.mergedAt) : null;
  var dateStr = mergedDate ? mergedDate.toLocaleDateString('en-US', { month:'short', day:'numeric' }) + ' ' + mergedDate.toLocaleTimeString('en-US', { hour:'2-digit', minute:'2-digit' }) : '-';
  return '<tr>' +
    '<td class="repo"><a href="' + giteaLink(m._repo) + '" target="_blank">' + esc(repoShort) + '</a></td>' +
    '<td><a href="' + (m.htmlUrl || '#') + '" target="_blank" style="color:var(--accent);text-decoration:none;font-weight:500">#' + m.number + '</a></td>' +
    '<td style="max-width:350px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(m.title) + '">' + jiraLink(m.title) + '</td>' +
    '<td><span class="branch">' + esc(m.branch) + '</span></td>' +
    '<td>' + (extractJiraKeys(m.branch).length || extractJiraKeys(m.title).length ? '<a class="jira-link" href="' + JIRA_BASE + (extractJiraKeys(m.branch)[0] || extractJiraKeys(m.title)[0]) + '" target="_blank">' + (extractJiraKeys(m.branch)[0] || extractJiraKeys(m.title)[0]) + '</a>' : '') + '</td>' +
    '<td class="author">' + esc(m.author) + '</td>' +
    '<td style="white-space:nowrap;font-size:11px">' + dateStr + '</td>' +
    '<td class="sha" style="font-size:10px">' + (m.sha || '-') + '</td>' +
  '</tr>';
}

function renderMergesPage(mergedPRs) {
  if (!mergedPRs) return '<div class="empty">No merge data</div>';
  var filtered = filterMerges(mergedPRs);
  var visible = filtered.slice(0, mergeVisibleCount);
  var hasMore = filtered.length > mergeVisibleCount;

  // Unique repos for dropdown
  var repos = {};
  mergedPRs.forEach(function(m) { repos[m._repo] = true; });
  var repoOptions = Object.keys(repos).sort().map(function(r) {
    return '<option value="' + esc(r) + '"' + (mergeRepoFilter === r ? ' selected' : '') + '>' + esc(r.split('/')[1]) + '</option>';
  }).join('');

  function sortHdr(label, col) {
    var cls = 'sortable' + (mergeSortCol === col ? ' sort-' + mergeSortDir : '');
    return '<th class="' + cls + '" data-merge-sort="' + col + '">' + label + '</th>';
  }

  var html = '<div class="merge-filters">' +
    '<input type="text" class="merge-filter-input" id="merge-filter-input" placeholder="Search merges..." value="' + esc(mergeFilterText) + '" />' +
    '<select class="merge-repo-filter" id="merge-repo-filter"><option value="">All repos</option>' + repoOptions + '</select>' +
    '<span class="merge-date-label">From</span><input type="date" class="merge-date-input" id="merge-date-from" value="' + mergeDateFrom + '" />' +
    '<span class="merge-date-label">To</span><input type="date" class="merge-date-input" id="merge-date-to" value="' + mergeDateTo + '" />' +
    '<span class="merge-count">' + visible.length + ' of ' + filtered.length + ' merges' + (filtered.length !== mergedPRs.length ? ' (' + mergedPRs.length + ' total)' : '') + '</span>' +
  '</div>';

  if (!filtered.length) return html + '<div class="empty">No merges match filters</div>';

  html += '<table>' +
    '<thead><tr>' + sortHdr('Repo', 'repo') + sortHdr('PR', 'pr') + sortHdr('Title', 'title') + sortHdr('Branch', 'branch') + '<th>Jira</th>' + sortHdr('Author', 'author') + sortHdr('Merged', 'merged') + '<th>SHA</th></tr></thead>' +
    '<tbody>' + visible.map(renderMergeRow).join('') + '</tbody></table>';

  if (hasMore) {
    html += '<div style="text-align:center;padding:16px"><button class="rerun-btn" id="merge-load-more" style="padding:6px 24px;font-size:11px">Load more (' + (filtered.length - mergeVisibleCount) + ' remaining)</button></div>';
  }

  return html;
}

// ── Runner Health ─────────────────────────────
function renderRunners(runners) {
  if (!runners || !runners.length) return '<div class="empty">No runners found</div>';
  // Sort: online first, then by name
  var sorted = runners.slice().sort(function(a, b) {
    if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return '<div class="runner-grid">' +
    sorted.map(function(r) {
      var cls = r.status === 'online' ? 'online' : 'offline';
      if (r.busy) cls += ' busy';
      var statusText = r.busy ? 'busy' : r.status;
      return '<div class="runner-card ' + cls + '">' +
        '<div class="runner-dot"></div>' +
        '<div>' +
          '<div class="runner-name">' + esc(r.name) + '</div>' +
          '<div class="runner-labels">' +
            r.labels.map(function(l) { return '<span class="runner-label">' + esc(l) + '</span>'; }).join('') +
          '</div>' +
          '<div class="runner-status-text">' + statusText + '</div>' +
        '</div>' +
      '</div>';
    }).join('') +
  '</div>';
}

// ── Filtering ──────────────────────────────────
function applyFilters(data) {
  let pipelines = data.pipelines;
  if (filterText) {
    const q = filterText.toLowerCase();
    pipelines = pipelines.filter(p =>
      p.repo.toLowerCase().includes(q) || p.workflow.toLowerCase().includes(q)
    );
  }
  if (statusFilter) {
    pipelines = pipelines.filter(p => {
      if (statusFilter === 'flaky') return p.isFlaky;
      const latest = p.runs[0]?._displayStatus;
      if (statusFilter === 'running') return p.runs.some(r => r.status === 'running');
      return latest === statusFilter;
    });
  }
  return { ...data, pipelines };
}

// ── Main Render ────────────────────────────────
function renderAll(data) {
  lastData = data;
  const filtered = applyFilters(data);

  // Header status
  const statusEl = document.getElementById('header-status');
  const hasRunning = data.running.length > 0;
  const hasFailures = data.recentFailures.some(function(r) { return !ackedFailures.has(r.id); });
  if (hasRunning) {
    statusEl.className = 'header-status warn';
    statusEl.textContent = data.running.length + ' running';
    updateFavicon('warn');
  } else if (hasFailures) {
    statusEl.className = 'header-status bad';
    statusEl.textContent = 'failures detected';
    updateFavicon('bad');
  } else {
    statusEl.className = 'header-status ok';
    statusEl.textContent = 'all systems go';
    updateFavicon('ok');
  }

  // Stats
  document.getElementById('stats-bar').innerHTML = renderStats(data.stats);

  // Filter tags
  document.getElementById('filter-tags').innerHTML = renderFilterTags(data);
  renderTabs(data._tabs || []);

  // Status grid
  document.getElementById('status-grid').innerHTML = renderStatusGrid(data.pipelines, data.sonarGates);
  document.getElementById('status-grid-count').textContent = data.pipelines.length;

  // Runners (top section)
  if (data.runners && data.runners.length) {
    var offlineCount = data.runners.filter(function(r) { return r.status !== 'online'; }).length;
    var busyCount = data.runners.filter(function(r) { return r.busy; }).length;
    document.getElementById('runners-body').innerHTML = renderRunners(data.runners);
    var rBadge = document.getElementById('runners-badge');
    rBadge.textContent = (data.runners.length - offlineCount) + '/' + data.runners.length + ' online';
    rBadge.className = 'badge' + (offlineCount > 0 ? ' red' : '');
  }

  // Deploy timeline
  document.getElementById('timeline-wrap').innerHTML = renderTimeline(data.pipelines);

  // Fetched time
  document.getElementById('fetched-at').textContent = ago(data.fetchedAt);
  var profileEl = document.getElementById('profile-label');
  if (data._uid) {
    profileEl.innerHTML = '<a href="' + giteaLink(data._uid) + '" target="_blank" class="profile-link">' + esc(data._uid) + '</a>';
  } else {
    profileEl.textContent = 'no profile';
  }

  // Main content
  const main = document.getElementById('main');
  let html = '';

  // Update header nav badges
  var unacked = data.recentFailures.filter(function(r) { return !ackedFailures.has(r.id); }).length;
  var failBadge = document.getElementById('nav-fail-badge');
  var pipeBadge = document.getElementById('nav-pipe-badge');
  if (failBadge) { failBadge.textContent = unacked > 0 ? unacked : data.recentFailures.length; failBadge.className = 'nav-badge' + (unacked > 0 ? ' red' : ''); }
  if (pipeBadge) { pipeBadge.textContent = filtered.pipelines.length; }
  var mergeBadge = document.getElementById('nav-merge-badge');
  if (mergeBadge) { mergeBadge.textContent = (data.mergedPRs || []).length; }
  // Update active nav
  document.querySelectorAll('#header-nav a').forEach(function(a) {
    a.className = a.dataset.page === activePage ? 'nav-active' : '';
  });

  // Set body class for page-specific CSS
  document.body.classList.remove('page-failures', 'page-pipelines', 'page-merges');
  if (activePage !== 'dashboard') document.body.classList.add('page-' + activePage);

  if (activePage === 'dashboard') {
    // Open PRs
    html += '<section id="sec-prs">' +
      '<div class="section-header" data-section="sec-prs">' +
        '<span class="section-chevron">&#x25BC;</span>' +
        '<h2>Open Pull Requests</h2>' +
        '<span class="badge ' + (data.prs.length ? 'active' : '') + '">' + data.prs.length + '</span>' +
      '</div>' +
      '<div class="section-body">' + renderPRs(data.prs) + '</div>' +
    '</section>';

    // Running + recently completed
    var actionCount = data.running.length + (data.recentlyCompleted || []).length;
    html += '<section id="sec-running">' +
      '<div class="section-header" data-section="sec-running">' +
        '<span class="section-chevron">&#x25BC;</span>' +
        '<h2>Actions</h2>' +
        (data.running.length ? '<span class="badge active">' + data.running.length + ' running</span>' : '') +
        ((data.recentlyCompleted || []).length ? '<span class="badge">' + data.recentlyCompleted.length + ' recent</span>' : '') +
        (!actionCount ? '<span class="badge">idle</span>' : '') +
      '</div>' +
      '<div class="section-body">' + renderRunning(data.running, data.recentlyCompleted || []) + '</div>' +
    '</section>';
  }

  if (activePage === 'pipelines') {
    html += '<section id="sec-pipelines">' +
      '<div class="section-header"><h2>Pipeline History</h2><span class="badge">' + filtered.pipelines.length + '</span></div>' +
      '<div class="section-body">' + renderPipelines(filtered.pipelines, data.sonarGates) + '</div>' +
    '</section>';
  }

  if (activePage === 'failures') {
    html += '<section id="sec-failures">' +
      '<div class="section-header"><h2>Failures</h2><span class="badge red">' + data.recentFailures.length + '</span></div>' +
      '<div class="section-body">' + renderFailuresExpanded(data.recentFailures) + '</div>' +
    '</section>';
  }

  if (activePage === 'merges') {
    html += '<section id="sec-merges">' +
      '<div class="section-header"><h2>Merges</h2><span class="badge">' + (data.mergedPRs || []).length + '</span></div>' +
      '<div class="section-body">' + renderMergesPage(data.mergedPRs || []) + '</div>' +
    '</section>';
  }

  // Branch health (dashboard only)
  if (activePage === 'dashboard') {
    var branchIssues = (data.stats.orphanBranches || 0) + (data.stats.staleBranches || 0);
    html += '<section id="sec-branches">' +
      '<div class="section-header" data-section="sec-branches">' +
        '<span class="section-chevron">&#x25BC;</span>' +
        '<h2>Branch Hygiene</h2>' +
        '<span class="badge' + (branchIssues > 0 ? ' red' : '') + '">' +
          (branchIssues > 0 ? branchIssues + ' issue' + (branchIssues !== 1 ? 's' : '') : 'clean') +
        '</span>' +
      '</div>' +
      '<div class="section-body">' + renderBranchHealth(data.branchHealth || []) + '</div>' +
    '</section>';
  }


  main.innerHTML = html;

  // Restore collapsed states
  Object.keys(collapsedSections).forEach(id => {
    if (collapsedSections[id]) {
      const el = document.getElementById(id);
      if (el) el.classList.add('collapsed');
    }
  });

  // Auto-collapse/expand Actions section based on activity
  var actionsEl = document.getElementById('sec-running');
  if (actionsEl && !collapsedSections.hasOwnProperty('sec-running')) {
    // Only auto-manage if user hasn't manually toggled it
    if (actionCount > 0) {
      actionsEl.classList.remove('collapsed');
    } else {
      actionsEl.classList.add('collapsed');
    }
  }
}

// ── Section collapse ───────────────────────────
var collapsedSections = {};
try { collapsedSections = JSON.parse(localStorage.getItem('collapsedSections') || '{}'); } catch(_) {}
function toggleSection(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle('collapsed');
  collapsedSections[id] = el.classList.contains('collapsed');
  try { localStorage.setItem('collapsedSections', JSON.stringify(collapsedSections)); } catch(_) {}
}

// ── Data loading ───────────────────────────────
async function loadData() {
  const btn = document.getElementById('refresh-btn');
  btn.disabled = true;
  clearInterval(timer);
  countdown = REFRESH_INTERVAL;

  try {
    const res = await fetch('/api/data');
    if (!res.ok) throw new Error(await res.text());
    const d = await res.json();

    checkForNewFailures(d);
    renderAll(d);

    // Faster polling when builds are active or recently completed
    var hasActivity = d.running.length > 0 || (d.recentlyCompleted || []).length > 0;
    activeInterval = hasActivity ? 10 : REFRESH_INTERVAL;
    countdown = activeInterval;
  } catch (e) {
    document.getElementById('main').innerHTML = '<div id="error-msg">Error: ' + esc(e.message) + '</div>';
    activeInterval = REFRESH_INTERVAL;
    countdown = activeInterval;
  }

  btn.disabled = false;
  updateRefreshBar();

  timer = setInterval(() => {
    countdown--;
    updateRefreshBar();
    if (countdown <= 0) loadData();
  }, 1000);
}

function updateRefreshBar() {
  const bar = document.getElementById('refresh-bar');
  const pct = ((activeInterval - countdown) / activeInterval) * 100;
  bar.style.width = pct + '%';
}

// ── Keyboard shortcuts ─────────────────────────
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === 'r' || e.key === 'R') { e.preventDefault(); loadData(); }
  if (e.key === 'k' || e.key === 'K') { e.preventDefault(); toggleKiosk(); }
  if (e.key === '1') { activePage = 'dashboard'; window.location.hash = ''; if (lastData) renderAll(lastData); }
  if (e.key === '2') { activePage = 'failures'; window.location.hash = 'failures'; if (lastData) renderAll(lastData); }
  if (e.key === '3') { activePage = 'pipelines'; window.location.hash = 'pipelines'; if (lastData) renderAll(lastData); }
  if (e.key === '4') { activePage = 'merges'; window.location.hash = 'merges'; if (lastData) renderAll(lastData); }
  if (e.key === '/') { e.preventDefault(); document.getElementById('filter-input').focus(); }
  if (e.key === 'Escape') {
    // Close log overlay first if open
    var logOv = document.getElementById('log-overlay');
    if (logOv && logOv.style.display !== 'none') { closeLogViewer(); return; }
    document.getElementById('filter-input').blur();
    filterText = ''; statusFilter = null;
    document.getElementById('filter-input').value = '';
    if (lastData) renderAll(lastData);
  }
});

// ── Filter input ───────────────────────────────
document.getElementById('filter-input').addEventListener('input', e => {
  filterText = e.target.value;
  if (lastData) renderAll(lastData);
});

// Merge filter inputs (delegated)
document.getElementById('main').addEventListener('change', function(e) {
  if (e.target.id === 'merge-repo-filter') { mergeRepoFilter = e.target.value; mergeVisibleCount = 30; if (lastData) renderAll(lastData); }
  if (e.target.id === 'merge-date-from') { mergeDateFrom = e.target.value; mergeVisibleCount = 30; if (lastData) renderAll(lastData); }
  if (e.target.id === 'merge-date-to') { mergeDateTo = e.target.value; mergeVisibleCount = 30; if (lastData) renderAll(lastData); }
});

// Failure filter search (delegated since dynamically rendered)
document.getElementById('main').addEventListener('input', function(e) {
  if (e.target.id === 'fail-filter-input') {
    failFilterText = e.target.value;
    failVisibleCount = 20;
    if (lastData) renderAll(lastData);
    var inp = document.getElementById('fail-filter-input');
    if (inp) { inp.focus(); inp.selectionStart = inp.selectionEnd = inp.value.length; }
  }
  if (e.target.id === 'merge-filter-input') {
    mergeFilterText = e.target.value;
    mergeVisibleCount = 30;
    if (lastData) renderAll(lastData);
    var inp2 = document.getElementById('merge-filter-input');
    if (inp2) { inp2.focus(); inp2.selectionStart = inp2.selectionEnd = inp2.value.length; }
  }
});

// Infinite scroll for failures and merges pages
window.addEventListener('scroll', function() {
  if (!lastData) return;
  if ((window.innerHeight + window.scrollY) < (document.body.offsetHeight - 200)) return;
  if (activePage === 'failures') {
    var filtered = filterFailures(lastData.recentFailures);
    if (failVisibleCount < filtered.length) { failVisibleCount += 20; renderAll(lastData); }
  }
  if (activePage === 'merges') {
    var filtered = filterMerges(lastData.mergedPRs || []);
    if (mergeVisibleCount < filtered.length) { mergeVisibleCount += 30; renderAll(lastData); }
  }
});

// ── Dashboard Tabs ────────────────────────────
var activeTabId = null;
var activePage = 'dashboard'; // 'dashboard', 'failures', 'pipelines'

function renderTabs(tabs) {
  var bar = document.getElementById('tabs-bar');
  if (!tabs || !tabs.length) { bar.innerHTML = '<button class="tab-save" onclick="saveTab()">+ Save View</button>'; return; }
  var html = '<span class="dash-tab' + (activeTabId === null ? ' active' : '') + '" data-tab-id="all">All</span>';
  html += tabs.map(function(t) {
    return '<span class="dash-tab' + (activeTabId === t.id ? ' active' : '') + '" data-tab-id="' + t.id + '" data-tab-filter="' + esc(t.filter_text) + '" data-tab-status="' + esc(t.status_filter) + '">' +
      esc(t.name) + '<span class="tab-x" data-tab-delete="' + t.id + '">x</span></span>';
  }).join('');
  html += '<button class="tab-save" onclick="saveTab()">+ Save View</button>';
  bar.innerHTML = html;
}

function activateTab(tabId, tabFilter, tabStatus) {
  if (tabId === 'all') {
    activeTabId = null;
    filterText = '';
    statusFilter = null;
    document.getElementById('filter-input').value = '';
  } else {
    activeTabId = parseInt(tabId);
    filterText = tabFilter || '';
    statusFilter = tabStatus || null;
    document.getElementById('filter-input').value = filterText;
  }
  if (lastData) renderAll(lastData);
}

function saveTab() {
  var name = prompt('Tab name:');
  if (!name) return;
  fetch('/api/tabs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, filter_text: filterText, status_filter: statusFilter || '' })
  }).then(function(r) { return r.json(); }).then(function(d) {
    if (d.ok) { showToast('View saved', name, 'green'); loadData(); }
    else { showToast('Error', d.error || 'Failed', 'red'); }
  });
}

function deleteTabById(tabId) {
  fetch('/api/tabs/' + tabId, { method: 'DELETE' }).then(function() {
    if (activeTabId === tabId) activeTabId = null;
    loadData();
  });
}

// Tab click delegation
document.getElementById('tabs-bar').addEventListener('click', function(e) {
  var del = e.target.closest('[data-tab-delete]');
  if (del) { e.stopPropagation(); deleteTabById(parseInt(del.dataset.tabDelete)); return; }
  var tab = e.target.closest('[data-tab-id]');
  if (tab) { activateTab(tab.dataset.tabId, tab.dataset.tabFilter, tab.dataset.tabStatus); }
});

// ── Request notification permission ────────────
if ('Notification' in window && Notification.permission === 'default') {
  Notification.requestPermission();
}

// ── Toast Notifications ────────────────────────
function showToast(title, sub, color) {
  var container = document.getElementById('toast-container');
  var toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = '<span class="toast-dot ' + (color || 'blue') + '"></span>' +
    '<div class="toast-body">' +
      '<div class="toast-title">' + esc(title) + '</div>' +
      (sub ? '<div class="toast-sub">' + esc(sub) + '</div>' : '') +
    '</div>' +
    '<span class="toast-time">now</span>';
  toast.onclick = function() { toast.classList.add('toast-out'); setTimeout(function(){ toast.remove(); }, 300); };
  container.appendChild(toast);
  // Auto-remove after 6s
  setTimeout(function() {
    toast.classList.add('toast-out');
    setTimeout(function(){ toast.remove(); }, 300);
  }, 6000);
}

// ── Log Viewer ─────────────────────────────────
function openLogViewer(owner, repo, runId, runNumber, workflow) {
  var overlay = document.getElementById('log-overlay');
  overlay.style.display = 'flex';
  overlay.innerHTML = '<div class="log-panel">' +
    '<div class="log-header">' +
      '<div class="log-header-info">' +
        '<span class="log-header-title">' + esc(repo) + ' #' + runNumber + '</span>' +
        '<span class="log-header-sub">' + esc(workflow) + '</span>' +
      '</div>' +
      '<button class="log-close" onclick="closeLogViewer()">x</button>' +
    '</div>' +
    '<div class="log-tabs" id="log-tabs"></div>' +
    '<div class="log-content" id="log-content"><div class="log-loading"><div class="spinner"></div></div></div>' +
  '</div>';

  // Click outside to close
  overlay.onclick = function(e) { if (e.target === overlay) closeLogViewer(); };

  fetch('/api/logs/' + owner + '/' + repo + '/' + runId)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.error) { document.getElementById('log-content').textContent = 'Error: ' + data.error; return; }
      var jobs = data.jobs || [];
      if (jobs.length === 0) { document.getElementById('log-content').textContent = 'No job logs found.'; return; }

      // Render tabs
      var tabsEl = document.getElementById('log-tabs');
      tabsEl.innerHTML = jobs.map(function(j, i) {
        return '<button class="log-tab' + (i === 0 ? ' active' : '') + '" data-job-idx="' + i + '">' + esc(j.jobName) + '</button>';
      }).join('');

      // Store logs
      window._logJobs = jobs;
      showJobLog(0);

      // Tab clicks
      tabsEl.onclick = function(e) {
        var tab = e.target.closest('[data-job-idx]');
        if (!tab) return;
        tabsEl.querySelectorAll('.log-tab').forEach(function(t) { t.classList.remove('active'); });
        tab.classList.add('active');
        showJobLog(parseInt(tab.dataset.jobIdx));
      };
    })
    .catch(function(e) { document.getElementById('log-content').textContent = 'Failed to fetch logs: ' + e.message; });
}

function showJobLog(idx) {
  var job = window._logJobs[idx];
  if (!job) return;
  var el = document.getElementById('log-content');
  // Strip ANSI codes, colorize timestamps and errors
  var lines = (job.log || '').split('\\n').map(function(line) {
    var clean = line.replace(/\x1b\\[[0-9;]*m/g, '').replace(/\\x1b\\[[0-9;]*m/g, '').replace(/\u001b\\[[0-9;]*m/g, '');
    // Timestamp prefix
    var tsMatch = clean.match(/^(\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z)\\s*(.*)/);
    if (tsMatch) {
      var rest = tsMatch[2];
      var cls = '';
      if (/error|fail|fatal/i.test(rest)) cls = ' log-err';
      else if (/success|succeed|\\u2705|\\u2714/i.test(rest)) cls = ' log-ok';
      return '<span class="log-ts">' + esc(tsMatch[1]) + '</span> <span class="' + cls + '">' + esc(rest) + '</span>';
    }
    return esc(clean);
  }).join('\\n');
  el.innerHTML = lines;
  el.scrollTop = el.scrollHeight;
}

function closeLogViewer() {
  var overlay = document.getElementById('log-overlay');
  overlay.style.display = 'none';
  overlay.innerHTML = '';
  window._logJobs = null;
}

// ── SSE: real-time webhook events ──────────────
var evtSource = null;
function connectSSE() {
  if (evtSource) { try { evtSource.close(); } catch(_){} }
  evtSource = new EventSource('/api/events');
  evtSource.addEventListener('connected', function() {
    console.log('[SSE] connected');
  });
  evtSource.addEventListener('refresh', function(e) {
    try {
      var data = JSON.parse(e.data);
      var repoShort = (data.repo || '').split('/').pop();
      var status = data.status || '';
      var color = status === 'success' ? 'green' : status === 'failure' ? 'red' : status === 'running' ? 'blue' : 'yellow';
      var title = repoShort + (data.run_number ? ' #' + data.run_number : '');
      var sub = (data.action || '') + (status ? ' - ' + status : '');
      if (data.name) sub += ': ' + data.name.slice(0, 60);
      showToast(title, sub, color);
      if (status === 'success') playSuccessSound();
      if (status === 'failure') playFailureSound();
    } catch(_) {}
    // Trigger data reload
    setTimeout(loadData, 500);
  });
  evtSource.onerror = function() {
    console.log('[SSE] disconnected, reconnecting in 5s');
    setTimeout(connectSSE, 5000);
  };
}
connectSSE();

// ── Deploy Timeline (24h) ──────────────────────
function renderTimeline(pipelines) {
  var now = Date.now();
  var windowMs = 24 * 60 * 60 * 1000;
  var start = now - windowMs;

  // Collect all runs in the last 24h
  var events = [];
  pipelines.forEach(function(p) {
    p.runs.forEach(function(r) {
      var t = r._started ? new Date(r._started).getTime() : 0;
      if (t > start && t <= now) {
        events.push({
          time: t,
          status: (r._displayStatus || 'unknown').toLowerCase(),
          repo: p.repo.split('/')[1],
          workflow: p.workflow,
          runNum: r.run_number,
          htmlUrl: r.html_url,
          commit: (r._commit || '').slice(0, 50),
        });
      }
    });
  });

  if (events.length === 0) return '';

  // Hour markers
  var hourLabels = '';
  var gridLines = '';
  for (var h = 0; h < 24; h += 3) {
    var pct = (h / 24) * 100;
    var hourDate = new Date(start + h * 3600000);
    var label = hourDate.getHours().toString().padStart(2, '0') + ':00';
    hourLabels += '<span style="position:absolute;left:' + pct + '%">' + label + '</span>';
    gridLines += '<div class="timeline-gridline" style="left:' + pct + '%"></div>';
  }

  // Now marker
  var nowPct = 100;
  var nowMarker = '<div class="timeline-now" style="left:' + nowPct + '%"><span class="timeline-now-label">now</span></div>';

  // Event dots
  var dots = events.map(function(e) {
    var pct = ((e.time - start) / windowMs) * 100;
    return '<a class="timeline-dot ' + e.status + '" href="' + (e.htmlUrl || '#') + '" target="_blank" style="left:' + pct.toFixed(2) + '%" title="' + e.repo + ' #' + e.runNum + ' ' + e.status + ' - ' + e.commit + '"></a>';
  }).join('');

  return '<div class="timeline"><div class="timeline-track">' +
    gridLines + nowMarker + dots +
    '</div><div class="timeline-hours">' + hourLabels + '</div></div>';
}

// ── Duration Trend ─────────────────────────────
function renderDurTrend(runs) {
  var durations = runs.map(function(r) { return r._duration; }).filter(function(d) { return d != null; });
  if (durations.length < 2) return '';
  var maxDur = Math.max.apply(null, durations);
  if (maxDur === 0) return '';
  var avg = durations.reduce(function(a, b) { return a + b; }, 0) / durations.length;
  // Reverse so newest is on the right
  var bars = durations.slice().reverse();
  return '<div class="dur-trend" title="Build duration trend (oldest left, newest right)">' +
    bars.map(function(d) {
      var h = Math.max(2, Math.round((d / maxDur) * 18));
      var cls = d > avg * 1.5 ? 'slow' : d < avg * 0.7 ? 'fast' : '';
      return '<div class="dur-bar ' + cls + '" style="height:' + h + 'px" title="' + dur(d) + '"></div>';
    }).join('') + '</div>';
}

function renderFreqSpark(weekBuckets) {
  if (!weekBuckets || !weekBuckets.some(function(b) { return b > 0; })) return '';
  var max = Math.max.apply(null, weekBuckets);
  if (max === 0) return '';
  // Reverse: oldest on left, newest on right
  var bars = weekBuckets.slice().reverse();
  return '<div class="freq-spark" title="Deploys/week (oldest left, newest right): ' + bars.join(', ') + '">' +
    bars.map(function(b) {
      var h = Math.max(2, Math.round((b / max) * 16));
      return '<div class="freq-bar" style="height:' + h + 'px" title="' + b + ' runs"></div>';
    }).join('') + '</div>';
}

function mttrClass(seconds) {
  if (seconds < 1800) return 'fast';   // < 30 min
  if (seconds < 7200) return 'mid';    // < 2 hours
  return 'slow';
}

function renderMttr(mttr) {
  if (mttr == null) return '';
  return '<span class="mttr" title="Mean time to recovery"><span class="mttr-value ' + mttrClass(mttr) + '">' + dur(mttr) + '</span></span>';
}

function renderSonarBadge(repoName, sonarGates) {
  if (!sonarGates) return '';
  var gate = sonarGates[repoName];
  if (!gate) return '';
  var cls = gate.status === 'OK' ? 'sonar-ok' : gate.status === 'ERROR' ? 'sonar-error' : 'sonar-warn';
  var label = gate.status === 'OK' ? 'Q-Gate OK' : gate.status === 'ERROR' ? 'Q-Gate Fail' : 'Q-Gate ' + gate.status;
  return '<a class="sonar-badge ' + cls + '" href="${SONAR_HOST}/dashboard?id=' + encodeURIComponent(gate.projectKey) + '" target="_blank" title="SonarQube Quality Gate">' + label + '</a>';
}

// ── Kiosk Mode ─────────────────────────────────
function toggleKiosk() {
  var isKiosk = !document.body.classList.contains('kiosk');
  document.body.dataset.kiosk = isKiosk ? '1' : '0';
  if (isKiosk) document.body.classList.add('kiosk');
  else document.body.classList.remove('kiosk');
}
if (new URLSearchParams(window.location.search).has('kiosk')) {
  document.body.classList.add('kiosk');
  document.body.dataset.kiosk = '1';
}

// ── Ambient Mode ──────────────────────────────
function updateAmbient() {
  var h = new Date().getHours();
  var root = document.documentElement.style;
  // Night: 8pm-6am — deeper, warmer tones
  // Day: 8am-6pm — slightly brighter
  // Transitions: 6-8am (dawn), 6-8pm (dusk)
  var t; // 0 = full night, 1 = full day
  if (h >= 8 && h < 18) t = 1;
  else if (h >= 18 && h < 20) t = 1 - ((h - 18) / 2);
  else if (h >= 6 && h < 8) t = (h - 6) / 2;
  else t = 0;

  // Interpolate bg values
  // Night: slightly warm (reddish-tinted darks)
  // Day: standard cool darks
  var bgR = Math.round(6 + t * 0);
  var bgG = Math.round(8 - t * 2 + (1 - t) * 0);
  var bgB = Math.round(10 + t * 0 + (1 - t) * 2);
  root.setProperty('--bg', 'rgb(' + (6 + Math.round((1-t)*2)) + ',' + (8 - Math.round((1-t)*1)) + ',' + (10 - Math.round((1-t)*2)) + ')');
  root.setProperty('--bg2', 'rgb(' + (13 + Math.round((1-t)*3)) + ',' + (17 - Math.round((1-t)*2)) + ',' + (23 - Math.round((1-t)*4)) + ')');
  root.setProperty('--bg3', 'rgb(' + (22 + Math.round((1-t)*3)) + ',' + (27 - Math.round((1-t)*2)) + ',' + (34 - Math.round((1-t)*4)) + ')');
}
updateAmbient();
setInterval(updateAmbient, 5 * 60 * 1000);

// ── Boot ───────────────────────────────────────
// Hash routing
function readHash() {
  var h = (window.location.hash || '').replace('#', '');
  if (h === 'failures' || h === 'pipelines' || h === 'merges') activePage = h;
  else activePage = 'dashboard';
}
readHash();
window.addEventListener('hashchange', function() { readHash(); if (lastData) renderAll(lastData); });
loadData();
</script>
</body>
</html>`;

// ── Config Page HTML ──────────────────────────────────────────────────────────

const CONFIG_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gitea CI — Config</title>
<style>
  :root {
    --bg: #06080a; --bg2: #0d1117; --bg3: #161b22; --bg4: #1c2129;
    --border: rgba(255,255,255,0.06); --border-bright: rgba(255,255,255,0.12);
    --text: #c9d1d9; --text-bright: #e6edf3; --dim: rgba(255,255,255,0.35); --dim2: rgba(255,255,255,0.2);
    --accent: #58a6ff; --green: #3fb950; --red: #f85149; --purple: #bc8cff; --orange: #f0883e; --cyan: #79c0ff;
    --mono: 'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'SF Mono', monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: var(--mono); font-size: 12px; min-height: 100vh; padding-bottom: 60px; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 24px; background: linear-gradient(180deg, var(--bg3) 0%, var(--bg2) 100%);
    border-bottom: 1px solid var(--border-bright); position: sticky; top: 0; z-index: 100;
  }
  .header-left { display: flex; align-items: center; gap: 12px; }
  .logo { font-size: 18px; font-weight: 800; background: linear-gradient(135deg, var(--accent) 0%, var(--purple) 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; }
  .logo-sub { font-size: 11px; color: var(--dim); font-weight: 600; letter-spacing: .1em; text-transform: uppercase; }
  a.back-btn { background: rgba(88,166,255,0.08); border: 1px solid rgba(88,166,255,0.2); color: var(--accent); padding: 5px 14px; border-radius: 6px; font-family: var(--mono); font-size: 11px; font-weight: 600; text-decoration: none; }
  a.back-btn:hover { background: rgba(88,166,255,0.15); }
  .container { max-width: 800px; margin: 24px auto; padding: 0 24px; }
  .card { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-bottom: 16px; }
  .card-header { padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--bg3); font-size: 11px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: var(--dim); display: flex; align-items: center; justify-content: space-between; }
  .card-body { padding: 16px; }
  .profile-row { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
  .profile-input { background: var(--bg3); border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-family: var(--mono); font-size: 12px; padding: 8px 12px; flex: 1; outline: none; }
  .profile-input:focus { border-color: rgba(88,166,255,0.4); }
  .btn { padding: 6px 12px; border-radius: 6px; cursor: pointer; font-family: var(--mono); font-size: 10px; font-weight: 600; border: 1px solid; transition: all 0.15s; }
  .btn-primary { background: rgba(88,166,255,0.1); border-color: rgba(88,166,255,0.3); color: var(--accent); }
  .btn-primary:hover { background: rgba(88,166,255,0.2); }
  .btn-danger { background: rgba(248,81,73,0.08); border-color: rgba(248,81,73,0.2); color: var(--red); }
  .btn-danger:hover { background: rgba(248,81,73,0.15); }
  .btn-green { background: rgba(63,185,80,0.08); border-color: rgba(63,185,80,0.2); color: var(--green); padding: 8px 20px; font-size: 11px; }
  .btn-green:hover { background: rgba(63,185,80,0.15); }
  .btn-dim { background: rgba(255,255,255,0.04); border-color: var(--border); color: var(--dim); }
  .btn-dim:hover { border-color: var(--border-bright); color: var(--text); }
  .profile-active { font-size: 11px; color: var(--green); }
  .profile-none { font-size: 11px; color: var(--dim); }
  .profiles-list { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .profile-chip { font-size: 10px; padding: 3px 10px; border-radius: 12px; cursor: pointer; background: rgba(255,255,255,0.04); border: 1px solid var(--border); color: var(--dim); font-family: var(--mono); transition: all 0.15s; }
  .profile-chip:hover { border-color: var(--border-bright); color: var(--text); }
  .profile-chip.active { background: rgba(88,166,255,0.1); border-color: rgba(88,166,255,0.3); color: var(--accent); }

  /* Presets bar */
  .presets { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 16px; }
  .preset-btn { font-size: 10px; padding: 4px 12px; border-radius: 6px; cursor: pointer; background: rgba(255,255,255,0.04); border: 1px solid var(--border); color: var(--dim); font-family: var(--mono); font-weight: 600; transition: all 0.15s; }
  .preset-btn:hover { border-color: var(--accent); color: var(--accent); background: rgba(88,166,255,0.06); }

  /* Org accordion */
  .org-card { border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; overflow: hidden; }
  .org-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 14px; background: var(--bg3); cursor: pointer; user-select: none;
    transition: background 0.15s;
  }
  .org-header:hover { background: var(--bg4); }
  .org-left { display: flex; align-items: center; gap: 10px; }
  .org-chevron { font-size: 10px; color: var(--dim); transition: transform 0.2s; width: 14px; }
  .org-card.collapsed .org-chevron { transform: rotate(-90deg); }
  .org-card.collapsed .org-body { display: none; }
  .org-toggle { margin-right: 4px; }
  .org-name { font-size: 12px; font-weight: 700; color: var(--purple); }
  .org-meta { display: flex; gap: 8px; font-size: 10px; color: var(--dim); }
  .org-badge { padding: 1px 6px; border-radius: 8px; font-size: 9px; font-weight: 700; }
  .org-badge.ci { background: rgba(63,185,80,0.1); color: var(--green); }
  .org-badge.count { background: rgba(255,255,255,0.06); }
  .org-right { display: flex; align-items: center; gap: 6px; }
  .org-body { border-top: 1px solid var(--border); }
  .repo-row { display: flex; align-items: center; gap: 10px; padding: 7px 14px 7px 38px; transition: background 0.15s; }
  .repo-row:hover { background: rgba(255,255,255,0.015); }
  .repo-row + .repo-row { border-top: 1px solid rgba(255,255,255,0.03); }
  .repo-info { flex: 1; min-width: 0; }
  .repo-name { font-size: 11px; color: var(--text); font-weight: 500; }
  .repo-desc { font-size: 9px; color: var(--dim2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 400px; margin-top: 1px; }
  .repo-tags { display: flex; gap: 4px; align-items: center; }
  .repo-tag { font-size: 8px; padding: 1px 5px; border-radius: 3px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
  .repo-tag.ci { background: rgba(63,185,80,0.1); color: var(--green); }
  .repo-tag.archived { background: rgba(255,255,255,0.05); color: var(--dim); }
  .repo-tag.empty { background: rgba(255,255,255,0.04); color: var(--dim2); }
  .toggle { position: relative; width: 36px; height: 20px; cursor: pointer; flex-shrink: 0; }
  .toggle input { display: none; }
  .toggle-track { position: absolute; inset: 0; border-radius: 10px; background: rgba(255,255,255,0.1); border: 1px solid var(--border); transition: all 0.2s; }
  .toggle input:checked + .toggle-track { background: rgba(63,185,80,0.2); border-color: rgba(63,185,80,0.4); }
  .toggle-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--dim); transition: all 0.2s; }
  .toggle input:checked ~ .toggle-knob { left: 18px; background: var(--green); }
  .save-bar { position: fixed; bottom: 0; left: 0; right: 0; padding: 12px 24px; background: var(--bg2); border-top: 1px solid var(--border-bright); display: flex; align-items: center; justify-content: center; gap: 16px; z-index: 100; }
  .save-msg { font-size: 11px; }
  .no-profile-msg { padding: 30px; text-align: center; color: var(--dim); font-size: 11px; }
  .summary { font-size: 10px; color: var(--dim); }
</style>
</head>
<body>
<header>
  <div class="header-left">
    <span class="logo">GITEA CI</span>
    <span class="logo-sub">Config</span>
  </div>
  <a href="/" class="back-btn">&larr; Dashboard</a>
</header>
<div class="container">
  <div class="card">
    <div class="card-header">Profile</div>
    <div class="card-body">
      <div class="profile-row">
        <input type="text" class="profile-input" id="uid-input" placeholder="Enter a username..." maxlength="32" />
        <button class="btn btn-primary" id="login-btn">Switch</button>
        <button class="btn btn-danger" id="logout-btn" style="display:none">Logout</button>
      </div>
      <div id="profile-status"></div>
      <div class="profiles-list" id="profiles-list"></div>
    </div>
  </div>
  <div class="card">
    <div class="card-header">
      <span>Organizations &amp; Repos</span>
      <span class="summary" id="config-summary"></span>
      <button class="btn btn-dim" id="refresh-repos-btn" style="margin-left:auto">&#x21BB; Refresh Repos</button>
    </div>
    <div class="card-body" id="repos-body">
      <div class="no-profile-msg">Enter a username above to configure repos</div>
    </div>
  </div>
  <div class="card">
    <div class="card-header">Webhook Setup</div>
    <div class="card-body" style="font-size:11px;color:var(--dim);line-height:1.7">
      <p style="margin-bottom:8px">For real-time build notifications, add an <strong style="color:var(--text)">organization-level webhook</strong> in Gitea:</p>
      <ol style="padding-left:20px;margin-bottom:8px">
        <li>Go to <a href="${GITEA_HOST}/-/admin/hooks" target="_blank" style="color:var(--accent)">Org/Instance Settings &rarr; Webhooks</a></li>
        <li>Add webhook &rarr; Gitea</li>
        <li>URL: <code style="background:var(--bg);padding:2px 6px;border-radius:3px;color:var(--cyan)">&lt;your-dashboard-url&gt;/webhook</code></li>
        <li>Content type: <code style="background:var(--bg);padding:2px 6px;border-radius:3px;color:var(--cyan)">application/json</code></li>
        <li>Events: <strong style="color:var(--text)">Workflow Run</strong> &amp; <strong style="color:var(--text)">Workflow Job</strong></li>
      </ol>
      <p style="color:var(--dim2)">This enables toast notifications, instant refresh on build events, and the deploy timeline.</p>
    </div>
  </div>
</div>
<div class="save-bar" id="save-bar" style="display:none">
  <span class="save-msg" id="save-msg"></span>
  <button class="btn btn-green" id="save-btn">Save Config</button>
</div>

<script>
var currentUid = null;
var orgData = {};

function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

async function loadConfig() {
  var res = await fetch('/api/config');
  var data = await res.json();
  currentUid = data.uid;
  orgData = data.orgs || {};
  var statusEl = document.getElementById('profile-status');
  var logoutBtn = document.getElementById('logout-btn');
  if (currentUid) {
    statusEl.innerHTML = '<span class="profile-active">Active: ' + esc(currentUid) + '</span>';
    document.getElementById('uid-input').value = currentUid;
    logoutBtn.style.display = '';
  } else {
    statusEl.innerHTML = '<span class="profile-none">No active profile - all repos shown</span>';
    logoutBtn.style.display = 'none';
  }
  var profilesEl = document.getElementById('profiles-list');
  profilesEl.innerHTML = (data.profiles || []).map(function(p) {
    return '<span class="profile-chip' + (p.uid === currentUid ? ' active' : '') + '" data-uid="' + esc(p.uid) + '">' + esc(p.uid) + '</span>';
  }).join('');
  renderOrgs();
}

function renderOrgs() {
  var body = document.getElementById('repos-body');
  var saveBar = document.getElementById('save-bar');
  var summaryEl = document.getElementById('config-summary');
  if (!currentUid) {
    body.innerHTML = '<div class="no-profile-msg">Enter a username above to configure repos</div>';
    saveBar.style.display = 'none';
    summaryEl.textContent = '';
    return;
  }
  saveBar.style.display = '';

  var owners = Object.keys(orgData).sort(function(a, b) {
    // Active orgs (with CI repos) first
    var aCi = orgData[a].repos.filter(function(r){return r.hasActions;}).length;
    var bCi = orgData[b].repos.filter(function(r){return r.hasActions;}).length;
    if (bCi !== aCi) return bCi - aCi;
    return a.localeCompare(b);
  });

  var totalRepos = 0, totalEnabled = 0, totalCi = 0;
  owners.forEach(function(o) { orgData[o].repos.forEach(function(r) { totalRepos++; if (r.enabled) totalEnabled++; if (r.hasActions) totalCi++; }); });
  summaryEl.textContent = totalEnabled + '/' + totalRepos + ' repos enabled, ' + totalCi + ' with CI';

  // Presets
  var html = '<div class="presets">';
  html += '<button class="preset-btn" data-preset="ci-only">CI repos only</button>';
  html += '<button class="preset-btn" data-preset="all-on">Enable all</button>';
  html += '<button class="preset-btn" data-preset="all-off">Disable all</button>';
  html += '</div>';

  owners.forEach(function(owner) {
    var org = orgData[owner];
    var repos = org.repos.sort(function(a,b) {
      // CI repos first, then alphabetical
      if (a.hasActions !== b.hasActions) return b.hasActions ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    var enabledCount = repos.filter(function(r){return r.enabled;}).length;
    var ciCount = repos.filter(function(r){return r.hasActions;}).length;
    var isCollapsed = ciCount === 0 && repos.length > 5;

    html += '<div class="org-card' + (isCollapsed ? ' collapsed' : '') + '" data-org="' + esc(owner) + '">';
    html += '<div class="org-header" data-org-expand="' + esc(owner) + '">';
    html += '<div class="org-left">';
    html += '<span class="org-chevron">&#x25BC;</span>';
    html += '<label class="toggle org-toggle" onclick="event.stopPropagation()"><input type="checkbox" data-org-check="' + esc(owner) + '"' + (org.enabled ? ' checked' : '') + ' /><span class="toggle-track"></span><span class="toggle-knob"></span></label>';
    html += '<span class="org-name">' + esc(owner) + '</span>';
    html += '</div>';
    html += '<div class="org-right">';
    if (ciCount > 0) html += '<span class="org-badge ci">' + ciCount + ' CI</span>';
    html += '<span class="org-badge count">' + enabledCount + '/' + repos.length + '</span>';
    html += '<button class="btn btn-dim" data-org-action="' + esc(owner) + '" data-action="all" onclick="event.stopPropagation()">All</button>';
    html += '<button class="btn btn-dim" data-org-action="' + esc(owner) + '" data-action="none" onclick="event.stopPropagation()">None</button>';
    if (ciCount > 0) html += '<button class="btn btn-dim" data-org-action="' + esc(owner) + '" data-action="ci" onclick="event.stopPropagation()">CI</button>';
    html += '</div></div>';

    html += '<div class="org-body">';
    repos.forEach(function(r) {
      html += '<div class="repo-row">';
      html += '<div class="repo-info">';
      html += '<div class="repo-name">' + esc(r.name) + '</div>';
      if (r.description) html += '<div class="repo-desc">' + esc(r.description) + '</div>';
      html += '</div>';
      html += '<div class="repo-tags">';
      if (r.hasActions) html += '<span class="repo-tag ci">ci</span>';
      if (r.archived) html += '<span class="repo-tag archived">archived</span>';
      if (r.empty) html += '<span class="repo-tag empty">empty</span>';
      html += '</div>';
      html += '<label class="toggle"><input type="checkbox" data-repo="' + esc(r.repo) + '"' + (r.enabled ? ' checked' : '') + ' /><span class="toggle-track"></span><span class="toggle-knob"></span></label>';
      html += '</div>';
    });
    html += '</div></div>';
  });
  body.innerHTML = html;
}

// Delegation
document.addEventListener('click', function(e) {
  // Profile chips
  var chip = e.target.closest('[data-uid]');
  if (chip) { loginAs(chip.dataset.uid); return; }
  // Org expand/collapse
  var orgExp = e.target.closest('[data-org-expand]');
  if (orgExp) { var card = orgExp.closest('.org-card'); if (card) card.classList.toggle('collapsed'); return; }
  // Org bulk actions
  var orgAct = e.target.closest('[data-org-action]');
  if (orgAct) { orgBulk(orgAct.dataset.orgAction, orgAct.dataset.action); return; }
  // Presets
  var preset = e.target.closest('[data-preset]');
  if (preset) { applyPreset(preset.dataset.preset); return; }
});

document.addEventListener('change', function(e) {
  // Org-level toggle
  var orgCb = e.target.closest('[data-org-check]');
  if (orgCb) {
    var owner = orgCb.dataset.orgCheck;
    orgData[owner].enabled = orgCb.checked;
    orgData[owner].repos.forEach(function(r) { r.enabled = orgCb.checked; });
    renderOrgs();
    return;
  }
  // Repo toggle
  var repoCb = e.target.closest('[data-repo]');
  if (repoCb) {
    var repo = repoCb.dataset.repo;
    Object.keys(orgData).forEach(function(o) { orgData[o].repos.forEach(function(r) { if (r.repo === repo) r.enabled = repoCb.checked; }); });
    renderOrgs();
    return;
  }
});

function orgBulk(owner, action) {
  orgData[owner].repos.forEach(function(r) {
    if (action === 'all') r.enabled = true;
    else if (action === 'none') r.enabled = false;
    else if (action === 'ci') r.enabled = r.hasActions;
  });
  orgData[owner].enabled = orgData[owner].repos.some(function(r) { return r.enabled; });
  renderOrgs();
}

function applyPreset(preset) {
  Object.keys(orgData).forEach(function(owner) {
    orgData[owner].repos.forEach(function(r) {
      if (preset === 'ci-only') r.enabled = r.hasActions;
      else if (preset === 'all-on') r.enabled = true;
      else if (preset === 'all-off') r.enabled = false;
    });
    orgData[owner].enabled = orgData[owner].repos.some(function(r) { return r.enabled; });
  });
  renderOrgs();
}

async function loginAs(uid) {
  await fetch('/api/login', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({uid:uid}) });
  loadConfig();
}

document.getElementById('login-btn').addEventListener('click', function() {
  var uid = document.getElementById('uid-input').value.trim();
  if (uid) loginAs(uid);
});
document.getElementById('uid-input').addEventListener('keydown', function(e) { if (e.key === 'Enter') document.getElementById('login-btn').click(); });
document.getElementById('logout-btn').addEventListener('click', async function() { await fetch('/api/logout', { method: 'POST' }); loadConfig(); });

document.getElementById('save-btn').addEventListener('click', async function() {
  var orgConfigs = [];
  var repoConfigs = [];
  Object.keys(orgData).forEach(function(owner) {
    orgConfigs.push({ org: owner, enabled: orgData[owner].enabled });
    orgData[owner].repos.forEach(function(r) { repoConfigs.push({ repo: r.repo, enabled: r.enabled }); });
  });
  var res = await fetch('/api/config', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ orgs: orgConfigs, repos: repoConfigs }) });
  var data = await res.json();
  var msg = document.getElementById('save-msg');
  if (data.ok) { msg.textContent = 'Saved!'; msg.style.color = 'var(--green)'; }
  else { msg.textContent = 'Error: ' + (data.error || 'unknown'); msg.style.color = 'var(--red)'; }
  setTimeout(function() { msg.textContent = ''; }, 3000);
});

document.getElementById('refresh-repos-btn').addEventListener('click', async function() {
  this.disabled = true;
  this.textContent = 'Refreshing...';
  await fetch('/api/cache/flush', { method: 'POST' });
  await loadConfig();
  this.textContent = '\u21BB Refresh Repos';
  this.disabled = false;
});

loadConfig();
</script>
</body>
</html>`;

// ── SSE clients (for webhook push) ────────────────────────────────────────────

const sseClients = new Set();

function broadcastSSE(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch (_) { sseClients.delete(res); }
  }
}

// ── HTTP server ────────────────────────────────────────────────────────────────

const MAX_BODY = 64 * 1024; // 64 KB

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        reject(new Error('Payload too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const uid = getUidFromRequest(req);
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);

  // API: dashboard data
  if (parsedUrl.pathname === '/api/data') {
    try {
      const payload = await buildPayload(uid);
      payload._uid = uid || null;
      payload._tabs = getTabs(uid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(e.message);
    }
    return;
  }

  // API: login (set profile UID)
  if (parsedUrl.pathname === '/api/login' && req.method === 'POST') {
    try {
      const body = await readBody(req, 1024);
      const { uid: newUid } = JSON.parse(body);
      if (!newUid || typeof newUid !== 'string' || newUid.length > 32) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid UID' }));
        return;
      }
      const cleanUid = newUid.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
      getOrCreateProfile(cleanUid);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `dash_uid=${cleanUid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
      });
      res.end(JSON.stringify({ uid: cleanUid }));
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(e.message === 'Payload too large' ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }
    return;
  }

  // API: logout
  if (parsedUrl.pathname === '/api/logout' && req.method === 'POST') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'dash_uid=; Path=/; HttpOnly; Max-Age=0',
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // API: get profile config (with full repo metadata)
  if (parsedUrl.pathname === '/api/config' && req.method === 'GET') {
    const allRepos = await getAllReposWithMeta();
    const repoConfig = uid ? getProfileRepoConfig(uid) : [];
    const orgConf = uid ? getOrgConfig(uid) : {};
    const repoMap = {};
    repoConfig.forEach(r => { repoMap[r.repo] = !!r.enabled; });

    // Group by owner with metadata
    const orgGroups = {};
    allRepos.forEach(r => {
      if (!orgGroups[r.owner]) orgGroups[r.owner] = { repos: [], enabled: orgConf.hasOwnProperty(r.owner) ? orgConf[r.owner] : true };
      const repoEnabled = repoMap.hasOwnProperty(r.fullName) ? repoMap[r.fullName]
        : (orgConf.hasOwnProperty(r.owner) ? orgConf[r.owner] : true);
      orgGroups[r.owner].repos.push({
        repo: r.fullName,
        name: r.name,
        enabled: repoEnabled,
        hasActions: r.hasActions,
        description: r.description,
        updatedAt: r.updatedAt,
        archived: r.archived,
        empty: r.empty,
      });
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ uid: uid || null, orgs: orgGroups, profiles: listProfiles() }));
    return;
  }

  // API: save profile config (orgs + repos)
  if (parsedUrl.pathname === '/api/config' && req.method === 'POST') {
    if (!uid) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Login required' }));
      return;
    }
    try {
      const body = await readBody(req);
      const data = JSON.parse(body);
      if (data.orgs && Array.isArray(data.orgs)) bulkSetOrgConfig(uid, data.orgs);
      if (data.repos && Array.isArray(data.repos)) bulkSetRepoConfig(uid, data.repos);
      const saved = (data.orgs?.length || 0) + (data.repos?.length || 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, saved }));
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(e.message === 'Payload too large' ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }
    return;
  }

  // API: job logs proxy
  if (req.url.startsWith('/api/logs/')) {
    // Format: /api/logs/{owner}/{repo}/{runId}
    const parts = req.url.replace('/api/logs/', '').split('/');
    if (parts.length >= 3) {
      const [owner, repo, runId] = parts;
      try {
        // Get jobs for this run
        const jobsRes = await giteaFetch(`/repos/${owner}/${repo}/actions/runs/${runId}/jobs`);
        const jobs = jobsRes.body?.jobs || [];
        if (jobs.length === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No jobs found' }));
          return;
        }
        // Fetch logs for all jobs
        const logResults = await Promise.allSettled(
          jobs.map(job =>
            giteaFetch(`/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`)
              .then(r => ({ jobName: job.name, status: job.status, conclusion: job.conclusion, log: typeof r.body === 'string' ? r.body : JSON.stringify(r.body) }))
          )
        );
        const logs = logResults
          .filter(r => r.status === 'fulfilled')
          .map(r => r.value);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobs: logs }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  // API: dashboard tabs
  if (parsedUrl.pathname === '/api/tabs' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tabs: getTabs(uid) }));
    return;
  }
  if (parsedUrl.pathname === '/api/tabs' && req.method === 'POST') {
    if (!uid) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Login required' })); return; }
    try {
      const body = await readBody(req, 1024);
      const { name, filter_text, status_filter } = JSON.parse(body);
      if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Name required' })); return; }
      const id = createTab(uid, name, filter_text, status_filter);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id }));
    } catch (e) {
      if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); }
    }
    return;
  }
  if (parsedUrl.pathname.startsWith('/api/tabs/') && req.method === 'DELETE') {
    if (!uid) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Login required' })); return; }
    const tabId = parseInt(parsedUrl.pathname.replace('/api/tabs/', ''));
    deleteTab(uid, tabId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // API: flush repo cache
  if (parsedUrl.pathname === '/api/cache/flush' && req.method === 'POST') {
    _repoCache = null;
    _repoCacheTime = 0;
    _sonarCache = {};
    _sonarCacheTime = 0;
    console.log('[cache] Flushed by user');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // API: re-run workflow
  if (req.url.startsWith('/api/rerun/') && req.method === 'POST') {
    // Format: /api/rerun/{owner}/{repo}/{workflow_file}
    const parts = req.url.replace('/api/rerun/', '').split('/');
    if (parts.length >= 3) {
      const [owner, repo, workflow] = parts;
      try {
        const result = await giteaPost(
          `/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`,
          { ref: 'main' }
        );
        res.writeHead(result.status === 204 || result.status === 200 ? 200 : result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: result.status === 204 || result.status === 200, status: result.status }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  // SSE: real-time event stream
  if (req.url === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('event: connected\ndata: {}\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // Webhook: Gitea posts here on workflow run events
  if (req.url === '/webhook' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      try {
        const payload = JSON.parse(body);
        const action = payload.action || '';
        const run = payload.workflow_run || payload.workflow_job || {};
        const repo = payload.repository?.full_name || '';
        console.log(`[webhook] ${repo} action=${action} status=${run.status || run.conclusion || '?'}`);
        broadcastSSE('refresh', {
          repo,
          action,
          status: run.status || run.conclusion || '',
          run_number: run.run_number || '',
          name: run.name || run.display_title || '',
        });
      } catch (_) {
        console.log('[webhook] received non-JSON payload');
        broadcastSSE('refresh', {});
      }
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('Payload too large');
      }
    }
    return;
  }

  // Config page
  if (parsedUrl.pathname === '/config') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CONFIG_HTML);
    return;
  }

  // Serve HTML
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Gitea CI Dashboard -> http://localhost:${PORT}`);
  console.log(`Gitea host : ${GITEA_HOST}`);
  console.log(`Owners     : ${GITEA_OWNERS.join(', ')}`);
  console.log(`Token      : ${GITEA_TOKEN ? 'configured' : 'NOT FOUND'}`);
  console.log(`Webhook    : POST http://localhost:${PORT}/webhook`);
  console.log(`SSE        : GET  http://localhost:${PORT}/api/events`);
});
