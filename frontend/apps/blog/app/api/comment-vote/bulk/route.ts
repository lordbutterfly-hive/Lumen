import { NextRequest, NextResponse } from 'next/server';
import { getLogger } from '@ui/lib/logging';
import { getChain } from '@transaction/lib/chain';
import { getListVotesByCommentVoter } from '@transaction/lib/hive-api';
import { withRetry } from '@transaction/lib/retry';
import { withHiveRetry } from '@smart-signer/lib/hive-network-error';
import { isPermlinkValid } from '@/blog/utils/validate-links';
import { nextCursorFrom, operationFilterMask, pageBoundsFromCursor } from '@/blog/features/wallet/lib/history-groups';
import {
  VOTE_HISTORY_PAGE_LIMIT,
  VOTE_OPERATION_ID,
  absorbVoteHistoryPage,
  answerFromVoteHistory,
  createdFromSeconds,
  emptyVoteHistory,
  shouldReadOlderVoteHistory,
  voteKey,
  type MyVoteHistory,
  type VoteTarget
} from '@/blog/lib/votes/my-votes-from-history';

const logger = getLogger('app');

const ACCOUNT_SHAPE = /^[a-z][a-z0-9.-]{1,15}$/;

/** Same shape of ceiling `/api/lite/block/state-bulk` puts on its own batch, and for
 *  the same reason: this travels in a query string, and one page's worth of posts is
 *  20-30. Over the cap the extra pairs are dropped rather than the batch rejected —
 *  a card whose answer is missing simply falls back to "no vote", which is the same
 *  state it shows today while its own request is in flight. */
const MAX_TARGETS = 100;

/** Bound the fan-out against the chain node: 19 posts is one page, but the cap above
 *  allows 100, and 100 simultaneous `list_votes` calls is a self-inflicted flood.
 *  Since 2026-10-09 this fan-out only runs for what the vote history could not
 *  settle (see `readMyVoteHistory`), or for everything if that read failed. */
const CONCURRENCY = 8;

const VOTE_FILTER = operationFilterMask([VOTE_OPERATION_ID]);

/**
 * GET /api/comment-vote/bulk?voter=<name>&targets=<json> — `/api/comment-vote`, batched.
 *
 * ★★★ THE N+1. Measured in a real signed-in browser on `/@lordbutterfly`
 * (2026-08-13): **19 separate `/api/comment-vote` requests on one profile load**,
 * 400-590ms each, one per rendered post, plus the same shape on the home feed and
 * on every comment in a post thread. They are all the identical question — "has
 * this one viewer voted on this post" — asked once per card, and the browser
 * serialises them behind its per-host connection limit, which is what put the last
 * request on that page 12.7s after the click.
 *
 * The single-item route stays exactly as it is and keeps its callers; this answers
 * the same question for a page's worth of posts in ONE round trip.
 *
 * ★★★ AND ONE ROUND TRIP TO THE NODE, NOT ONE PER POST (2026-10-09). The batch
 * above still asked the node once per target, eight at a time, and that burst is
 * what `api.openhive.network` throttles: 84 of the day's 92 `429`s were these
 * lookups, each burst one signed-in reader opening the home feed. The answers now
 * come from ONE `get_account_history` read of the reader's own votes (see
 * `lib/votes/my-votes-from-history.ts` for what that read can and cannot prove,
 * and why Ecency's "just read active_votes" is not enough for Lumen's stored and
 * shared feeds). Only targets older than the history reaches, or sent without a
 * creation time, still go to `list_votes`, through the unchanged loop below. If the
 * history read fails, every target does, which is exactly the behaviour before.
 *
 * `targets` is a JSON array of `[author, permlink]` or `[author, permlink, created]`
 * tuples, `created` being the post's creation time in whole seconds since the
 * epoch (the terse-tuple convention `/api/lite/block/state-bulk` uses); `voter` is
 * sent once rather than repeated in every tuple because a batch is always one
 * viewer's own vote state.
 *
 * A malformed pair is skipped, not fatal — one bad permlink in a feed must not cost
 * the other 18 their answer. A pair whose chain read THROWS is likewise reported as
 * "no vote found" rather than failing the batch: that is what the caller already
 * shows when the single-item route 502s, so the batched path degrades identically.
 *
 * NOT CACHED and NOT `public`, exactly as the single-item route: per-viewer state.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const voter = (req.nextUrl.searchParams.get('voter') ?? '').trim().toLowerCase();
  if (!ACCOUNT_SHAPE.test(voter)) {
    return NextResponse.json({ error: 'voter_required' }, { status: 400 });
  }

  const raw = req.nextUrl.searchParams.get('targets');
  if (!raw) return NextResponse.json({ error: 'targets_required' }, { status: 400 });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'invalid_targets' }, { status: 400 });
  }
  if (!Array.isArray(parsed)) {
    return NextResponse.json({ error: 'invalid_targets' }, { status: 400 });
  }

  const now = Date.now();
  const targets: VoteTarget[] = [];
  for (const pair of parsed.slice(0, MAX_TARGETS)) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const author = String(pair[0] ?? '').trim().toLowerCase();
    const permlink = String(pair[1] ?? '').trim();
    if (!ACCOUNT_SHAPE.test(author) || !isPermlinkValid(permlink)) continue;
    targets.push({ author, permlink, created: createdFromSeconds(pair[2], now) });
  }

  // `key` is `author/permlink`, which is unique on Hive and is exactly what the
  // client already has in hand when it needs to look an answer up.
  const votes: Record<string, unknown> = {};
  let pending: VoteTarget[] = targets;
  if (targets.length > 0) {
    try {
      const history = await readMyVoteHistory(voter, targets);
      const { answers, unresolved } = answerFromVoteHistory(history, voter, targets);
      for (const [key, answer] of answers) votes[key] = answer;
      pending = unresolved;
    } catch (error) {
      // Deliberately not fatal: the per-target loop below is the old path in full.
      logger.warn(
        'vote history read failed for %s, asking per post for %d targets: %s',
        voter,
        targets.length,
        error instanceof Error ? error.message : String(error)
      );
      pending = targets;
    }
  }

  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor++;
      if (index >= pending.length) return;
      const { author, permlink } = pending[index];
      try {
        // ★ A6 retry rollout (2026-08-18): wired here, not inside
        // `getListVotesByCommentVoter` itself (see that function's own comment).
        // Tighter budget than the default: up to `MAX_TARGETS` (100) of these run
        // through `CONCURRENCY` (8) workers, so a full-default 2.5s retry budget on
        // every failing item could compound across ~13 sequential rounds per worker.
        const result = await withRetry(() => getListVotesByCommentVoter([author, permlink, voter], 1), {
          label: `list_votes(${author}/${permlink})`,
          attempts: 2,
          budgetMs: 800
        });
        votes[voteKey(author, permlink)] = result?.votes?.[0] ?? null;
      } catch (error) {
        // Deliberately not fatal — see the doc above.
        logger.error(error, 'bulk comment vote lookup failed for %s/%s (voter %s)', author, permlink, voter);
        votes[voteKey(author, permlink)] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));

  return NextResponse.json({ votes }, { headers: { 'cache-control': 'private, no-store' } });
}

/**
 * The reader's own vote operations, newest first, one page of 1000 at a time,
 * reading an older page only while it could still settle a dated target (at most
 * `VOTE_HISTORY_MAX_PAGES`). `withHiveRetry` is the same node failover every other
 * guarded read uses, so a `429` here moves to the next node like any other read.
 */
async function readMyVoteHistory(voter: string, targets: readonly VoteTarget[]): Promise<MyVoteHistory> {
  const chain = await getChain();
  const history = emptyVoteHistory();
  let start: number | null = null;
  for (;;) {
    const page = pageBoundsFromCursor(start, VOTE_HISTORY_PAGE_LIMIT);
    const response = await withHiveRetry(
      () =>
        chain.api.account_history_api.get_account_history({
          account: voter,
          start: page.start,
          limit: page.limit,
          include_reversible: true,
          operation_filter_low: VOTE_FILTER.low,
          operation_filter_high: VOTE_FILTER.high
        }),
      `vote history(${voter})`
    );
    const rows = response?.history;
    if (!Array.isArray(rows)) throw new Error('get_account_history answered without a history array');
    absorbVoteHistoryPage(history, voter, rows, page.limit);

    const { unresolved } = answerFromVoteHistory(history, voter, targets);
    if (!shouldReadOlderVoteHistory(history, unresolved)) return history;
    const { nextCursor } = nextCursorFrom(
      rows.map(([sequence]) => sequence),
      page.limit
    );
    if (nextCursor === null) return history;
    start = nextCursor;
  }
}
