// scripts/dashboard/api.mjs — the gateway's HTTP API on Web-standard Request/Response, so the
// same code runs in the Worker's Durable Object and in Node tests.

import { SCHEMA_VERSION, isHostId, isRepoKey, parseConfigChange, parseHostPush } from '../shared/dashboard-schema.mjs';
import { Registry } from './registry.mjs';
import { TELEGRAM_PUBLIC_KEY, issueViewerSession, verifyHostToken, verifyInitData, verifyViewerSession, viewerSessionKey } from './auth.mjs';
import { parseUsageBatch } from '../shared/usage-schema.mjs';
import { USAGE_FILTER_MAX } from './public/shared/vocab.mjs';
import { FILTER_DIMS, forgeHistory, ingest, query, report } from './usage-store.mjs';

const MAX_BODY = 256 * 1024;
const MAX_CONFIG_BODY = 4096;   // one {key, value}
export const REPORT_TTL_MS = 5 * 60000;

/**
 * DASHBOARD_CONFIG (JSON): {botId, allowedUserIds, hosts: {machine: sha256}, url?, ttlSeconds?,
 * offlineAlertSeconds?, offlineAlertExclude?, alertLang?, initDataMaxAgeSeconds?, viewerSessionDays?, ratePerMinute?}. Malformed = throws: a gateway that cannot
 * authenticate anyone must fail loudly, not serve 401s.
 */
export function parseDashboardConfig(raw, publicKey = TELEGRAM_PUBLIC_KEY) {
  const c = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Number.isSafeInteger(c?.botId) || c.botId <= 0) throw new Error('DASHBOARD_CONFIG.botId: the dashboard bot id required');
  const hosts = c.hosts ?? {};
  for (const [id, h] of Object.entries(hosts)) {
    if (!isHostId(id) || !/^[a-f0-9]{64}$/.test(h)) throw new Error(`DASHBOARD_CONFIG.hosts["${id}"] must map a machine name to a sha256`);
  }
  return {
    botId: c.botId,
    allowedUserIds: (c.allowedUserIds ?? []).map(Number).filter(Number.isSafeInteger),
    hosts,
    publicKey,
    // The dashboard's own https origin: an alert's button opens the Mini App there (notify.mjs alertMarkup).
    url: typeof c.url === 'string' && /^https:\/\/[^\s"<>]{1,200}$/.test(c.url) ? c.url : null,
    // A quiet host pushes only its heartbeat (60 s): three of them may pass before it reads Offline.
    ttlSeconds: c.ttlSeconds > 0 ? c.ttlSeconds : 180,
    // A host silent this long is alerted offline: well past ttlSeconds, so a restart or a network blip says nothing.
    offlineAlertSeconds: c.offlineAlertSeconds > 0 ? c.offlineAlertSeconds : 300,
    // Hosts never alerted offline (a laptop that sleeps): still listed, still shown offline.
    offlineAlertExclude: (Array.isArray(c.offlineAlertExclude) ? c.offlineAlertExclude : []).filter((id) => id in hosts),
    alertLang: ['en', 'zh'].includes(c.alertLang) ? c.alertLang : 'en',
    initDataMaxAgeSeconds: c.initDataMaxAgeSeconds > 0 ? c.initDataMaxAgeSeconds : 86400,
    // A viewer session unused this long ends (auth.mjs): reopening the app from the bot signs in again.
    viewerSessionDays: c.viewerSessionDays > 0 ? c.viewerSessionDays : 30,
    ratePerMinute: c.ratePerMinute > 0 ? c.ratePerMinute : 120,
  };
}

const text = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
/**
 * A banked-reset edit of one account (`account`) or several (`accounts`, at most 50): `add`
 * {name, expiresAt (future ms), note?}, `remove` one by its id, or `drop` {name, expiresAt}
 * the matching one wherever it is. Null when malformed.
 */
export function parseBankedEdit(b, now) {
  const list = b?.accounts !== undefined ? b.accounts : [b?.account];
  if (!Array.isArray(list) || !list.length || list.length > 50) return null;
  const accounts = [...new Set(list.map((a) => text(a, 300)))];
  if (accounts.includes(null)) return null;
  if (b.remove !== undefined) return text(b.remove, 16) ? { accounts, remove: b.remove } : null;
  if (b.drop !== undefined) {
    const name = text(b.drop?.name, 40);
    return name && Number.isSafeInteger(b.drop.expiresAt) ? { accounts, drop: { name, expiresAt: b.drop.expiresAt } } : null;
  }
  const name = text(b.add?.name, 40);
  const expiresAt = b.add?.expiresAt;
  if (!name || !Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  const note = b.add.note == null || b.add.note === '' ? null : text(b.add.note, 200);
  if (b.add.note && !note) return null;
  return { accounts, add: { name, expiresAt, ...(note ? { note } : {}) } };
}

const json = (status, body) => new Response(JSON.stringify(body), { status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
const error = (status, code) => json(status, { error: { code } });

/** A request body as text, or null when over `max` bytes. */
async function body(request, max) {
  if (Number(request.headers.get('content-length')) > max) return null;
  const text = await request.text();
  return text.length > max ? null : text;
}

/**
 * `store`: the Durable Object's key-value storage (alert state). `db`: the usage store
 * (D1, scripts/dashboard/usage-store.mjs); without it the usage routes answer 503. `notify`:
 * where alerts go (notify.mjs). The returned handler carries its `registry` (the Worker sweeps it).
 */
export function createApi(config, { now = Date.now, log = () => {}, store = null, db = null, notify = () => {} } = {}) {
  const registry = new Registry({ hosts: Object.keys(config.hosts), ttlMs: config.ttlSeconds * 1000,
    offlineAlertMs: config.offlineAlertSeconds * 1000, offlineAlertExclude: config.offlineAlertExclude, now, store, notify });
  const hits = new Map();   // client -> requests in the current minute
  // The Usage tab's report per (days, tz), kept REPORT_TTL_MS: polls of an open tab cost no reads.
  const reports = new Map();
  let window = null;
  // The viewer-session key: made once per gateway and kept in its storage, so a deploy or an
  // eviction does not sign every viewer out. Without storage (tests), one per process.
  let sessionKey = null;
  const viewerKey = () => (sessionKey ??= (async () => {
    let raw = store?.get('viewerSessionKey');
    if (!(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer)) {
      raw = crypto.getRandomValues(new Uint8Array(32));
      store?.put('viewerSessionKey', raw);
    }
    return viewerSessionKey(raw);
  })());

  /** The viewer: by a gateway session, else by Telegram's initData. Allowlisted either way. */
  async function viewer(header) {
    const [, scheme, cred] = /^(tma|session) (.+)$/.exec(header ?? '') ?? [];
    if (scheme === 'session') {
      const s = await verifyViewerSession(cred, await viewerKey(), now());
      if (!s.ok) return { ok: false, status: 401 };
      return config.allowedUserIds.includes(s.userId) ? s : { ok: false, status: 403 };
    }
    return verifyInitData(cred, { botId: config.botId, allowedUserIds: config.allowedUserIds, maxAgeSeconds: config.initDataMaxAgeSeconds, now: now(), publicKey: config.publicKey });
  }

  const limited = (request) => {
    // Cloudflare sets CF-Connecting-IP itself; a client cannot forge it.
    const client = request.headers.get('cf-connecting-ip') ?? 'local';
    const minute = Math.floor(now() / 60000);
    if (minute !== window) { window = minute; hits.clear(); }   // fixed window: older counts are moot
    const n = (hits.get(client) ?? 0) + 1;
    hits.set(client, n);
    return n > config.ratePerMinute;
  };

  async function route(request) {
    const url = new URL(request.url);
    if (limited(request)) return error(429, 'rate_limited');
    if (request.method === 'GET' && url.pathname === '/api/health') return json(200, { ok: true, schemaVersion: SCHEMA_VERSION });
    // A host's own routes: its snapshot, its usage, and read-only SQL over the usage store.
    const hostRoute = /^\/api\/hosts\/([^/]+)\/(snapshot|usage|query|resets)$/.exec(url.pathname);
    if (hostRoute && request.method === 'POST') {
      const [, hostId, what] = hostRoute;   // a machine name needs no percent-decoding
      if (!isHostId(hostId) || !(await verifyHostToken(hostId, request.headers.get('authorization'), config.hosts))) {
        log(`host ${what} refused: ${isHostId(hostId) ? hostId : 'invalid host id'}`);
        return error(401, 'unauthorized');
      }
      const text = await body(request, MAX_BODY);
      if (text === null) return error(413, 'too_large');
      let raw;
      try { raw = JSON.parse(text); } catch { return error(400, 'invalid_body'); }
      if (what === 'snapshot') {
        const parsed = parseHostPush(raw);
        if (!parsed) return error(400, 'invalid_snapshot');
        const { accepted, configChanges = [], forgeRead = [] } = registry.accept(hostId, parsed);
        return json(200, { accepted, configChanges, forgeRead });
      }
      if (what === 'resets') {
        // A host may record banked resets too (a script, no Telegram at hand): `{}` lists every
        // subscription's, an edit is as for a viewer.
        if (Object.keys(raw ?? {}).length) {
          const edit = parseBankedEdit(raw, now());
          if (!edit || !registry.editBanked(edit)) return error(400, 'bad_reset');
          log(`banked reset ${edit.add ? 'added' : 'removed'} by host ${hostId} on ${edit.accounts.length} account(s)`);
        }
        return json(200, { accounts: registry.accounts().filter((a) => a.kind !== 'balance').map(({ key, agent, email, banked }) => ({ key, agent, email, banked })) });
      }
      if (!db) return error(503, 'no_usage_store');
      if (what === 'usage') {
        const batch = parseUsageBatch(raw);
        if (!batch) return error(400, 'invalid_usage');
        return json(200, { stored: await ingest(db, hostId, batch, now()) });
      }
      const result = await query(db, raw?.sql);
      if (result.error) log(`query by ${hostId} refused: ${result.error}`);
      return json(result.error ? 400 : 200, result);
    }
    if (request.method !== 'GET' && !(request.method === 'POST' && ['/api/config', '/api/resets'].includes(url.pathname))) return error(404, 'not_found');
    const who = await viewer(request.headers.get('authorization'));
    if (!who.ok) {
      log(`viewer refused: ${who.status === 403 ? 'user not allowlisted' : 'sign-in missing, invalid or expired'}`);
      return error(who.status, who.status === 403 ? 'forbidden' : 'unauthorized');
    }
    const res = await viewerRoute(request, url, who);
    res.headers.set('x-viewer-session', await issueViewerSession(who.userId, now() + config.viewerSessionDays * 86400000, await viewerKey()));
    return res;
  }

  async function viewerRoute(request, url, who) {
    if (url.pathname === '/api/config') {
      // The one write: a change to a CONFIG_KEYS key, queued for a host to apply.
      const text = await body(request, MAX_CONFIG_BODY);
      if (text === null) return error(413, 'too_large');
      let change;
      try { change = parseConfigChange(JSON.parse(text)); } catch { change = null; }
      if (!change) return error(400, 'not_editable');
      log(`config change requested by ${who.userId}: ${change.key}`);
      return json(202, { id: registry.requestChange(change, who.userId) });
    }
    if (url.pathname === '/api/resets') {
      // A banked reset recorded or spent (registry.mjs editBanked): the one store no host feeds.
      const text = await body(request, MAX_CONFIG_BODY);
      if (text === null) return error(413, 'too_large');
      let edit;
      try { edit = parseBankedEdit(JSON.parse(text), now()); } catch { edit = null; }
      if (!edit || !registry.editBanked(edit)) return error(400, 'bad_reset');
      log(`banked reset ${edit.add ? 'added' : 'removed'} by ${who.userId} on ${edit.accounts.length} account(s)`);
      return json(200, { banked: Object.fromEntries(edit.accounts.map((k) => [k, registry.liveBanked(k)])) });
    }
    if (url.pathname === '/api/dashboard') return json(200, registry.snapshot());
    if (url.pathname === '/api/code/history') {
      // One repository's commits and pull requests per hour or day (usage-store.mjs forgeHistory).
      if (!db) return error(503, 'no_usage_store');
      const repo = url.searchParams.get('repo') ?? '';
      if (!isRepoKey(repo)) return error(400, 'bad_repo');
      const days = [1, 7, 30, 365].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30;
      const tz = Math.min(840, Math.max(-720, Number(url.searchParams.get('tz')) || 0));
      const key = JSON.stringify(['code', repo, days, tz]);
      const held = reports.get(key);
      if (held && now() - held.at < REPORT_TTL_MS) return json(200, held.value);
      const value = await forgeHistory(db, { repo, days, tzOffsetMin: tz, now: now() });
      for (const [k, r] of reports) if (now() - r.at >= REPORT_TTL_MS) reports.delete(k);
      reports.set(key, { at: now(), value });
      return json(200, value);
    }
    if (url.pathname === '/api/usage') {
      if (!db) return error(503, 'no_usage_store');
      const days = Math.min(366, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const tz = Math.min(840, Math.max(-720, Number(url.searchParams.get('tz')) || 0));
      // ?project=a&project=b&model=…: '' is the no-project bucket. More than USAGE_FILTER_MAX values
      // in a dimension is refused, not cut: a cut filter would report less than was asked for.
      const filter = Object.fromEntries(FILTER_DIMS.map((d) => [d, [...new Set(url.searchParams.getAll(d).map((v) => v.slice(0, 200)))].sort()]));
      if (FILTER_DIMS.some((d) => filter[d].length > USAGE_FILTER_MAX)) return error(400, 'filter_too_large');
      const key = JSON.stringify([days, tz, filter]);
      const held = reports.get(key);
      if (held && now() - held.at < REPORT_TTL_MS) return json(200, held.value);
      const value = await report(db, { days, tzOffsetMin: tz, now: now(), filter });
      // One entry per range and filter: expired ones go, so the cache stays bounded.
      for (const [k, r] of reports) if (now() - r.at >= REPORT_TTL_MS) reports.delete(k);
      reports.set(key, { at: now(), value });
      return json(200, value);
    }
    return error(404, 'not_found');
  }

  const handle = (request) => route(request).catch((e) => {
    log(`request failed: ${e.message}`);   // never echoed to the client
    return error(500, 'internal');
  });
  return Object.assign(handle, { registry });
}
