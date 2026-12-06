// scripts/dashboard/public/view.mjs — pure view logic of the Mini App (no DOM), shared by
// app.js and the tests. Status comes from the gateway as reported by the host; the only thing
// the view adds is freshness: a session of an offline host reads `Stale`, never its last state.
// The page answers, in order: does anything need me, what is running, where.

import { STATUS, QUOTA_STALE_MS, LANDING_RED_MS, TASK_KINDS, agentName, providerName, platformOrder } from './shared/vocab.mjs';
import { quotaView, alertKey } from './shared/quota-model.mjs';
import { t } from './shared/i18n.mjs';

export { QUOTA_STALE_MS, agentName, quotaView, alertKey };
/** The statuses a session shows: the host's, or `stale` when its host went silent; in words via i18n `status.<st>`. */
export const DISPLAY_STATUSES = [...Object.keys(STATUS), 'stale'];
export const statusLabel = (st, lang = 'en') => t(`status.${st}`, lang);
const ATTENTION = ['needs_approval', 'needs_input'];
/** Most urgent first: what needs the human, then what runs, then the rest. */
const RANK = { ...Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.rank])), stale: Object.keys(STATUS).length };

/** The status chips: each a predicate over a session's display status; named by i18n `group.<key>`. */
export const GROUPS = {
  all: { has: () => true },
  attention: { has: (st) => ATTENTION.includes(st) },
  working: { has: (st) => st === 'working' },
  idle: { has: (st) => st === 'idle' },
  stale: { has: (st) => st === 'stale' },
};

export const displayStatus = (s) => (s.stale ? 'stale' : s.status);

export function sessionsOf(snapshot) {
  return snapshot.hosts.flatMap((h) => h.sessions);
}

/** The sessions running on one account (one budget: on any host), most urgent first, each with its host. */
export const accountSessions = (snapshot, key) =>
  sortSessions(snapshot.hosts.flatMap((h) => h.sessions.filter((s) => s.account === key).map((s) => ({ ...s, hostId: s.hostId ?? h.id }))));

const sortSessions = (sessions) => [...sessions].sort((a, b) =>
  (RANK[displayStatus(a)] ?? 9) - (RANK[displayStatus(b)] ?? 9) || String(a.project).localeCompare(String(b.project)));

/** Distinct host and project values, and how many sessions each status chip holds. */
export function filterOptions(snapshot) {
  const all = sessionsOf(snapshot);
  const uniq = (xs) => [...new Set(xs.filter(Boolean))].sort();
  const counts = Object.fromEntries(Object.entries(GROUPS).map(([k, g]) => [k, all.filter((s) => g.has(displayStatus(s))).length]));
  return { host: snapshot.hosts.map((h) => h.id), agent: uniq(all.map((s) => s.agent)), project: uniq(all.map((s) => s.project)), counts };
}

/** The one host order of every tab: online first, then by name. */
const sortHosts = (hosts) => [...hosts].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));

/**
 * `hosts` (hostsView) with their sessions narrowed by `filters` ({host, agent, project: '' = all;
 * group: a GROUPS key}) and sorted by urgency, host order kept. A narrowing filter drops empty hosts.
 */
export function applyFilters(hosts, filters) {
  const group = GROUPS[filters.group] ?? GROUPS.all;
  const narrowed = filters.agent || filters.project || (filters.group && filters.group !== 'all');
  return hosts.filter((h) => !filters.host || h.id === filters.host).map((h) => ({ ...h,
    sessions: sortSessions(h.sessions.filter((s) => (!filters.agent || s.agent === filters.agent)
      && (!filters.project || s.project === filters.project) && group.has(displayStatus(s)))) }))
    .filter((h) => !narrowed || h.sessions.length);
}

/** Live sessions waiting for the human, across hosts, most urgent first. */
export const attention = (snapshot) => sortSessions(sessionsOf(snapshot).filter((s) => !s.stale && ATTENTION.includes(s.status)));

/**
 * How long a session has been in its current state, from its last activity (the snapshot has no
 * per-state timestamp; status changes are activity, so it is the time since the last change).
 */
export function stateAge(s, now = Date.now(), lang = 'en') {
  const at = Date.parse(s.lastActivityAt);
  const word = s.stale ? null : ATTENTION.includes(s.status) ? 'waiting' : s.status === 'idle' || s.status === 'working' ? s.status : null;
  if (!word || !Number.isFinite(at)) return ago(s.lastActivityAt, now, lang);
  return t(`time.${word}`, lang, { span: span(now - at) });
}

/** A duration in its largest whole unit: <1m, 12m, 3h, 2d. */
function span(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

/**
 * When the session last posted to its Topic, or null when it never did: `style` 'ago' (reply 5m ago)
 * or 'clock', the 24h time (reply 14:05; a weekday or date before it when not today).
 */
export function replyTime(s, now = Date.now(), style = 'ago', lang = 'en') {
  const at = Date.parse(s.lastPostAt);
  if (!Number.isFinite(at)) return null;
  if (style !== 'clock') return t('time.replyAgo', lang, { span: span(now - at) });
  const hm = formatTime(at, { clock: '24', date: 'off', lang }), day = chatTime(s.lastPostAt, now, { clock: '24', lang });
  return t('time.reply', lang, { when: day === hm ? hm : `${day} ${hm}` });
}

/**
 * What is unread on this device: the host counts posts since the human spoke in the Topic, and
 * `seen` is the session's `posted` count when this page last opened the Topic, so posts that were
 * already there then are read here even if nobody wrote back.
 */
export function unreadHere(s, seen) {
  const unread = s.unread ?? 0, posted = s.posted ?? 0;
  return Number.isSafeInteger(seen) && seen <= posted ? Math.min(unread, posted - seen) : unread;
}

/**
 * Where tapping a session opens its Topic: at the latest post (`to` 'latest'), or at the first
 * unread one ('first') while everything the host counts is still unread here (once this page
 * opened the Topic, the first post still unread is not known, so the latest stands in).
 */
export function topicTarget(s, seen, to = 'latest') {
  const t = s.topic;
  if (!t) return null;
  const n = unreadHere(s, seen);
  if (to === 'first' && n && n === s.unread && t.firstUnreadUrl) return t.firstUnreadUrl;
  return t.latestUrl ?? t.url;
}

/**
 * The sessions view grouped `by` 'host' (the filtered hosts as they are) or 'project': one group
 * per project across hosts, by name, sessions by urgency; `online` when any of its hosts is.
 */
export function groupSessions(hosts, by = 'host', order = 'host') {
  if (by !== 'project') return hosts;
  const rank = new Map(hosts.map((h, i) => [h.id, i]));
  // Inside a project: by workstation (in the host order given), most urgent first within one; or by urgency alone.
  const arrange = (list) => (order === 'host' ? sortSessions(list).sort((a, b) => rank.get(a.hostId) - rank.get(b.hostId)) : sortSessions(list));
  const groups = new Map();
  for (const h of hosts) for (const s of h.sessions) {
    const id = s.project ?? t('session.unknownProject');
    const g = groups.get(id) ?? { id, online: false, sessions: [] };
    g.online ||= h.online;
    g.sessions.push({ ...s, hostId: s.hostId ?? h.id });
    groups.set(id, g);
  }
  return [...groups.values()].map((g) => ({ ...g, sessions: arrange(g.sessions) })).sort((a, b) => a.id.localeCompare(b.id));
}

/** What a session is called: its own name (renamed or generated), else its project. */
export const sessionLabel = (s, lang = 'en') => s.name ?? s.project ?? t('session.unknownProject', lang);

/**
 * A session's running tasks (scripts/bridge/activity-board.mjs: only what runs is reported), as listed
 * by kind in TASK_KINDS order, within a kind as listed (oldest first), each with how long it has run so far.
 */
export const taskView = (tasks = [], now = Date.now()) => tasks
  .map((x) => ({ ...x, for: countdown(now, x.startedAt) }))
  .sort((a, b) => TASK_KINDS.indexOf(a.kind) - TASK_KINDS.indexOf(b.kind));

/** A session's task lines: folded, the first `max` and how many more; open, all of them. */
export const taskLines = (tasks, open, max) => (open ? { shown: tasks, more: 0 } : { shown: tasks.slice(0, max), more: Math.max(0, tasks.length - max) });

/** A chat list's time column: the clock today, the weekday within a week, else the date. */
export function chatTime(iso, now = Date.now(), { clock = '24', lang = 'en' } = {}) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  const d = new Date(at), today = new Date(now);
  if (d.toDateString() === today.toDateString()) return formatTime(at, { clock, date: 'off', lang });
  return now - at < 6 * 86400000 ? cal(lang).weekday(d) : cal(lang).day(d);
}

/** A count badge as Telegram draws it: up to 99, then 99+. */
export const unreadBadge = (n) => (n > 99 ? '99+' : n > 0 ? String(n) : '');

const GB = 1024 ** 3;
const gb = (b) => (b / GB >= 10 ? Math.round(b / GB) : Math.round((b / GB) * 10) / 10);

/**
 * A host's load: `meters` (CPU, memory, then each GPU's compute and memory), each a short value
 * that always fits beside its bar, and `about`, what the hardware is (CPU model, cores, memory size and type, GPU models) — a
 * line of its own, so a long model name never crowds a number. Empty when nothing was reported.
 */
export function resourceView(r) {
  if (!r) return { meters: [], about: '' };
  const pct = (used, total) => Math.round((used / total) * 100);
  const meters = [];
  if (r.cpu !== null && r.cpu !== undefined) meters.push({ label: 'CPU', pct: r.cpu, text: `${r.cpu}%` });
  if (r.mem) meters.push({ label: 'RAM', pct: pct(r.mem.used, r.mem.total), text: `${gb(r.mem.used)}/${gb(r.mem.total)} GB` });
  const gpus = r.gpus ?? [];
  gpus.forEach((g, i) => {
    const label = gpus.length > 1 ? `GPU${i}` : 'GPU';
    meters.push({ label, pct: g.util ?? 0, text: `${g.util ?? '?'}%` });
    meters.push({ label: `${label} MEM`, pct: pct(g.memUsed, g.memTotal), text: `${gb(g.memUsed)}/${gb(g.memTotal)} GB` });
  });
  const about = [r.cpuModel, r.cores && `${r.cores} cores`, r.mem && `${gb(r.mem.total)} GB${r.mem.type ? ` ${r.mem.type}` : ''}`,
    ...gpus.map((g, i) => g.name && (gpus.length > 1 ? `GPU${i} ${g.name}` : g.name))].filter(Boolean).join(' · ');
  return { meters, about };
}

export function stats(snapshot) {
  const live = sessionsOf(snapshot).filter((s) => !s.stale);
  return { hostsOnline: snapshot.hosts.filter((h) => h.online).length, hosts: snapshot.hosts.length,
    working: live.filter((s) => s.status === 'working').length,
    attention: live.filter((s) => ATTENTION.includes(s.status)).length };
}

/**
 * An absolute time as this device chose to read it: `clock` '24' (default) or '12'; `date` 'day'
 * (21 Oct, default), 'iso' (2026-10-21) or 'off'. Local time zone.
 */
export function formatTime(ms, { clock = '24', date = 'day', lang = 'en' } = {}) {
  const d = new Date(ms);
  const c = cal(lang);
  const pad = (n) => String(n).padStart(2, '0');
  const h = d.getHours();
  const time = clock === '12' ? c.ampm(`${h % 12 || 12}:${pad(d.getMinutes())}`, h < 12) : `${pad(h)}:${pad(d.getMinutes())}`;
  const day = date === 'iso' ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : date === 'day' ? c.day(d) : '';
  return day ? `${day} ${time}` : time;
}
/** How a UI language writes a weekday, a short date and a 12h time: its i18n `cal.*` words. */
const cal = (lang) => ({
  weekday: (d) => t('cal.weekdays', lang).split(' ')[d.getDay()],
  day: (d) => t('cal.day', lang, { day: d.getDate(), month: d.getMonth() + 1, monthName: t('cal.months', lang).split(' ')[d.getMonth()] }),
  ampm: (hm, am) => t('cal.ampm', lang, { hm, am }),
});

export function ago(iso, now = Date.now(), lang = 'en') {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return t('time.never', lang);
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return t('time.justNow', lang);
  return t('time.ago', lang, { span: span(s * 1000) });
}

// ── Quota (per account; computed by the host, scripts/bridge/quota.mjs accountModels) ──


/** Time to `ms` in its two largest units: `4d 7h`, `3h 15m`, `12m`. */
export function countdown(ms, now = Date.now()) {
  const m = Math.max(0, Math.round((ms - now) / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${min}m` : `${min}m`;
}

/** An account's name: the agent (a subscription) or the platform (a balance), then its label. */
export const accountName = (q) => `${q.kind === 'balance' ? providerName(q.provider) : agentName(q.agent)}${q.label ? ` · ${q.label}` : ''}`;

/** Why an account needs the human, in one line; '' when it does not. `withReset: false` where the row already shows it. */
export function verdictText(q, { now = Date.now(), withReset = true, lang = 'en' } = {}) {
  const reset = withReset && q.bind?.resetsAt > now ? t('quota.resetSuffix', lang, { in: countdown(q.bind.resetsAt, now) }) : '';
  if (q.verdict === 'exhausted') return t('quota.exhausted', lang, { k: q.bind.k, reset });
  if (q.verdict === 'short') return t('quota.short', lang, { k: q.bind.k, eta: countdown(q.bind.forecast.eta, now), reset });
  return '';
}

/** A window's reset countdown; '' once the reset is past or unknown (a new window has none to show). */
export const resetText = (w, now = Date.now()) => (!w.renewed && w.resetsAt > now ? `↻ ${countdown(w.resetsAt, now)}` : '');

/** A window's label in the page's one unit, % left; a stale reading is a ceiling (`≤`) unless already exhausted. */
export function windowLabel(w, stale, unit = 'left', lang = 'en') {
  // A passed reset is all that is known: the last reading predates it, so the use now is unknown, not zero.
  if (w.renewed) return { text: t('quota.notRead', lang), title: t('quota.notReadTitle', lang), stale: false };
  const left = Math.max(0, Math.round(100 - w.used));
  const ceiling = stale && left > 0;
  const n = amount(w.used, unit);
  const bound = ceiling ? (unit === 'left' ? '≤' : '≥') : '';
  return { text: `${bound}${n}%`, title: t('quota.windowTitle', lang, { n, unit, ceiling }), stale: ceiling };
}

/** A window's use as the reader chose to see it: what is left (default) or what is used. The one place the unit is applied. */
export const amount = (used, unit = 'left') => Math.round(unit === 'left' ? Math.max(0, 100 - used) : Math.min(100, used));

const CURRENCY = { USD: '$', CNY: '¥', EUR: '€', GBP: '£' };

/**
 * A balance account as read: its amounts in one line (`$2.00 · ¥457.22`) or its error. It has no
 * windows, so nothing binds, nothing is left in %, and it never alerts: the shape quotaView
 * gives a subscription, so every account renders and sorts through the same code.
 */
export const balanceView = (a) => ({ ...a, stale: false, windows: [], bind: null, left: null, problems: [], verdict: a.error ? 'none' : 'ok',
  amounts: a.balances.map((x) => `${CURRENCY[x.currency] ?? `${x.currency} `}${x.amount.toFixed(2)}`).join(' · ') });

/** An email's local part, for a meta line with the full address in its title. */
export const emailName = (email) => email?.split('@')[0] ?? null;

/** Per agent, the account with most left on its binding window right now; exhausted and unread ones never win. */
export function bestAccounts(accounts) {
  const best = new Map();
  for (const q of accounts) {
    if (q.left === null || q.verdict === 'exhausted' || q.verdict === 'none') continue;
    if (!best.has(q.agent) || q.left > best.get(q.agent).left) best.set(q.agent, q);
  }
  return [...best].map(([agent, q]) => ({ agent, q }));
}

/**
 * Accounts that need the human: a window exhausted (a forecast run-out is shown on the account
 * row, never alerted); minus the alerts already read (`read`: alert keys). `index` is the
 * render's accountIndex, so a page computes each account's view once.
 */
export const quotaAlerts = (snapshot, now = Date.now(), read = [], index = accountIndex(snapshot, now)) =>
  [...index.values()]
    .filter((q) => q.verdict === 'exhausted' && !read.includes(alertKey(q)));


/**
 * Time ticks for a window's trend, whose axis runs from the window's opening to its reset, in
 * the reader's local time: a short window (≤ 1 day) ticks at every full hour labeled by the
 * hour of the day, a long one at every local midnight labeled by weekday and date. `pos` is
 * 0..1 along the axis; `now` is where the present sits on it (null once past the reset).
 */
export function timeTicks(w, now = Date.now(), lang = 'en') {
  if (!w.resetsAt || !w.windowMs) return { ticks: [], now: null };
  const start = w.resetsAt - w.windowMs;
  const daily = w.windowMs > 86400000;
  const first = new Date(start);
  if (daily) first.setHours(24, 0, 0, 0); else first.setMinutes(60, 0, 0);
  const ticks = [];
  for (const t = first; t.getTime() < w.resetsAt; daily ? t.setDate(t.getDate() + 1) : t.setHours(t.getHours() + 1)) {
    ticks.push({ at: t.getTime(), pos: (t.getTime() - start) / w.windowMs,
      label: daily ? `${cal(lang).weekday(t)} ${t.getDate()}` : String(t.getHours()).padStart(2, '0') });
  }
  return { ticks, now: now >= start && now <= w.resetsAt ? (now - start) / w.windowMs : null };
}

/**
 * The config tab: one row per editable key any host reports. The shared value is the freshest
 * online host's; a host reading another value is still syncing (`differs`), or overrides it
 * locally (`overrides`: a shared edit will not reach it). `meta` is the key's CONFIG_KEYS entry
 * (bounds or options), matching a project key to its `*` pattern; `group` is the section it shows
 * in. A change reads as one flow: `pending` (queued, or handed to a host), then `last`, the newest
 * outcome a host reported (applied or refused).
 */
/** The Config section a shared key belongs to, in the order shown. */
export const CONFIG_GROUPS = ['topics', 'dashboard', 'projects'];
const configGroup = (key) => (key.startsWith('bridge.projects.') ? 'projects' : key.startsWith('bridge.dashboard.') ? 'dashboard' : 'topics');

/** A shared key in words: its CONFIG_KEYS label (i18n `config.<pattern>`), a project key with its project. */
export function configLabel(key, metaKey, lang = 'en') {
  const label = t(`config.${metaKey}`, lang);
  return metaKey.includes('*') ? `${label} · ${key.split('.')[2]}` : label;
}

export function configView(snapshot) {
  const metas = snapshot.configKeys ?? [];
  // A `*` segment matches any one segment of the dotted key.
  const fits = (pattern, key) => { const p = pattern.split('.'), k = key.split('.'); return p.length === k.length && p.every((x, i) => x === '*' || x === k[i]); };
  const metaOf = (key) => metas.find((m) => m.key === key) ?? metas.find((m) => fits(m.key, key)) ?? null;
  // The shared value is read from the freshest online host; the hosts are listed in the one host order.
  const hosts = [...snapshot.hosts].filter((h) => h.config).sort((a, b) => Number(b.online) - Number(a.online)
    || String(b.lastSeen).localeCompare(String(a.lastSeen)));
  const keys = [...new Set(hosts.flatMap((h) => Object.keys(h.config.editable)))].sort();
  return {
    rows: keys.map((key) => {
      const reporting = hosts.filter((h) => key in h.config.editable);
      const value = reporting[0].config.editable[key];
      return { key, meta: metaOf(key), value, group: configGroup(key),
        differs: reporting.filter((h) => h.config.editable[key] !== value && !h.config.localOverrides.includes(key)).map((h) => ({ host: h.id, value: h.config.editable[key] })),
        overrides: reporting.filter((h) => h.config.localOverrides.includes(key)).map((h) => h.id),
        pending: (snapshot.configPending ?? []).find((c) => c.key === key) ?? null,
        last: snapshot.configLast?.[key] ?? null };
    }).filter((r) => r.meta),
    hosts: sortHosts(hosts),
  };
}

/** Every account as the reader sees it, by key: what a session (its `account`) or a host refers to. */
export const accountIndex = (snapshot, now = Date.now()) => new Map((snapshot.accounts ?? [])
  .map((a) => [a.key, a.kind === 'balance' ? balanceView(a) : quotaView(a, now)]));

/** An account in a few characters: the seat alias, else the email's name, else the agent or platform. */
export const accountTag = (q) => q.label ?? q.email?.split('@')[0] ?? (q.kind === 'balance' ? providerName(q.provider) : agentName(q.agent));

/**
 * The one host model every tab renders from: each host as the gateway reported it (online,
 * lastSeen, resources, sessions) plus the accounts it runs, in the one host order. An account is
 * one budget however many hosts spend it, so a shared one says where else it runs (`sharedWith`)
 * rather than reading as a second budget: its full card sits on the first host in order,
 * elsewhere `refTo` names that host. Every host is listed, with or without accounts.
 */
export function hostsView(snapshot, now = Date.now(), index = accountIndex(snapshot, now)) {
  const accounts = [...index.values()];
  const hosts = sortHosts(snapshot.hosts);
  const owner = new Map();
  for (const h of hosts) for (const q of accounts) if (q.hosts?.includes(h.id) && !owner.has(q.key)) owner.set(q.key, h.id);
  return hosts.map((h) => ({ ...h, accounts: accounts.filter((q) => q.hosts?.includes(h.id))
    .map((q) => ({ ...q, sharedWith: q.hosts.filter((x) => x !== h.id), refTo: owner.get(q.key) === h.id ? null : owner.get(q.key) })) }));
}

/**
 * The tabs' counts: what runs (sessions), the accounts (quota). `alert` marks the quota tab while
 * a quota alert stands. What happened is not kept here: alerts are sent to the dashboard bot's chat.
 */
export function tabs(snapshot, now = Date.now(), read = [], index = accountIndex(snapshot, now)) {
  return { sessions: sessionsOf(snapshot).length, quota: (snapshot.accounts ?? []).length, alert: quotaAlerts(snapshot, now, read, index).length > 0 };
}

const tokensOf = (r) => (r.input ?? 0) + (r.cache_read ?? 0) + (r.cache_write ?? 0) + (r.output ?? 0);

/** A token count as people read it: 950, 12k, 3.4M, 1.2B. */
export function tokenText(n) {
  if (!(n > 0)) return '0';
  for (const [v, s] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) if (n >= v) return `${(n / v).toFixed(n >= 10 * v ? 0 : 1).replace(/\.0$/, '')}${s}`;
  return String(Math.round(n));
}

/** Agent time as people read it: 45m, 3.5h, 120h. */
export const hoursText = (ms) => (!(ms > 0) ? '0' : ms < 3600000 ? `${Math.round(ms / 60000)}m` : `${(ms / 3600000).toFixed(ms < 36000000 ? 1 : 0).replace(/\.0$/, '')}h`);

/**
 * The Usage tab from the store's report (scripts/dashboard/usage-store.mjs report): totals, one
 * bar per day of the range (every day, empty ones too) split by platform (vocab.mjs platformOf: the agent's own subscription, else the provider), and the ranked lists.
 * `active` is agent time: turns' durations summed, so parallel sessions add up.
 */
export function usageView(report, now = Date.now(), tzOffsetMin = 0) {
  if (!report) return null;
  // Every platform the range spent on, in bar order: each gets its segment in every bucket.
  const platforms = [...new Set((report.daily ?? []).map((d) => d.platform))].sort(platformOrder);
  const emptyBucket = (day) => ({ day, ...Object.fromEntries(platforms.map((p) => [p, 0])), active: 0 });
  const byDay = new Map();
  let tokens = 0, active = 0, turns = 0, input = 0, cacheRead = 0, cacheWrite = 0;
  for (const d of report.daily ?? []) {
    const row = byDay.get(d.day) ?? emptyBucket(d.day);
    row[d.platform] += tokensOf(d);
    row.active += d.active_ms ?? 0;
    byDay.set(d.day, row);
    tokens += tokensOf(d); active += d.active_ms ?? 0; turns += d.turns ?? 0;
    input += d.input ?? 0; cacheRead += d.cache_read ?? 0; cacheWrite += d.cache_write ?? 0;
  }
  const hourly = report.unit === 'hour';
  const days = rangeBuckets(report, now, tzOffsetMin).map((day) => byDay.get(day) ?? emptyBucket(day));
  const max = Math.max(1, ...days.map((d) => platforms.reduce((n, p) => n + d[p], 0)));
  // `value` is what a filter sends back: '' for the no-project bucket.
  // A share is of its own list: under a filter, a list spans more than the filtered totals.
  const list = (rows) => {
    const sum = rows.reduce((n, r) => n + tokensOf(r), 0);
    return rows.map((r) => ({ name: r.k ?? 'unknown', value: r.k ?? '', selected: r.selected === true, tokens: tokensOf(r),
      share: sum ? tokensOf(r) / sum : 0, active: r.active_ms ?? 0, turns: r.turns ?? 0 }));
  };
  return {
    unit: hourly ? 'hour' : 'day',
    totals: { tokens, active, turns, costUsd: report.costUsd ?? null, cacheHit: input + cacheRead + cacheWrite ? cacheRead / (input + cacheRead + cacheWrite) : null },
    days: days.map((d) => ({ ...d, segs: platforms.map((platform) => ({ platform, tokens: d[platform], pct: (d[platform] / max) * 100 })) })),
    projects: list(report.projects ?? []), models: list(report.models ?? []), machines: list(report.machines ?? []),
  };
}

/** Every bucket label of a report's range, oldest first: a 24 h report by hour ('YYYY-MM-DDTHH'), any other by day. */
function rangeBuckets(report, now, tzOffsetMin) {
  const hourly = report.unit === 'hour';
  const ms = hourly ? 3600000 : 86400000;
  const today = Math.floor((now + tzOffsetMin * 60000) / ms);
  return Array.from({ length: hourly ? 24 : report.days }, (_, i) => new Date((today - (hourly ? 23 : report.days - 1) + i) * ms).toISOString().slice(0, hourly ? 13 : 10));
}

/**
 * The Usage tab's HPC section from the report's `hpc` (usage-store.mjs hpcReport), or null when no
 * login was read in range: core-hours per bucket (each bucket's last 24 h reading per login,
 * summed) and one line per login — its newest reading, or why it was not read. A billed login's
 * budget is `ahead` when spent plus committed is a larger share of it than of its window.
 */
export function hpcView(report, now = Date.now(), tzOffsetMin = 0) {
  const hpc = report?.hpc;
  if (!hpc?.latest?.length) return null;
  const byDay = new Map((hpc.series ?? []).map((s) => [s.day, s.core_hours]));
  const days = rangeBuckets(report, now, tzOffsetMin).map((day) => ({ day, coreHours: byDay.get(day) ?? 0 }));
  const max = Math.max(1e-9, ...days.map((d) => d.coreHours));
  const grants = hpc.latest.map((g) => {
    const total = g.budget_core_hours;
    const used = total > 0 ? ((g.budget_spent ?? 0) + (g.budget_committed ?? 0)) / total : null;
    return { name: `${g.cluster}/${g.account}`, role: g.role ?? null, at: g.observed_at, why: g.read ? null : g.why,
      jobs: g.jobs, coreHours: g.core_hours, cpuEfficiency: g.cpu_efficiency, failures: (g.failed ?? 0) + (g.oom ?? 0) + (g.timeout ?? 0),
      oom: g.oom ?? 0, storage: g.storage, files: g.files,
      budget: used === null ? null : { used, window: g.budget_window, ahead: used > (g.budget_window ?? 0), spent: g.budget_spent,
        committed: g.budget_committed, total, until: g.budget_until } };
  });
  return { unit: report.unit === 'hour' ? 'hour' : 'day', days: days.map((d) => ({ ...d, pct: (d.coreHours / max) * 100 })),
    totals: { coreHours: hpc.latest.reduce((n, g) => n + (g.read ? g.core_hours ?? 0 : 0), 0) }, grants };
}

/**
 * The Landing panel (registry.mjs landing): one row per family repo as a host's landing door last
 * reported it — its open PRs, the oldest one's age, the first blocker, how long its tip has been red
 * (`redLong` past LANDING_RED_MS, the same line the alert is raised at) and its merge-blocking rules.
 */
export function landingView(snapshot, now = Date.now()) {
  return (snapshot.landing ?? []).map((r) => {
    const since = r.red_since ? Date.parse(r.red_since) : null;
    const redMs = since === null ? null : Math.max(0, now - since);
    return { ...r, oldestMs: r.oldest_s == null ? null : r.oldest_s * 1000, redMs, redLong: redMs !== null && redMs > LANDING_RED_MS };
  });
}

// ── Code (per repository; read by the hosts that reach each forge, scripts/bridge/forges.mjs) ──

/**
 * The Code tab for the last `days` (1 = 24 h): the repos with activity in range, newest push
 * first, each with its default branch's CI, its branches active in range — each with its open PR
 * and the sessions working on it (by repo key and branch: an exact link) — and its open PRs.
 * `attention` lists what needs the human, most urgent kind first (a repo no host could read, first);
 * `inactive` counts shown repos idle in range, `hidden` those not chosen for this device.
 */
export function codeView(snapshot, days, now = Date.now(), chosen = null) {
  const since = now - days * 86400000;
  const recent = (t) => t != null && Date.parse(t) >= since;
  const sessions = sessionsOf(snapshot).filter((s) => s.repo);
  // Shown: the device's choice (`chosen`: repo keys) if it made one, else each repo's default (its source's `show`).
  const all = (snapshot.repos ?? []).filter((r) => (chosen ? chosen.includes(r.key) : r.pinned !== false));
  // A repo that could not be read is always listed: its error is the news.
  const repos = all.filter((r) => r.error || recent(r.pushedAt) || r.branches.some((b) => recent(b.at)) || r.pulls.some((p) => recent(p.updatedAt)))
    .map((r) => {
      const branches = r.branches.filter((b) => recent(b.at) || b.name === r.defaultBranch)
        .map((b) => ({ ...b, pull: r.pulls.find((p) => p.head === b.name) ?? null,
          sessions: sessions.filter((s) => s.repo === r.key && s.branch === b.name) }));
      return { ...r, branches, mainCi: r.branches.find((b) => b.name === r.defaultBranch)?.ci ?? null };
    });
  const attention = [];
  for (const r of repos) {
    if (r.error) attention.push({ kind: 'unreadable', repo: r });
    // A failing default branch is one item, with the sessions on it: not a second "session" item.
    if (r.mainCi === 'failure') attention.push({ kind: 'main-failing', repo: r, branch: r.defaultBranch,
      sessions: r.branches.find((x) => x.name === r.defaultBranch)?.sessions ?? [] });
    for (const p of r.pulls) if (p.ci === 'failure') attention.push({ kind: 'pr-failing', repo: r, pull: p });
    for (const p of r.pulls) if (p.conflict) attention.push({ kind: 'pr-conflict', repo: r, pull: p });
    for (const b of r.branches) {
      if (b.ci === 'failure' && b.sessions.length && b.name !== r.defaultBranch) attention.push({ kind: 'session-failing', repo: r, branch: b.name, sessions: b.sessions });
    }
  }
  const ORDER = ['unreadable', 'main-failing', 'pr-failing', 'pr-conflict', 'session-failing'];
  attention.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  return { repos, attention, inactive: all.length - repos.length, hidden: (snapshot.repos ?? []).length - all.length };
}

/**
 * The account a session spends, named as the Quota tab names it (accountTag: its seat label, else
 * its email's name), from `q` its account reading; with no reading, its API platform or its
 * Claude seat; null when nothing tells (one base account: nothing to tell apart).
 */
export const sessionAccountLabel = (s, q) => (q ? accountTag(q) : s.provider ? providerName(s.provider) : s.seat ?? null);

/** Search results at most: a search is to find a thing, not to list everything. */
export const SEARCH_MAX = 100;

/**
 * Everything the dashboard shows, searched: hosts, sessions, their tasks, accounts, repositories,
 * branches, pull requests and shared settings. A result matches when every term of `query`
 * appears (case-insensitive) in any of its fields. Each result says where it leads: a `session`
 * (its Topic), a `url` (the forge), else a `tab`. Results in that order, at most `max`.
 */
export function searchAll(snapshot, query, { now = Date.now(), lang = 'en', max = SEARCH_MAX } = {}) {
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const hit = (...fields) => { const hay = fields.flat().filter((f) => f !== null && f !== undefined && f !== '').join('\n').toLowerCase(); return terms.every((x) => hay.includes(x)); };
  const out = [];
  const add = (r) => out.push(r);
  for (const h of snapshot.hosts ?? []) {
    const r = h.resources;
    if (hit(h.id, r?.cpuModel, (r?.gpus ?? []).map((g) => g.name))) add({ kind: 'host', title: h.id, sub: h.online ? t('sessions.count', lang, { n: h.sessions.length }) : '', tab: 'sessions' });
  }
  for (const s of sessionsOf(snapshot)) {
    const where = [s.hostId, s.project, s.branch].filter(Boolean).join(' · ');
    const q = s.account ? (snapshot.accounts ?? []).find((a) => a.key === s.account) : undefined;
    if (hit(s.name, s.display, s.project, s.branch, s.hostId, s.agent, s.seat, s.account, s.provider, s.repo, s.id, s.waiting, sessionAccountLabel(s, q), q?.email))
      add({ kind: 'session', title: sessionLabel(s, lang), sub: [statusLabel(s.status, lang), where].join(' · '), session: s, tab: 'sessions' });
    for (const x of s.tasks ?? []) {
      if (hit(x.label, x.kind)) add({ kind: 'task', title: x.label, sub: [t(`task.${x.kind}`, lang), countdown(now, x.startedAt), sessionLabel(s, lang), s.hostId].join(' · '), session: s, tab: 'sessions' });
    }
  }
  for (const a of snapshot.accounts ?? []) {
    if (hit(a.label, a.email, a.detail, a.agent, a.provider, a.key, a.hosts))
      add({ kind: 'account', title: accountName(a), sub: [a.email, a.detail].filter(Boolean).join(' · '), tab: 'quota' });
  }
  for (const r of snapshot.repos ?? []) {
    if (hit(r.name, r.key)) add({ kind: 'repo', title: r.name, sub: r.error ?? r.key, url: r.url, tab: 'code' });
    for (const b of r.branches ?? []) {
      if (hit(b.name, b.author)) add({ kind: 'branch', title: `${r.name} ${b.name}`, sub: [b.author, b.ci].filter(Boolean).join(' · '),
        url: r.url && `${r.url}/${r.forge === 'github' ? 'tree' : 'src/branch'}/${encodeURIComponent(b.name)}`, tab: 'code' });
    }
    for (const p of r.pulls ?? []) {
      if (hit(`#${p.number}`, p.title, p.author, p.head, p.base)) add({ kind: 'pull', title: `#${p.number} ${p.title ?? ''}`.trim(), sub: [r.name, p.author, `${p.head} → ${p.base}`].filter(Boolean).join(' · '), url: p.url, tab: 'code' });
    }
  }
  for (const row of configView(snapshot).rows) {
    const label = configLabel(row.key, row.meta.key, lang);
    if (hit(row.key, label)) add({ kind: 'config', title: label, sub: `${row.key} = ${JSON.stringify(row.value)}`, tab: 'config' });
  }
  return out.slice(0, max);
}

/*
 * Unread sessions, per device: one record per session id, `{ p, w, m }` — `p` the session's
 * `posted` when this device last read it (unreadHere's `seen`), `w` the wait (approval or question)
 * it last saw, `m` marked unread by hand. A session is unread here when unreadHere counts posts,
 * when it was marked unread, or when it newly waits for you. Tool activity alone is not.
 */
const waitKey = (s) => (s.status === 'needs_approval' || s.status === 'needs_input' ? `${s.status}:${s.waiting ?? ''}` : null);
/** The record of a session read as it is now: opening its Topic, expanding it, Mark read. */
export const readMark = (s) => ({ p: s.posted ?? 0, w: waitKey(s) });
/** Marked unread by hand (Telegram's Mark as unread): stays until read again, whatever arrives. */
export const unreadMark = (s, rec) => ({ ...(rec ?? readMark(s)), m: true });
/**
 * A session's unread state against its record: `count` the posts unread here (the badge's number),
 * `unread` whether the row is unread at all (a badge with no number is a dot). No record (never seen
 * on this device): nothing is unread.
 */
export function unreadState(s, rec) {
  if (!rec || typeof rec !== 'object') return { count: 0, unread: false };
  const count = unreadHere(s, rec.p), w = waitKey(s);
  return { count, unread: count > 0 || rec.m === true || (w !== null && w !== rec.w) };
}
/** How many of `sessions` are unread against `seen`. */
export const unreadCount = (sessions, seen) => sessions.filter((s) => unreadState(s, seen[s.id]).unread).length;
/**
 * Where the Sessions tab's unread badge jumps: `order` is the session ids as the page shows them,
 * `unread` the ids unread here. The first unread one; tapped again (`last` = the one it jumped to),
 * the next unread after it, wrapping round. Null when nothing is unread.
 */
export function nextUnread(order, unread, last = null) {
  const list = order.filter((id) => unread.has(id));
  if (!list.length) return null;
  const at = last === null ? -1 : order.indexOf(last);
  return (at < 0 ? null : list.find((id) => order.indexOf(id) > at)) ?? list[0];
}
/**
 * `seen` brought up to `sessions`: a session new to this device is read as it is (no flood on a
 * first load), one gone is dropped, a malformed record is replaced, and a wait that ended is
 * forgotten (so the next wait is new even if it reads the same).
 */
export function syncSeen(sessions, seen) {
  const out = {};
  for (const s of sessions) {
    const r = seen?.[s.id];
    out[s.id] = !r || typeof r !== 'object' || !Number.isSafeInteger(r.p) ? readMark(s) : waitKey(s) === null && r.w != null ? { ...r, w: null } : r;
  }
  return out;
}
