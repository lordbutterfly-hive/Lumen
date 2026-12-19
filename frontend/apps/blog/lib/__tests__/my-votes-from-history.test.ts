/**
 * `lib/votes/my-votes-from-history.ts`: answering a page of "did I vote" from the
 * reader's own vote history, and knowing exactly when that history cannot answer.
 * Plain assertions, no test runner (same style as the other lib/__tests__ files).
 * Exits 0 when every check passes.
 *
 * RUN IT:
 *   pnpm --filter @hive/blog exec ts-node -r tsconfig-paths/register \
 *     --compilerOptions '{"module":"commonjs","moduleResolution":"node"}' \
 *     lib/__tests__/my-votes-from-history.test.ts
 */
import {
  VOTE_HISTORY_MAX_PAGES,
  absorbVoteHistoryPage,
  answerFromVoteHistory,
  createdFromSeconds,
  createdToSeconds,
  emptyVoteHistory,
  parseChainTime,
  shouldReadOlderVoteHistory,
  type VoteTarget
} from '../votes/my-votes-from-history';

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  checks++;
  if (!ok) failures++;
  // eslint-disable-next-line no-console
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n        ${detail}`}`);
}

const ME = 'lordbutterfly';

/** A row exactly as api.hive.blog / deathwing / openhive / mahdiyari return it (2026-10-09). */
function row(sequence: number, voter: string, author: string, permlink: string, weight: number, timestamp: string) {
  return [
    sequence,
    {
      block: 110000000 + sequence,
      op: { type: 'vote_operation', value: { author, permlink, voter, weight } },
      op_in_trx: 0,
      operation_id: 0,
      timestamp,
      trx_id: 'x',
      trx_in_block: 0,
      virtual_op: false
    }
  ] as const;
}

const t = (iso: string): number => Date.parse(`${iso}Z`);
const target = (author: string, permlink: string, created: string | null): VoteTarget => ({
  author,
  permlink,
  created: created === null ? null : t(created)
});

// --- parseChainTime ---------------------------------------------------------
check('zoneless chain time is read as UTC', parseChainTime('2026-10-09T12:43:36') === Date.UTC(2026, 9, 9, 12, 43, 36));
check('explicit Z is kept', parseChainTime('2026-10-09T12:43:36Z') === Date.UTC(2026, 9, 9, 12, 43, 36));
check('explicit offset is kept', parseChainTime('2026-10-09T14:43:36+02:00') === Date.UTC(2026, 9, 9, 12, 43, 36));
check('Date passes through', parseChainTime(new Date(Date.UTC(2026, 0, 1))) === Date.UTC(2026, 0, 1));
check('garbage is null', parseChainTime('not a date') === null && parseChainTime(42) === null && parseChainTime('') === null);

// --- created on the wire ----------------------------------------------------
const now = Date.UTC(2026, 9, 9, 13, 0, 0);
check('created round-trips through seconds', createdFromSeconds(createdToSeconds('2026-10-09T00:30:15'), now) === t('2026-10-09T00:30:15'));
check('created as a numeric string is accepted', createdFromSeconds('1791498169', now) === 1791498169 * 1000);
check('created before the chain existed is ignored', createdFromSeconds(1000, now) === null);
check('created far in the future is ignored', createdFromSeconds(Math.floor(now / 1000) + 3 * 86400, now) === null);
check('created that is not an integer is ignored', createdFromSeconds('12.5', now) === null && createdFromSeconds('abc', now) === null && createdFromSeconds(undefined, now) === null);

// --- one full page (not the start of the account) ---------------------------
// 1000 rows; the oldest scanned is 2026-09-20. Received votes are mixed in.
{
  const rows = [];
  for (let i = 0; i < 1000; i++) rows.push(row(5000 + i, 'someone', ME, `mine-${i}`, 100, '2026-09-25T00:00:00'));
  rows[0] = row(5000, 'someone', ME, 'mine-0', 100, '2026-09-20T00:00:00');
  rows.push(row(6001, ME, 'alice', 'voted-up', 10000, '2026-10-08T10:00:00'));
  rows.push(row(6002, ME, 'bob', 'voted-down', -5000, '2026-10-08T11:00:00'));
  rows.push(row(6003, ME, 'carol', 'voted-then-removed', 10000, '2026-10-08T12:00:00'));
  rows.push(row(6004, ME, 'carol', 'voted-then-removed', 0, '2026-10-08T12:05:00'));
  rows.push(row(6005, ME, 'dave', 'changed', 2500, '2026-10-08T13:00:00'));
  rows.push(row(6006, ME, 'dave', 'changed', 7500, '2026-10-08T13:10:00'));
  rows.push(row(6007, ME, 'erin', 'reposted', 10000, '2026-09-21T00:00:00'));
  rows.push(row(6008, 'mallory', 'frank', 'not-mine', 10000, '2026-10-08T14:00:00'));
  // The test page holds 1008 rows against a limit of 1008, i.e. a FULL page.
  const h = absorbVoteHistoryPage(emptyVoteHistory(), ME, rows, rows.length);
  check('a full page is not the start of the account', !h.complete);
  check('oldest scanned time is the oldest row', h.oldestAt === t('2026-09-20T00:00:00'));
  check('oldest sequence is tracked', h.oldestSequence === 5000);

  const { answers, unresolved } = answerFromVoteHistory(h, ME, [
    target('alice', 'voted-up', '2026-10-07T00:00:00'),
    target('bob', 'voted-down', '2026-10-07T00:00:00'),
    target('carol', 'voted-then-removed', '2026-10-07T00:00:00'),
    target('dave', 'changed', '2026-10-07T00:00:00'),
    target('erin', 'reposted', '2026-10-01T00:00:00'),
    target('frank', 'not-mine', '2026-10-07T00:00:00'),
    target('gina', 'new-and-unvoted', '2026-10-08T00:00:00'),
    target('hank', 'older-than-window', '2026-09-01T00:00:00'),
    target('ivan', 'same-second-as-oldest', '2026-09-20T00:00:00'),
    target('judy', 'no-created', null)
  ]);
  check('upvote answered with its percent', answers.get('alice/voted-up')?.vote_percent === 10000);
  check('answer row names the reader', answers.get('alice/voted-up')?.voter === ME);
  check('downvote answered with its negative percent', answers.get('bob/voted-down')?.vote_percent === -5000);
  check(
    'an unvote is a ROW with vote_percent 0, never null (null would let stale active_votes resurrect it)',
    answers.get('carol/voted-then-removed') !== null && answers.get('carol/voted-then-removed')?.vote_percent === 0
  );
  check('the newest of several votes wins', answers.get('dave/changed')?.vote_percent === 7500);
  check(
    'a vote older than the post belongs to an earlier post at that permlink: no vote',
    answers.has('erin/reposted') && answers.get('erin/reposted') === null
  );
  check("someone else's vote is not mine", answers.has('frank/not-mine') && answers.get('frank/not-mine') === null);
  check('a post newer than the window with no vote of mine: no vote', answers.get('gina/new-and-unvoted') === null && answers.has('gina/new-and-unvoted'));
  const unresolvedKeys = unresolved.map((u) => `${u.author}/${u.permlink}`).sort();
  check(
    'unresolved = older than the window, same-second-as-oldest, and no-created',
    JSON.stringify(unresolvedKeys) === JSON.stringify(['hank/older-than-window', 'ivan/same-second-as-oldest', 'judy/no-created']),
    JSON.stringify(unresolvedKeys)
  );
  // The page ran 2026-09-20T00:00 .. 2026-10-08T14:00, so the next one is expected
  // to reach back about as far again: to roughly 2026-09-01T10:00.
  check('the last page span is recorded', h.lastPageSpanMs === t('2026-10-08T14:00:00') - t('2026-09-20T00:00:00'));
  check(
    'one unresolved post inside the next page is not worth a page (a page costs what one lookup costs)',
    !shouldReadOlderVoteHistory(h, unresolved)
  );
  check(
    'two unresolved posts inside the next page are worth a page',
    shouldReadOlderVoteHistory(h, [target('a', 'x', '2026-09-10T00:00:00'), target('b', 'y', '2026-09-15T00:00:00')])
  );
  check(
    'posts far older than the next page could reach are not worth a page',
    !shouldReadOlderVoteHistory(h, [target('a', 'x', '2026-06-01T00:00:00'), target('b', 'y', '2026-05-01T00:00:00'), target('c', 'z', '2025-01-01T00:00:00')])
  );
  check(
    'older page is NOT worth reading when only undated targets are left',
    !shouldReadOlderVoteHistory(h, [target('judy', 'no-created', null), target('judy', 'no-created-2', null)])
  );
}

// --- the found-vote-needs-no-created case, keyed exactly ---------------------
{
  const h = absorbVoteHistoryPage(emptyVoteHistory(), ME, [row(10, ME, 'alice', 'p', 3000, '2026-10-08T10:00:00')], 1000);
  const { answers } = answerFromVoteHistory(h, ME, [target('alice', 'p', null)]);
  check('a vote found in history answers even without a creation time', answers.get('alice/p')?.vote_percent === 3000);
}

// --- a short page is the whole history -----------------------------------------
{
  const h = absorbVoteHistoryPage(
    emptyVoteHistory(),
    ME,
    [row(3, ME, 'alice', 'p', 10000, '2026-10-08T10:00:00'), row(4, 'x', ME, 'q', 1, '2026-10-08T11:00:00')],
    1000
  );
  check('a short page means the scan reached the start of the account', h.complete);
  const { answers, unresolved } = answerFromVoteHistory(h, ME, [
    target('zed', 'ancient', '2017-01-01T00:00:00'),
    target('zed', 'undated', null)
  ]);
  check('complete history answers "no vote" for any age', answers.get('zed/ancient') === null && answers.has('zed/ancient'));
  check('complete history answers "no vote" without a creation time', answers.get('zed/undated') === null && answers.has('zed/undated'));
  check('nothing unresolved once complete', unresolved.length === 0);
  check('no older page after the start of the account', !shouldReadOlderVoteHistory(h, [target('a', 'b', '2017-01-01T00:00:00')]));
}

// --- an empty history ------------------------------------------------------------
{
  const h = absorbVoteHistoryPage(emptyVoteHistory(), ME, [], 1000);
  check('an account with no vote operations at all is complete', h.complete);
  const { answers } = answerFromVoteHistory(h, ME, [target('a', 'b', '2026-10-01T00:00:00')]);
  check('...and has voted on nothing', answers.get('a/b') === null && answers.has('a/b'));
}

// --- sequence 0 is the first operation the account ever had ------------------
{
  const h = absorbVoteHistoryPage(emptyVoteHistory(), ME, [row(0, ME, 'a', 'b', 1, '2016-06-01T00:00:00'), row(1, ME, 'a', 'c', 1, '2016-06-02T00:00:00')], 2);
  check('reaching sequence 0 is complete even on a full page', h.complete);
}

// --- pages arrive newest first; an older page never overrides a newer vote --------
{
  let h = absorbVoteHistoryPage(
    emptyVoteHistory(),
    ME,
    [row(2000, ME, 'alice', 'p', 0, '2026-10-08T10:00:00'), row(1999, 'x', ME, 'q', 1, '2026-10-05T00:00:00')],
    2
  );
  check('page 1 alone is not complete', !h.complete);
  h = absorbVoteHistoryPage(h, ME, [row(1500, ME, 'alice', 'p', 10000, '2026-10-01T00:00:00'), row(1499, ME, 'bob', 'p', 4000, '2026-09-30T00:00:00')], 2);
  check('the newer unvote survives the older page', h.votes.get('alice/p')?.weight === 0);
  check('the older page adds what the newer one lacked', h.votes.get('bob/p')?.weight === 4000);
  check('the window extends with the older page', h.oldestAt === t('2026-09-30T00:00:00') && h.oldestSequence === 1499);
  check('pages are counted', h.pages === 2);
}

// --- page cap ----------------------------------------------------------------------
{
  const h = emptyVoteHistory();
  h.pages = VOTE_HISTORY_MAX_PAGES;
  h.oldestSequence = 50;
  h.oldestAt = t('2026-10-01T00:00:00');
  h.lastPageSpanMs = 30 * 86400000;
  const two = [target('a', 'b', '2026-09-20T00:00:00'), target('a', 'c', '2026-09-21T00:00:00')];
  check('no page past the cap', !shouldReadOlderVoteHistory(h, two));
  h.pages = VOTE_HISTORY_MAX_PAGES - 1;
  check('...but one page below the cap the same targets are worth a page', shouldReadOlderVoteHistory(h, two));
  h.lastPageSpanMs = 0;
  check('a page with no time span gives no estimate, so no older page', !shouldReadOlderVoteHistory(h, two));
}

// --- the legacy op shape, and junk rows --------------------------------------------
{
  const legacy = [7, { op: ['vote', { voter: ME, author: 'alice', permlink: 'p', weight: 5000 }], timestamp: '2026-10-08T10:00:00' }] as const;
  const junk = [8, { op: { type: 'comment_operation', value: { author: ME } }, timestamp: '2026-10-08T09:00:00' }] as const;
  const h = absorbVoteHistoryPage(emptyVoteHistory(), ME, [legacy, junk, [9, null] as const], 1000);
  check('legacy ["vote", {...}] rows are read', h.votes.get('alice/p')?.weight === 5000);
  check('non-vote and null rows are skipped', h.votes.size === 1);
}

// --- case: chain names are lowercase, the reader may not be ------------------------
{
  const h = absorbVoteHistoryPage(emptyVoteHistory(), 'LordButterfly', [row(1, ME, 'alice', 'p', 100, '2026-10-08T10:00:00')], 1000);
  check('the reader name is compared case-insensitively', h.votes.get('alice/p')?.weight === 100);
}

// eslint-disable-next-line no-console
console.log(`\n${checks - failures}/${checks} passed`);
if (failures > 0) process.exit(1);
