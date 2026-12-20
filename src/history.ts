// What settled since a moment, in full or not at all. The daily loss stop adds this up, so a transaction that is missing here
// would let the bot lose more than its owner allowed. Every way to miss one that can be seen ends in a refusal.
import {
  PROGRAM_ID, connectionReader, decodeTraderAccount, heldPositions, memoReader, readTradeHistory, receiptOf, toHex, venueEventsNamed,
  type ClosedTrade, type ConfigView, type FrozenStore, type TransactionReader,
} from '@rekt-trading/1000x';
import { PublicKey, type Connection } from '@solana/web3.js';
import { Refusal } from './errors.ts';

type Tx = NonNullable<Awaited<ReturnType<TransactionReader['transaction']>>>;

/** The most signatures an endpoint lists in one answer, and how many answers one day may take. */
const PAGE = 1000;
const MAX_PAGES = 10;
/** The oldest block of a node that drops old ones is gone a moment later: ask about one this many slots newer. */
const EDGE_SLOTS = 5_000;
const BEHIND = -32016; // "minimum context slot has not been reached"

const VENUE = new PublicKey(PROGRAM_ID);
/** The signature checks run without a log line. Every other program logs at least its own start. */
const SILENT = new Set([
  'Ed25519SigVerify111111111111111111111111111', 'KeccakSecp256k11111111111111111111111111111', 'Secp256r1SigVerify1111111111111111111111111',
]);

export const incomplete = (why: string, waitMs?: number) =>
  new Refusal('rpc', 'HISTORY_INCOMPLETE', `today's result cannot be read in full (${why}), so the daily loss stop cannot be checked`, true, waitMs);
export const isIncomplete = (e: unknown): e is Refusal => e instanceof Refusal && e.code === 'HISTORY_INCOMPLETE';

const cut = (logs: readonly string[]) => logs.some((l) => l.startsWith('Log truncated'));
const silent = (programs: readonly (string | null | undefined)[]) =>
  programs.length > 0 && programs.every((p) => p != null && SILENT.has(p)); // with no instruction at all, the message was not readable

/** True when a settlement could be in this transaction and not in its logs: the endpoint kept none, or cut them. */
function hollow(tx: Tx): boolean {
  const logs = tx.meta?.logMessages;
  if (logs == null) return true;
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses ?? null });
  if (logs.length === 0) return !silent(tx.transaction.message.compiledInstructions.map((i) => keys.get(i.programIdIndex)?.toBase58()));
  if (!cut(logs)) return false;
  // A program runs only in a transaction that names it: cut logs of one that does not name the venue hide nothing of ours.
  if (keys.get(0) === undefined) return true;
  for (let i = 0; i < 256; i += 1) {
    const key = keys.get(i);
    if (key === undefined) return false;
    if (key.equals(VENUE)) return true;
  }
  return false;
}

/** The one reader of past transactions. A hollow one counts as not returned, and is never stored; one stored before is read again. */
export function historyReader(conn: Connection, store?: FrozenStore): TransactionReader {
  return wholeReader(connectionReader(conn), store);
}

export function wholeReader(inner: TransactionReader, store?: FrozenStore): TransactionReader {
  const reader: TransactionReader = {
    signatures: (address, o) => inner.signatures(address, o),
    transaction: async (signature) => {
      const tx = await inner.transaction(signature);
      return tx && !hollow(tx) ? tx : null;
    },
  };
  return memoReader(reader, store === undefined ? {} : {
    store: {
      get: (signature) => {
        const f = store.get(signature);
        if (f === undefined || cut(f.logs) || (f.logs.length === 0 && !silent(f.ixs.map((i) => f.keys[i.p])))) return undefined;
        return f;
      },
      set: (signature, tx) => store.set(signature, tx),
    },
  });
}

export type HistoryConnection = Pick<Connection, 'getSignaturesForAddress' | 'getAccountInfoAndContext' | 'getFirstAvailableBlock' | 'getBlocks' | 'getBlockTime'>;

/** The trades of `book` that settled at or after `since` (unix seconds), newest first. */
export async function settledSince(o: {
  conn: HistoryConnection; reader: TransactionReader; book: PublicKey; owner: PublicKey; config: ConfigView; since: number;
  /** The newest slot at which the caller saw the book. An older answer could still hold a position that the caller saw end. */
  seen: number;
}): Promise<ClosedTrade[]> {
  const { conn, since } = o;
  // The book first: the list that follows must be at least as new, and it must explain every position the book has numbered.
  const account = await current('did not return the account', () =>
    conn.getAccountInfoAndContext(o.book, { commitment: 'confirmed', ...(o.seen > 0 ? { minContextSlot: o.seen } : {}) }));
  const view = account.value === null ? null : decodeTraderAccount(new Uint8Array(account.value.data));
  const { rows, whole } = await listSince(conn, o.book, since, account.context.slot);

  let missing = 0;
  const opened: bigint[] = [];
  const ownerHex = toHex(o.owner);
  const h = rows.length === 0 ? { trades: [], voidedOpens: [] } : await readTradeHistory({
    signatures: async () => rows, // this list, not a second one that a new transaction has shifted
    transaction: async (signature) => {
      const tx = await o.reader.transaction(signature);
      if (!tx) {
        missing += 1; // the node is behind, has dropped it, or kept no logs of it
        return null;
      }
      const receipt = receiptOf({
        signature, slot: tx.slot, blockTime: null, err: null, logMessages: [...(tx.meta?.logMessages ?? [])],
        preTokenBalances: null, postTokenBalances: null, feePayer: null, computeUnits: null, returnData: null,
      });
      for (const e of venueEventsNamed(receipt, 'PositionOpened')) if (e.owner === ownerHex) opened.push(e.seq);
      return tx;
    },
  }, o.owner, o.config, { limit: rows.length });
  if (missing > 0) throw incomplete(`the endpoint did not return ${missing} of ${rows.length} transactions`);

  // The book numbers its positions from 1. Each one since the first open of today is held, settled or returned; if not, the
  // transaction that ended it is missing from the list, or could not be decoded.
  const ended = new Set([...h.trades, ...h.voidedOpens].map((t) => t.seq));
  if (view !== null) for (const p of heldPositions(o.owner.toBase58(), view)) ended.add(p.position.seq);
  const explained = (from: bigint): bigint | null => {
    for (let seq = from; view !== null && seq < view.nextSeq; seq += 1n) if (!ended.has(seq)) return seq;
    return null;
  };
  if (opened.length > 0) {
    const lost = explained(opened.reduce((a, b) => (a < b ? a : b)));
    if (lost !== null) throw incomplete(`position ${lost} ended and the endpoint does not show how`);
  }
  // Nothing older than today is listed: either there is nothing older, or the node has dropped it, and part of today with it.
  // A wallet with no book and no transactions never used this game, and needs no proof.
  const unused = view === null && rows.length === 0;
  if (!whole && !unused && (view === null || explained(1n) !== null)) await keepsSince(conn, since);
  return h.trades.filter((t) => t.settledAt === null || t.settledAt >= since);
}

/** One read that names the slot it must be as new as. A node that is behind is asked again: it, or the next one, catches up. */
async function current<T>(failed: string, read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (e) {
      if ((e as { code?: unknown }).code !== BEHIND) throw incomplete(`the endpoint ${failed}`);
      if (attempt === 3) throw incomplete('the endpoint is behind the chain', 5_000);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

/** The transactions since a moment, newest first (the scan skips those that failed). `whole` when the list also reaches one that is older. */
async function listSince(conn: HistoryConnection, book: PublicKey, since: number, minContextSlot: number) {
  const rows: Awaited<ReturnType<HistoryConnection['getSignaturesForAddress']>> = [];
  const list = (before: string | undefined) => current('did not list the transactions', () =>
    conn.getSignaturesForAddress(book, { limit: PAGE, minContextSlot, ...(before === undefined ? {} : { before }) }, 'confirmed'));
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const listed = await list(before);
    // One with no time is kept: it may be from today.
    const end = listed.findIndex((s) => s.blockTime != null && s.blockTime < since);
    rows.push(...(end === -1 ? listed : listed.slice(0, end)));
    if (end !== -1) return { rows, whole: true };
    if (listed.length < PAGE) return { rows, whole: false };
    before = listed.at(-1)!.signature;
  }
  throw incomplete(`more than ${PAGE * MAX_PAGES} transactions`);
}

/** Refuse unless the endpoint still has blocks from before `since`. */
async function keepsSince(conn: HistoryConnection, since: number): Promise<void> {
  const time = await (async () => {
    const first = await conn.getFirstAvailableBlock();
    if (first === 0) return 0;
    const [block] = await conn.getBlocks(first + EDGE_SLOTS, first + EDGE_SLOTS + 100, 'confirmed');
    return block === undefined ? null : conn.getBlockTime(block);
  })().catch(() => null);
  if (time === null || time >= since) throw incomplete('the endpoint does not show that it keeps a full day of transactions: use another RPC_URL');
}
