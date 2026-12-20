// What settled since a moment, in full or not at all. The daily loss stop adds this up, so a transaction that is missing here
// would let the bot lose more than its owner allowed. Every way to miss one ends in a refusal.
import { readTradeHistory, type ClosedTrade, type ConfigView, type TransactionReader } from '@rekt-trading/1000x';
import type { Connection, PublicKey } from '@solana/web3.js';
import { Refusal } from './errors.ts';

/** The most signatures an endpoint lists in one answer. */
const PAGE = 1000;

const incomplete = (why: string) =>
  new Refusal('rpc', 'HISTORY_INCOMPLETE', `today's result cannot be read in full (${why}), so the daily loss stop cannot be checked`, true, 5_000);

/** The trades of `book` that settled at or after `since` (unix seconds), newest first. */
export async function settledSince(
  conn: Pick<Connection, 'getSignaturesForAddress'>, reader: TransactionReader, book: PublicKey, owner: PublicKey, config: ConfigView, since: number,
): Promise<ClosedTrade[]> {
  const listed = await conn.getSignaturesForAddress(book, { limit: PAGE }, 'confirmed');
  // Newest first, up to the first one known to be older. One with no time is kept: it may be from today.
  const end = listed.findIndex((s) => s.blockTime != null && s.blockTime < since);
  if (end === -1 && listed.length >= PAGE) throw incomplete(`more than ${PAGE} transactions`);
  const recent = end === -1 ? listed : listed.slice(0, end);
  if (recent.length === 0) return [];
  let missing = 0;
  const h = await readTradeHistory({
    signatures: async () => recent, // this list, not a second one that a new transaction has shifted
    transaction: async (signature) => {
      const tx = await reader.transaction(signature);
      if (!tx) missing += 1; // a node that is behind, or has dropped it
      return tx;
    },
  }, owner, config, { limit: recent.length });
  if (missing > 0) throw incomplete(`the endpoint did not return ${missing} of ${recent.length} transactions`);
  return h.trades.filter((t) => t.settledAt === null || t.settledAt >= since);
}
