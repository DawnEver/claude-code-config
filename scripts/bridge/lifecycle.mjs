// scripts/bridge/lifecycle.mjs — the one session lifecycle, for every host (docs/bridge.md
// "Session lifecycle"). Pure: each transition mutates the session record and returns the
// Telegram actions the daemon must run, in order, on that session's write queue.
//
//   none   registered, no Topic yet: a Topic is created lazily, on the first real activity
//   open   Topic open
//   closed Topic closed (idle), session still registered; closedAt recorded
//   ended  session gone; its Topic is closed and ages towards deletion
//
// Actions: 'create' (new Topic, status card as its first message), 'reopen', 'close'.
// Events are messages, state is edits: up/down post nothing; the status card shows them.

/** @param {{key: string, cached: {topicId, closedAt?}|null, now: number}} */
export function newSession({ key, cached, now }) {
  return {
    key,
    topicId: cached?.topicId ?? null,
    statusMessageId: Number.isSafeInteger(cached?.statusMessageId) ? cached.statusMessageId : null,
    state: cached ? (cached.closedAt != null ? 'closed' : 'open') : 'none',
    closedAt: cached?.closedAt ?? null,
    lastActivity: now,
    // What the Topic holds since the human last wrote there, kept across daemon restarts: the
    // count of posts, and the standing "waiting for you" mention's message id (deleted once followed).
    unread: Number.isSafeInteger(cached?.unread) && cached.unread > 0 ? cached.unread : 0,
    mention: Number.isSafeInteger(cached?.mention) ? cached.mention : null,
    report: Array.isArray(cached?.report) ? cached.report.filter(Number.isSafeInteger) : null,   // the standing report's message ids
    // Where the dashboard opens the Topic: the first post not yet read and the latest one; and a
    // running count of posts, so a page can tell what arrived since it last opened the Topic.
    firstUnread: Number.isSafeInteger(cached?.firstUnread) ? cached.firstUnread : null,
    lastPost: Number.isSafeInteger(cached?.lastPost) ? cached.lastPost : null,
    posted: Number.isSafeInteger(cached?.posted) && cached.posted > 0 ? cached.posted : 0,
    lastPostAt: Number.isSafeInteger(cached?.lastPostAt) ? cached.lastPostAt : null,
  };
}

/** Any prompt, progress, final, approval, attachment or Telegram inject. */
export function onActivity(s, now) {
  if (s.state === 'ended') return [];
  s.lastActivity = now;
  const was = s.state;
  s.state = 'open';
  s.closedAt = null;
  if (was === 'none') return ['create'];
  if (was === 'closed') return ['reopen'];
  return [];
}

/** Close an open Topic after `minutes` without activity (0 = never). */
export function onIdleTick(s, now, minutes) {
  if (!(minutes > 0) || s.state !== 'open' || !s.topicId || now - s.lastActivity < minutes * 60000) return [];
  s.state = 'closed';
  s.closedAt = now;
  return ['close'];
}

/** The session ended, or turned out not to be a main session: close an open Topic quietly. */
export function onDown(s, now) {
  const was = s.state;
  s.state = 'ended';
  if (was !== 'open' || !s.topicId) return [];
  s.closedAt = now;
  return ['close'];
}


/** Telegram says the Topic no longer exists. */
export function onTopicGone(s) {
  s.topicId = null;
  s.unread = 0;
  s.mention = null;   // its message went with the Topic
  s.report = null;
  s.firstUnread = s.lastPost = null;
  s.state = 'open';
  s.closedAt = null;
  return ['create'];
}

/** Telegram refused a post because the Topic is closed (e.g. closed by hand). */
export function onTopicFoundClosed(s) {
  s.state = 'open';
  s.closedAt = null;
  return ['reopen'];
}

/** The topics.json entry for a session, or null when it holds no Topic. */
export function cacheEntry(s, title) {
  if (!s.topicId) return null;
  return { topicId: s.topicId, title, ...(s.closedAt != null ? { closedAt: s.closedAt } : {}),
    ...(s.statusMessageId ? { statusMessageId: s.statusMessageId } : {}),
    ...(s.unread ? { unread: s.unread } : {}), ...(s.mention ? { mention: s.mention } : {}),
    ...(s.report?.length ? { report: s.report } : {}),
    ...(s.firstUnread ? { firstUnread: s.firstUnread } : {}), ...(s.lastPost ? { lastPost: s.lastPost } : {}),
    ...(s.posted ? { posted: s.posted } : {}), ...(s.lastPostAt != null ? { lastPostAt: s.lastPostAt } : {}) };
}
