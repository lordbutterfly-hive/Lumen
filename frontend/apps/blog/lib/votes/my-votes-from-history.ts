/**
 * ★★★ A WHOLE PAGE OF "DID I VOTE ON THIS" FROM ONE READ OF MY OWN VOTE HISTORY
 * (2026-10-09, owner: "check how ecency does it so they dont get hit").
 *
 * `/api/comment-vote/bulk` used to answer a page by asking the node once PER
 * POST (`database_api.list_votes`, eight at a time). One signed-in home feed
 * was 14-37 requests inside the same second, and `api.openhive.network` throttles
 * by address: on 2026-10-09, 84 of the 92 `429 Too many requests` in the server
 * log were these lookups, every burst one reader opening `/`, and the 429s moved
 * the whole process onto a fallback node that then stalled a post page for 16s.
 *
 * Ecency never asks: its cards read the viewer's vote out of `active_votes`,
 * because every signed-in page it serves was fetched fresh for that reader.
 * Lumen cannot lean on that alone. A stored home feed is re-served for up to 18h
 * and a topic seed is shared by everyone, trimmed with NO viewer, so its
 * `active_votes` holds nobody's upvote (see lib/feed/seed-trim.ts and
 * votes-component.tsx's `mayHaveVoted`). So the question still has to be asked,
 * just not per post: `account_history_api.get_account_history` filtered to
 * `vote_operation` returns this reader's votes (and the votes others cast on
 * their posts) newest first, 1000 a call. Measured 2026-10-09: one call is
 * 0.5-1.5s and reached back 3 weeks for lordbutterfly, 10 days for monsterbuster.
 *
 * ★ WHAT ONE PAGE OF HISTORY CAN AND CANNOT PROVE.
 *  - A vote by me on the post IN the scanned window: the newest one is my
 *    current vote, including an unvote (weight 0), which must come back as a
 *    row with `vote_percent: 0` exactly as `list_votes` returns it. Answering
 *    `null` there would let the card fall back to a stale `active_votes` row
 *    and show a vote I removed.
 *  - No vote in the window: that is "no vote" ONLY if the window reaches back
 *    past the post's creation (nobody can vote on a post before it exists), or
 *    the scan reached the start of the account. Hive keeps votes on paid-out
 *    posts (measured: `list_votes` still returns a 3-week-old vote), so "nothing
 *    in the last 7 days" is NOT "never voted" and is not used as a rule.
 *  - Anything else is unresolved and goes back to the per-post lookup.
 *
 * Pure on purpose (no wax, no fetch), so lib/__tests__ can run it without a
 * chain: see lib/__tests__/my-votes-from-history.test.ts.
 */

/** hived's own ceiling for `get_account_history`'s `limit`. */
export const VOTE_HISTORY_PAGE_LIMIT = 1000;

/** Pages of 1000 to walk before handing what is left to the per-post lookup. */
export const VOTE_HISTORY_MAX_PAGES = 3;

/**
 * An older page costs one request and a per-post lookup costs one request, so a
 * page is only worth reading if it is expected to settle at least two posts.
 * Measured 2026-10-09 without this rule: a profile of old posts read three pages
 * and then asked per post anyway, 23 requests where the old route made 20.
 */
export const VOTE_HISTORY_MIN_SETTLED_PER_PAGE = 2;

/** `vote_operation` is op type id 0. */
export const VOTE_OPERATION_ID = 0;

/** Steem's genesis (2016-03-24): nothing on this chain was created earlier. */
const CHAIN_EPOCH_SECONDS = 1458835200;

export interface VoteTarget {
  author: string;
  permlink: string;
  /** Post creation time in ms, or null when the caller did not say. */
  created: number | null;
}

/** The two fields every caller reads (`voter`, `vote_percent`), in `list_votes`' own shape. */
export interface HistoryVoteRow {
  voter: string;
  author: string;
  permlink: string;
  vote_percent: number;
  last_update: string | null;
}

export interface MyVoteHistory {
  /** Newest vote by the reader per `author/permlink`. */
  votes: Map<string, { weight: number; at: number | null; lastUpdate: string | null }>;
  /** True once the scan reached the account's first matching operation. */
  complete: boolean;
  /** Timestamp (ms) of the oldest operation scanned so far. */
  oldestAt: number | null;
  /** Sequence number of the oldest operation scanned so far. */
  oldestSequence: number | null;
  /** How much time the last page covered (newest row to oldest row), in ms. */
  lastPageSpanMs: number | null;
  pages: number;
}

export function emptyVoteHistory(): MyVoteHistory {
  return { votes: new Map(), complete: false, oldestAt: null, oldestSequence: null, lastPageSpanMs: null, pages: 0 };
}

export function voteKey(author: string, permlink: string): string {
  return `${author}/${permlink}`;
}

/**
 * Hive prints UTC with no zone ("2026-10-09T12:43:36"), and `Date.parse` reads a
 * zoneless date-time as LOCAL time, which would move every comparison below by
 * the server's offset.
 */
export function parseChainTime(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== 'string' || !value) return null;
  const iso = /(?:[zZ]|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The creation time a card sends with its target: whole seconds since the epoch,
 * because it rides in a query string and an ISO date is three times longer.
 */
export function createdToSeconds(created: unknown): number | null {
  const ms = parseChainTime(created);
  return ms === null ? null : Math.floor(ms / 1000);
}

/** Server side of `createdToSeconds`: anything that is not a plausible chain time is "not said". */
export function createdFromSeconds(value: unknown, now: number = Date.now()): number | null {
  const seconds = typeof value === 'number' ? value : typeof value === 'string' && value ? Number(value) : NaN;
  if (!Number.isInteger(seconds)) return null;
  if (seconds < CHAIN_EPOCH_SECONDS || seconds * 1000 > now + 24 * 60 * 60_000) return null;
  return seconds * 1000;
}

interface VoteOpValue {
  voter?: unknown;
  author?: unknown;
  permlink?: unknown;
  weight?: unknown;
}

/** Both shapes a node may use: `{op: {type, value}}` (hafah) and `{op: ['vote', value]}` (legacy). */
function readVoteOp(row: unknown): { value: VoteOpValue; timestamp: unknown } | null {
  if (!row || typeof row !== 'object') return null;
  const { op, timestamp } = row as { op?: unknown; timestamp?: unknown };
  if (Array.isArray(op)) {
    return op[0] === 'vote' && op[1] && typeof op[1] === 'object' ? { value: op[1] as VoteOpValue, timestamp } : null;
  }
  if (op && typeof op === 'object') {
    const { type, value } = op as { type?: unknown; value?: unknown };
    return type === 'vote_operation' && value && typeof value === 'object'
      ? { value: value as VoteOpValue, timestamp }
      : null;
  }
  return null;
}

/**
 * Fold one page of `get_account_history` rows into `history`. Pages arrive newest
 * first, so a key already present came from a NEWER page and is kept.
 */
export function absorbVoteHistoryPage(
  history: MyVoteHistory,
  voter: string,
  rows: ReadonlyArray<readonly [number, unknown]>,
  limit: number
): MyVoteHistory {
  const me = voter.toLowerCase();
  const sorted = [...rows].filter((r) => Array.isArray(r) && Number.isInteger(r[0])).sort((a, b) => b[0] - a[0]);
  let pageNewest: number | null = null;
  let pageOldest: number | null = null;
  for (const [sequence, row] of sorted) {
    const at = parseChainTime((row as { timestamp?: unknown } | null)?.timestamp);
    if (at !== null) {
      if (pageNewest === null || at > pageNewest) pageNewest = at;
      if (pageOldest === null || at < pageOldest) pageOldest = at;
    }
    if (at !== null && (history.oldestAt === null || at < history.oldestAt)) history.oldestAt = at;
    if (history.oldestSequence === null || sequence < history.oldestSequence) history.oldestSequence = sequence;

    const vote = readVoteOp(row);
    if (!vote) continue;
    const { voter: v, author, permlink, weight } = vote.value;
    if (typeof v !== 'string' || v.toLowerCase() !== me) continue;
    if (typeof author !== 'string' || typeof permlink !== 'string') continue;
    const w = Number(weight);
    if (!Number.isFinite(w)) continue;
    const key = voteKey(author.toLowerCase(), permlink);
    if (history.votes.has(key)) continue;
    history.votes.set(key, {
      weight: w,
      at,
      lastUpdate: typeof vote.timestamp === 'string' ? vote.timestamp : null
    });
  }
  history.pages += 1;
  history.lastPageSpanMs = pageNewest !== null && pageOldest !== null ? pageNewest - pageOldest : null;
  // Same two end-of-history signals the wallet pager uses (features/wallet/lib/
  // history-groups.ts `nextCursorFrom`): a SHORT page, or sequence 0.
  if (rows.length < limit || history.oldestSequence === 0) history.complete = true;
  return history;
}

/**
 * Answer what the history can prove; return the rest as `unresolved`.
 * `answers` holds a row (voted or unvoted) or null (no vote).
 */
export function answerFromVoteHistory(
  history: MyVoteHistory,
  voter: string,
  targets: readonly VoteTarget[]
): { answers: Map<string, HistoryVoteRow | null>; unresolved: VoteTarget[] } {
  const answers = new Map<string, HistoryVoteRow | null>();
  const unresolved: VoteTarget[] = [];
  for (const target of targets) {
    const key = voteKey(target.author, target.permlink);
    const hit = history.votes.get(key);
    // A vote older than the post itself was cast on an earlier post at the same
    // permlink (deleted and re-posted), which took its votes with it.
    const hitCounts = !!hit && !(target.created !== null && hit.at !== null && hit.at < target.created);
    if (hit && hitCounts) {
      answers.set(key, {
        voter,
        author: target.author,
        permlink: target.permlink,
        vote_percent: hit.weight,
        last_update: hit.lastUpdate
      });
      continue;
    }
    // Strictly older than the post: a vote in the same second as the oldest
    // scanned row could sit just below it in sequence order and be unseen.
    const windowCoversPost =
      target.created !== null && history.oldestAt !== null && history.oldestAt < target.created;
    if (history.complete || windowCoversPost) {
      answers.set(key, null);
      continue;
    }
    unresolved.push(target);
  }
  return { answers, unresolved };
}

/**
 * Whether one more (older) page is expected to settle enough posts to beat asking
 * for them one by one. The next page is assumed to reach back about as far as
 * the last one did; a reader's voting pace varies, so this is an estimate, and a
 * wrong guess costs one request either way. A target with no creation time can
 * only be settled by finding its vote or reaching the start of the account, so
 * it never counts toward reading further.
 */
export function shouldReadOlderVoteHistory(history: MyVoteHistory, unresolved: readonly VoteTarget[]): boolean {
  if (history.complete || history.pages >= VOTE_HISTORY_MAX_PAGES) return false;
  if (history.oldestSequence === null || history.oldestSequence <= 0) return false;
  if (history.oldestAt === null || history.lastPageSpanMs === null || history.lastPageSpanMs <= 0) return false;
  const reach = history.oldestAt - history.lastPageSpanMs;
  const settled = unresolved.filter((t) => t.created !== null && t.created > reach).length;
  return settled >= VOTE_HISTORY_MIN_SETTLED_PER_PAGE;
}
