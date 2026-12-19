// One open at a time, and what became of it. An open is written down before it is sent; the note goes only when the chain has
// said how it ended AND the caller has that answer. Everything that decides "is it safe to open again" is in this file.
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PublicKey } from '@solana/web3.js';
import { Refusal } from './errors.ts';
import type { Rpc } from './rpc.ts';

/** An open that left, or is about to. */
export interface OpenNote {
  signature: string;
  lastValidBlockHeight: number;
  /** When it was written, in ms. */
  at: number;
}

export interface OpenNotes {
  get(): OpenNote | null;
  /** Write it down. False when another open is written down already: then nothing may be sent. */
  put(note: OpenNote): boolean;
  /** Remove the note of THIS open; another open's note stays. */
  clear(signature: string): void;
}

/** One file an owner: the owner's bot, its commands and an agent's server all see the same note. */
export function openNotes(dir: string, owner: PublicKey): OpenNotes {
  const file = join(dir, `open-${owner.toBase58()}.json`);
  const get = (): OpenNote | null => {
    try {
      const n = JSON.parse(readFileSync(file, 'utf8')) as OpenNote;
      if (typeof n.signature === 'string' && Number.isSafeInteger(n.lastValidBlockHeight) && Number.isSafeInteger(n.at)) return n;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // refused below: an open may be out there, and this file was the only note of it
    }
    throw new Refusal('send', 'PENDING_UNREADABLE', `${file} cannot be read: check your positions, then delete it`);
  };
  return {
    get,
    put(note) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const own = `${file}.${process.pid}.${note.signature.slice(0, 12)}`;
      writeFileSync(own, JSON.stringify(note), { mode: 0o600 });
      try {
        linkSync(own, file); // whole or not at all, and it fails when the file exists: two processes cannot both write
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      } finally {
        rmSync(own, { force: true });
      }
    },
    clear(signature) {
      if (get()?.signature === signature) rmSync(file, { force: true });
    },
  };
}

export type Fate = 'landed' | 'failed' | 'expired' | 'unknown';

/** A chain makes fewer blocks than this a second; a height above what time allows is another number, not a height. */
const MAX_BLOCKS_PER_S = 20;

/**
 * How an open ended, by the chain's word only. `landed` and `failed` need a confirmed status: a processed one can be dropped with
 * its fork. `expired` needs, in this order, a confirmed height past its last valid block, then no status from a node that had
 * already seen that height. Anything else, a failed read included, is `unknown`.
 */
export async function fateOf(rpc: Rpc, note: OpenNote, now = Date.now()): Promise<Fate> {
  try {
    const tip = await rpc.conn.getEpochInfo('confirmed');
    const got = await rpc.conn.getSignatureStatuses([note.signature], { searchTransactionHistory: true });
    const status = got.value[0] ?? null;
    if (status !== null) {
      if (status.confirmationStatus !== 'confirmed' && status.confirmationStatus !== 'finalized') return 'unknown';
      return status.err === null ? 'landed' : 'failed';
    }
    const height = tip.blockHeight;
    if (typeof height !== 'number' || !Number.isSafeInteger(height) || !Number.isSafeInteger(tip.absoluteSlot)) return 'unknown';
    if (height > note.lastValidBlockHeight + 1000 + (Math.max(0, now - note.at) / 1000) * MAX_BLOCKS_PER_S) return 'unknown';
    return height > note.lastValidBlockHeight && got.context.slot >= tip.absoluteSlot ? 'expired' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const unconfirmed = (signature: string, why = ''): Refusal =>
  new Refusal('send', 'UNCONFIRMED', `${signature} is not confirmed${why}: read your positions before you send again`, false, 60_000);

/** Before another open: settle the one written down. Landed: say so once and open nothing, the caller may be repeating it. */
export async function settleNote(rpc: Rpc, notes: OpenNotes, turn: Turn | null): Promise<void> {
  const note = notes.get();
  if (note === null) return;
  const fate = await fateOf(rpc, note);
  if (fate === 'unknown') throw unconfirmed(note.signature, ' (an earlier open)');
  if (fate === 'landed') {
    if (isRead(turn)) notes.clear(note.signature);
    throw new Refusal('send', 'EARLIER_OPEN_LANDED', `an earlier open, ${note.signature}, landed and its answer may not have reached you. Nothing was sent now. Read your positions; open again only if you want one more`, false, 5_000);
  }
  notes.clear(note.signature);
}

/** What a sender may do and for whom: every sender states all three. */
export interface SendFacts {
  /** False on paper, in a dry run and for a command that only reads: `transact` then sends nothing, whoever asks. */
  canSend: boolean;
  /** Where an open is written down. Null: this sender opens nothing. */
  notes: OpenNotes | null;
  /** The request behind this transaction, or null for a caller that waits as long as it takes. */
  turn: Turn | null;
}

/** The caller of one request: how long it waits, and whether it is still there. */
export interface Turn {
  /** When the caller stops waiting, in ms. */
  deadline: number;
  /** `left`: the client closed its end. `cancelled`: it took this one request back. */
  state: 'waiting' | 'left' | 'cancelled';
  /** The transaction that left for it, so that a late answer can say if there is one. */
  sent: string | null;
}
export const maySend = (t: Turn | null, now = Date.now()): boolean => t === null || (t.state === 'waiting' && now < t.deadline);
/** Is the caller still there to read the answer? The same question, asked after the send. */
export const isRead = maySend;
export const tooLate = (): Refusal => new Refusal('send', 'TOO_LATE', 'the caller stopped waiting, so this was not sent', true, 0);
