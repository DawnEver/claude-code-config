// scripts/bridge/forges.mjs — what this host can see of its code forges, for the dashboard's
// Code tab (docs/dashboard.md "Code").
//
// A forge is reached by whichever host can reach it: a forge inside a private network is read
// by the hosts on that network, a public one by any. So the hosts read, and the gateway merges by
// repository (scripts/shared/repo-key.mjs), as it does accounts. Sources are configuration —
// `bridge.forges: [{kind, base?, owner? | repos?}]` in the shared settings — and the token is
// this host's own: `gh auth token` for GitHub, else the git credential store for the forge host.
// Each kind is one adapter mapping its API onto one model:
//   Repo {key, forge, name, url, private, defaultBranch, pushedAt, at, error, branches, pulls}
//   Branch {name, sha, at, author, ci}   Pull {number, title, url, draft, author, head, base, review, conflict, ci, updatedAt}
// `ci` is the head commit's combined check state: 'success' | 'failure' | 'pending' | null (none).

import { execFile, spawnSync } from '../shared/child-process.mjs';
import fs from 'fs';
import path from 'path';
import { fetchKey } from '../shared/credential-key.mjs';
import { repoKey } from '../shared/repo-key.mjs';

const TIMEOUT_MS = 20000;
const HORIZON_MS = 366 * 86400000;   // the Code tab's longest range: older activity is never read
const MAX_BRANCHES = 20, MAX_PULLS = 30;
const KINDS = { github: 'https://github.com', gitea: null };

/** The configured sources, valid ones only: an https base, and an owner (all its repos) or `owner/name` repos. */
export function forgeSources(raw) {
  return (Array.isArray(raw) ? raw : []).flatMap((s) => {
    if (!s || !(s.kind in KINDS)) return [];
    const base = String(s.base ?? KINDS[s.kind] ?? '').replace(/\/+$/, '');
    if (!/^https:\/\/[^\s/]+$/.test(base)) return [];
    const owner = typeof s.owner === 'string' && /^[\w.-]+$/.test(s.owner) ? s.owner : null;
    const names = (v) => (Array.isArray(v) ? v : []).filter((r) => typeof r === 'string' && /^[\w.-]+\/[\w.-]+$/.test(r));
    const repos = names(s.repos);
    // `show`: the repos the Code tab shows by default (a device may choose others); absent = all.
    const show = Array.isArray(s.show) ? names(s.show) : null;
    // `keyUsername`: which credential of the forge host is the token (a stored API token), else the host's only one.
    const keyUsername = typeof s.keyUsername === 'string' && /^[\w.@-]{1,64}$/.test(s.keyUsername) ? s.keyUsername : null;
    return owner || repos.length ? [{ kind: s.kind, base, owner, repos, show, keyUsername }] : [];
  });
}

const CI = { SUCCESS: 'success', success: 'success', FAILURE: 'failure', ERROR: 'failure', failure: 'failure', error: 'failure',
  PENDING: 'pending', EXPECTED: 'pending', pending: 'pending', warning: 'success' };
const ciState = (s) => CI[s] ?? null;
const REVIEW = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' };

/** A network failure or timeout (Node's fetch: TypeError 'fetch failed'; AbortSignal.timeout: TimeoutError). */
const unreachable = (e) => e?.name === 'TimeoutError' || e?.name === 'AbortError' || (e instanceof TypeError && e.message === 'fetch failed');

/** A request that throws on a network failure (this host cannot reach the forge) and on an HTTP error. */
/** Waits before each retry of a transient failure: two retries, so three attempts in all. */
const RETRY_DELAYS_MS = [1000, 3000];
const transient = (status) => status === 429 || status >= 500;

async function getJson(fetch, url, token, init = {}, delays = init.delays ?? RETRY_DELAYS_MS) {
  let res;
  // A network blip, a timeout or a 5xx/429 is tried again; a definite answer (401, 404) is not.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, { ...init, headers: { Accept: 'application/json', Authorization: `${init.scheme ?? 'Bearer'} ${token}`, ...init.headers },
        signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!transient(res.status) || attempt >= delays.length) break;
    } catch (e) {
      if (!unreachable(e) || attempt >= delays.length) throw e;
    }
    await new Promise((ok) => setTimeout(ok, delays[attempt]));
  }
  if (!res.ok) {
    const e = new Error(res.status === 401 ? 'HTTP 401: the token is refused (expired or revoked)' : `HTTP ${res.status}`);
    e.http = true;
    throw e;
  }
  return res.json();
}

const GITHUB_QUERY = `query($login: String!, $after: String) { repositoryOwner(login: $login) { repositories(first: 50, after: $after, orderBy: {field: PUSHED_AT, direction: DESC}) {
  pageInfo { hasNextPage endCursor }
  nodes { name url isPrivate isArchived pushedAt
    defaultBranchRef { name target { ... on Commit { oid committedDate author { name user { login } } statusCheckRollup { state } } } }
    refs(refPrefix: "refs/heads/", first: ${MAX_BRANCHES}, orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name
      target { ... on Commit { oid committedDate author { name user { login } } statusCheckRollup { state } } } } }
    pullRequests(states: OPEN, first: ${MAX_PULLS}, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title url isDraft author { login }
      headRefName baseRefName reviewDecision mergeable updatedAt commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } } } }`;

const ADAPTERS = {
  /** GitHub: one GraphQL page of up to 50 repos, newest push first, until a repo idle past the horizon. */
  async github(src, { token, fetch, now, delays }) {
    const out = [];
    for (const owner of src.owner ? [src.owner] : [...new Set(src.repos.map((full) => full.split('/')[0]))]) {
      for (let after = null; ;) {
        const body = await getJson(fetch, 'https://api.github.com/graphql', token,
          { method: 'POST', delays, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: GITHUB_QUERY, variables: { login: owner, after } }) });
        if (body.errors?.length) throw Object.assign(new Error(body.errors[0].message), { http: true });
        const page = body.data?.repositoryOwner?.repositories;
        if (!page) break;
        let past = false;
        for (const r of page.nodes) {
          if (Date.parse(r.pushedAt) < now() - HORIZON_MS) { past = true; break; }
          if (!r.isArchived) out.push(githubRepo(r, now()));
        }
        if (past || !page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor;
      }
    }
    // Listed repos narrow an owner's set; on their own they name their owners.
    return src.repos.length ? out.filter((r) => src.repos.some((full) => full.toLowerCase() === r.name.toLowerCase())) : out;
  },

  /** Gitea (and Forgejo): REST per repo; each branch and PR head's combined commit status. */
  async gitea(src, { token, fetch, now, delays }) {
    const api = `${src.base}/api/v1`;
    const get = (p) => getJson(fetch, `${api}${p}`, token, { scheme: 'token', delays });
    let names = [...src.repos];
    if (src.owner) {
      const list = await get(`/orgs/${src.owner}/repos?limit=50`).catch((e) => (e.http ? get(`/users/${src.owner}/repos?limit=50`) : Promise.reject(e)));
      names = [...new Set([...names, ...list.filter((r) => !r.archived && Date.parse(r.updated_at) >= now() - HORIZON_MS).map((r) => r.full_name)])];
    }
    const out = [];
    for (const full of names) {
      try {
        const r = await get(`/repos/${full}`);
        // The newest branches, and the default branch however old: its CI is the repo's headline.
        const branches = (await get(`/repos/${full}/branches?limit=50`))
          .sort((a, b) => Date.parse(b.commit?.timestamp) - Date.parse(a.commit?.timestamp))
          .filter((b, i) => i < MAX_BRANCHES || b.name === r.default_branch);
        const pulls = (await get(`/repos/${full}/pulls?state=open&limit=${MAX_PULLS}`)).slice(0, MAX_PULLS);
        const status = new Map();
        for (const sha of new Set([...branches.map((b) => b.commit?.id), ...pulls.map((p) => p.head?.sha)].filter(Boolean))) {
          status.set(sha, ciState((await get(`/repos/${full}/commits/${sha}/status`).catch(() => ({}))).state));
        }
        out.push({ key: repoKey(r.html_url), forge: 'gitea', name: r.full_name, url: r.html_url, private: Boolean(r.private),
          defaultBranch: r.default_branch, pushedAt: r.updated_at, at: now(), error: null,
          branches: branches.map((b) => ({ name: b.name, sha: b.commit?.id ?? null, at: b.commit?.timestamp ?? null,
            author: b.commit?.author?.username ?? b.commit?.author?.name ?? null, ci: status.get(b.commit?.id) ?? null })),
          pulls: pulls.map((p) => ({ number: p.number, title: p.title, url: p.html_url, draft: Boolean(p.draft ?? /^(WIP|Draft):/i.test(p.title)),
            author: p.user?.login ?? null, head: p.head?.ref ?? null, base: p.base?.ref ?? null, review: null,
            conflict: p.mergeable === false, ci: status.get(p.head?.sha) ?? null, updatedAt: p.updated_at })) });
      } catch (e) {
        if (!e.http) throw e;   // unreachable or a fault: the source decides
        out.push({ key: repoKey(`${src.base}/${full}`), forge: 'gitea', name: full, url: `${src.base}/${full}`, private: null,
          defaultBranch: null, pushedAt: null, at: now(), error: e.message, branches: [], pulls: [] });
      }
    }
    return out;
  },
};

function githubRepo(r, at) {
  const ci = (c) => ciState(c?.statusCheckRollup?.state);
  return { key: repoKey(r.url), forge: 'github', name: new URL(r.url).pathname.slice(1), url: r.url, private: r.isPrivate,
    defaultBranch: r.defaultBranchRef?.name ?? null, pushedAt: r.pushedAt, at, error: null,
    // The newest branches, and the default branch however old: its CI is the repo's headline.
    branches: [...r.refs.nodes, ...(r.defaultBranchRef && !r.refs.nodes.some((b) => b.name === r.defaultBranchRef.name) ? [r.defaultBranchRef] : [])].map((b) => ({ name: b.name, sha: b.target?.oid ?? null, at: b.target?.committedDate ?? null,
      author: b.target?.author?.user?.login ?? b.target?.author?.name ?? null, ci: ci(b.target) })).sort((x, y) => String(y.at).localeCompare(String(x.at))),
    pulls: r.pullRequests.nodes.map((p) => ({ number: p.number, title: p.title, url: p.url, draft: p.isDraft, author: p.author?.login ?? null,
      head: p.headRefName, base: p.baseRefName, review: REVIEW[p.reviewDecision] ?? null, conflict: p.mergeable === 'CONFLICTING',
      ci: ci(p.commits?.nodes?.[0]?.commit), updatedAt: p.updatedAt })) };
}

/**
 * A source's identity, the same on every host that reads the same shared settings: what is read
 * (kind, forge host, owner, repos), not how it is shown or which credential reads it.
 */
// `|`-separated: a forge host may carry a port (`git.example.org:8443`).
export const sourceId = (src) => `${src.kind}|${new URL(src.base).host}|${src.owner ?? ''}|${[...src.repos].sort().join(',')}`;

/**
 * One source as this host sees it, as one reading: `{repos}`, or `{error}` when the forge refused
 * (a refused token, an HTTP error), or `{unavailable}` when this host cannot read it at all (no
 * token, the forge unreachable) — then the gateway asks another host. A fault in this code throws.
 */
export async function readSource(src, { token, fetch = globalThis.fetch, now = Date.now, delays = RETRY_DELAYS_MS }) {
  if (!token) return { unavailable: `no token for ${new URL(src.base).host}${src.keyUsername ? ` (${src.keyUsername})` : ''}` };
  try {
    const repos = await ADAPTERS[src.kind](src, { token, fetch, now, delays });
    return { repos: repos.map((r) => ({ ...r, pinned: !src.show || src.show.some((n) => n.toLowerCase() === r.name.toLowerCase()) })) };
  } catch (e) {
    if (unreachable(e)) return { unavailable: `${new URL(src.base).host} unreachable` };
    if (!e.http) throw e;
    return { error: e.message };
  }
}

/**
 * This host's credential for a forge, the one its git already uses: GitHub's `gh` login, else the
 * git credential store for the forge host (`keyUsername` picks one when it holds several).
 * `renew(repo)` runs one `git ls-remote` of a repo of the source, as the user's own `git pull`
 * does: Git Credential Manager renews an expired OAuth login with its refresh token there, so the
 * store holds a fresh one after. Its environment is the user's own — forcing GCM non-interactive
 * stopped that renewal, and git then dropped the login. The store is never written here. Null when none.
 */
export function forgeToken(src, { run = spawnSync, exec = execFile } = {}) {
  if (src.kind === 'github') {
    const gh = run('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true });
    if (gh.status === 0 && gh.stdout?.trim()) return { token: gh.stdout.trim() };
  }
  const got = fetchKey({ host: new URL(src.base).host, username: src.keyUsername, run });
  if (!got.key) return null;
  // Asynchronous: a slow forge must not hold the daemon's Telegram, IPC or pushes.
  return { token: got.key, renew: (repo) => new Promise((done) => exec('git', ['ls-remote', '--heads', `${src.base}/${repo}.git`],
    { windowsHide: true, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, () => done())) };
}

/** A reading the forge refused for its credential: the whole source, or any repo in it. */
const refused = (r) => [r.error, ...(r.repos ?? []).map((x) => x.error)].some((e) => e?.startsWith('HTTP 401'));

const COMMITS_QUERY = `query($owner: String!, $name: String!, $since: GitTimestamp!, $until: GitTimestamp!, $after: String) { repository(owner: $owner, name: $name) {
  defaultBranchRef { target { ... on Commit { history(since: $since, until: $until, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { oid committedDate author { name user { login } } } } } } } } }`;
const PULLS_QUERY = `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: 100, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { number createdAt mergedAt closedAt updatedAt author { login } } } } }`;
/**
 * The usage store bills rows written (D1's free plan: 100k a day, shared with turns and quota); a
 * year of busy repos is tens of thousands of commits, so this host backfills at most this many a
 * day and finishes over the next days. What is new is never held back.
 */
const BACKFILL_ROWS_PER_DAY = 15000;
const BUDGET_KEY = '$backfill';   // in the cursor file, beside the source ids (which hold '|')
const MAX_PAGES = 10;   // pages per kind per window per read; a window not finished is continued by the next read
const ms = (t) => (t ? Date.parse(t) : null);
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * A repo's commits on its default branch and its pull requests updated within a window
 * {name, key, branch, since, until} (ms), newest first, at most MAX_PAGES per kind. A kind not
 * finished leaves where it stopped in the window (`commits` / `pulls`: an opaque position,
 * false once done), and the window is returned in `rest` for the next read to continue: a
 * year of a busy repo is read over several reads, never cut at a page cap.
 * Returns {commits: [{repo, sha, at, author}], pulls: [{repo, number, created_at, merged_at, closed_at, author}], rest}.
 */
export async function readHistory(src, { token, windows, budget = Infinity, fetch = globalThis.fetch, delays = RETRY_DELAYS_MS }) {
  const commits = [], pulls = [], rest = [];
  // A page is started only while the budget lasts; a window it stops is continued like any other.
  const room = () => commits.length + pulls.length < budget;
  const commit = (w, sha, at, author) => commits.push({ repo: w.key, sha, at, author });
  const pull = (w, p, author) => pulls.push({ repo: w.key, number: p.number, created_at: ms(p.created_at ?? p.createdAt),
    merged_at: ms(p.pull_request?.merged_at ?? p.mergedAt), closed_at: ms(p.closed_at ?? p.closedAt), author });
  for (const w of windows) {
    const next = { ...w };
    if (src.kind === 'github') {
      const [owner, name] = w.name.split('/');
      const gql = (query, variables) => getJson(fetch, 'https://api.github.com/graphql', token,
        { method: 'POST', delays, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
      if (next.commits !== false) {
        let after = next.commits ?? null;
        for (let page = 0; after !== false && page < MAX_PAGES && room(); page++) {
          const h = (await gql(COMMITS_QUERY, { owner, name, since: iso(w.since), until: iso(w.until), after })).data?.repository?.defaultBranchRef?.target?.history;
          for (const c of h?.nodes ?? []) commit(w, c.oid, ms(c.committedDate), c.author?.user?.login ?? c.author?.name ?? null);
          after = h?.pageInfo?.hasNextPage ? h.pageInfo.endCursor : false;
        }
        next.commits = after;
      }
      if (next.pulls !== false) {
        // Search answers at most 1000 per query, so the position is the oldest update reached:
        // sorted newest first, everything later is read, and the next read asks only before it.
        let upto = next.pulls ?? iso(w.until), after = null, oldest = null, inQuery = 0, done = false;
        for (let page = 0; page < MAX_PAGES && room(); page++) {
          const r = (await gql(PULLS_QUERY, { q: `repo:${owner}/${name} is:pr updated:${iso(w.since)}..${upto} sort:updated-desc`, after })).data?.search;
          for (const p of r?.nodes ?? []) {
            if (!p.number) continue;
            pull(w, p, p.author?.login ?? null);
            oldest = p.updatedAt; inQuery++;
          }
          if (r?.pageInfo?.hasNextPage) { after = r.pageInfo.endCursor; continue; }
          if (inQuery < 1000 || !oldest) { done = true; break; }
          upto = iso(ms(oldest)); after = null; inQuery = 0;   // search's 1000 cap: ask again below it
        }
        next.pulls = done ? false : oldest ? iso(ms(oldest)) : upto;
      }
    } else {
      const api = `${src.base}/api/v1/repos/${w.name}`;
      const get = (p) => getJson(fetch, `${api}${p}`, token, { scheme: 'token', delays });
      const span = `since=${encodeURIComponent(iso(w.since))}`;
      // Positions are pages of a window that no longer grows (its `until` is fixed); one page back
      // is re-read in case an entry left the window and shifted the rest forward.
      if (next.commits !== false) {
        let page = Math.max(1, (next.commits ?? 1) - 1), end = page + MAX_PAGES * 2;
        for (; page < end && room(); page++) {
          const list = await get(`/commits?sha=${encodeURIComponent(w.branch ?? '')}&${span}&until=${encodeURIComponent(iso(w.until))}&limit=50&page=${page}&stat=false&verification=false&files=false`);
          for (const c of list) commit(w, c.sha, ms(c.commit?.committer?.date ?? c.created), c.author?.login ?? c.commit?.author?.name ?? null);
          if (list.length < 50) { page = false; break; }
        }
        next.commits = page;
      }
      if (next.pulls !== false) {
        let page = Math.max(1, (next.pulls ?? 1) - 1), end = page + MAX_PAGES;
        for (; page < end && room(); page++) {
          const list = await get(`/issues?type=pulls&state=all&${span}&before=${encodeURIComponent(iso(w.until))}&limit=50&page=${page}`);
          for (const p of list) pull(w, p, p.user?.login ?? null);
          if (list.length < 50) { page = false; break; }
        }
        next.pulls = page;
      }
    }
    if (next.commits !== false || next.pulls !== false) rest.push(next);
  }
  return { commits, pulls, rest };
}

/**
 * The host's side of the gateway's lease (registry.mjs forge leases): the push declares which
 * sources this host is configured for (`ids`); the gateway answers which to read now, at most one
 * host per source per interval; `assign` reads those in the background and keeps each reading in
 * an outbox until a push carrying it is accepted (`delivered`). Reading the same source twice is
 * harmless: the gateway keeps one reading per source, replaced whole.
 */
export class ForgeReader {
  constructor({ sources = [], log = () => {}, now = Date.now, token = forgeToken, readOne = readSource, readHistory: history = readHistory, cursorFile = null }) {
    Object.assign(this, { sources, log, now, token, readOne, readHistory: history, cursorFile });
    this.history = new Map();   // source id -> {commits, pulls, cursor} not yet stored
    this.byId = new Map(sources.map((s) => [sourceId(s), s]));
    this.running = new Set();
    this.out = new Map();   // source id -> reading not yet delivered
    this.known = new Map();   // source id -> a repo it last read: what an owner-only source renews through
  }

  ids() { return [...this.byId.keys()]; }

  assign(ids) {
    for (const id of ids) {
      const src = this.byId.get(id);
      if (!src || this.running.has(id)) continue;
      this.running.add(id);
      this.#read(src)
        .catch((e) => ({ error: `fault: ${String(e.message ?? e).slice(0, 160)}` }))
        .then(async (r) => {
          this.out.set(id, { source: id, at: this.now(), ...r });
          this.log(`forges: ${id} -> ${r.repos ? `${r.repos.length} repos` : r.error ? `error: ${r.error}` : `unavailable: ${r.unavailable}`}`);
          if (r.repos?.some((x) => !x.error)) await this.#history(src, id, r.repos);
        })
        .finally(() => this.running.delete(id));
    }
  }

  /**
   * The source's commits and pull requests since this host last sent them (a year back the first
   * time), queued for the usage push (`takeHistory`). Each read asks a new window from the cursor
   * to now for the repos active since, plus every window an earlier read left unfinished (`rest`),
   * continued where it stopped. Cursor and rest move only once the push stored the rows; the new
   * window overlaps the last by an hour: rows are keyed by sha and number, so a repeat is harmless.
   */
  async #history(src, id, repos) {
    if (this.history.has(id)) return;   // still waiting to be sent
    const cursors = this.#cursors();
    const started = this.now();
    const first = !cursors[id];
    const { at = started, rest = [] } = cursors[id] ?? {};
    const window = (r, since) => ({ name: r.name, key: r.key, branch: r.defaultBranch ?? null, since, until: started });
    const good = repos.filter((r) => !r.error);
    // What changed since the cursor is read whole: it is small, and skipping it would lose it. The
    // year before a source's first read is backfill, read within the day's budget (BACKFILL_ROWS_PER_DAY).
    const fresh = first ? [] : good.filter((r) => Date.parse(r.pushedAt) >= at || r.pulls?.some((p) => Date.parse(p.updatedAt) >= at)).map((r) => window(r, at));
    const backfill = first ? good.filter((r) => Date.parse(r.pushedAt) >= started - HORIZON_MS).map((r) => window(r, started - HORIZON_MS)) : rest;
    const day = new Date(started).toISOString().slice(0, 10);
    const spent = cursors[BUDGET_KEY]?.day === day ? cursors[BUDGET_KEY].rows : 0;
    try {
      const token = this.token(src)?.token;
      const now = fresh.length ? await this.readHistory(src, { token, windows: fresh }) : { commits: [], pulls: [], rest: [] };
      const old = backfill.length && spent < BACKFILL_ROWS_PER_DAY
        ? await this.readHistory(src, { token, windows: backfill, budget: BACKFILL_ROWS_PER_DAY - spent })
        : { commits: [], pulls: [], rest: backfill };
      const rows = old.commits.length + old.pulls.length;
      this.history.set(id, { commits: [...now.commits, ...old.commits], pulls: [...now.pulls, ...old.pulls],
        cursor: { at: started - 3600000, rest: [...old.rest, ...now.rest] }, spent: { day, rows } });
    } catch (e) { this.log(`forges: ${id} history: ${String(e.message ?? e).slice(0, 160)}`); }
  }

  #cursors() {
    try { return this.cursorFile ? JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')) : {}; } catch { return {}; }
  }

  /** For the usage push: every queued commit and pull request, and `stored()` once the push took them all. */
  takeHistory() {
    if (!this.history.size) return null;
    const held = [...this.history];
    return {
      commits: held.flatMap(([, h]) => h.commits), pulls: held.flatMap(([, h]) => h.pulls),
      stored: () => {
        const cursors = this.#cursors();
        for (const [id, h] of held) {
          cursors[id] = h.cursor;
          const b = cursors[BUDGET_KEY];
          cursors[BUDGET_KEY] = { day: h.spent.day, rows: (b?.day === h.spent.day ? b.rows : 0) + h.spent.rows };
          if (this.history.get(id) === h) this.history.delete(id);
        }
        if (this.cursorFile) { fs.mkdirSync(path.dirname(this.cursorFile), { recursive: true }); fs.writeFileSync(this.cursorFile, JSON.stringify(cursors)); }
      },
    };
  }

  /**
   * One read with this host's credential; refused, git renews it once (forgeToken `renew`) and the
   * read is tried once more with what the store then holds. Still refused, it is reported.
   */
  async #read(src) {
    const cred = this.token(src);
    const r = await this.readOne(src, { token: cred?.token, now: this.now });
    const id = sourceId(src);
    const seen = r.repos?.find((x) => x.name && !x.error)?.name;
    if (seen) this.known.set(id, seen);
    const repo = src.repos[0] ?? seen ?? this.known.get(id);
    if (!refused(r) || !cred?.renew || !repo) return r;
    await cred.renew(repo);
    const again = this.token(src);
    return again?.token ? this.readOne(src, { token: again.token, now: this.now }) : r;
  }

  /** The readings to send with the next push. */
  outbox() { return [...this.out.values()]; }

  /** A push carrying these was accepted: they need not be sent again (a newer reading of the same source stays). */
  delivered(readings) { for (const r of readings) if (this.out.get(r.source) === r) this.out.delete(r.source); }
}
