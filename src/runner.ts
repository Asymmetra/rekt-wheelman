// The bot: prices in, one strategy call a second, the risk guard, then a broker (live or paper).
// `wheelman run` drives it; the one-shot commands call the same broker methods.
import { usd as money, guard, type Book, type Limits } from './risk.ts';
import { balances, collect } from './account.ts';
import { Refusal } from './errors.ts';
import { incomplete, isIncomplete } from './history.ts';
import { log } from './journal.ts';
import { History, type PriceSource, type Tick } from './prices.ts';
import type { Handles } from './commands.ts';
import type { Context, Game, Intent, Params, Position, Strategy } from './strategies/index.ts';
import type { Order, Settlement } from './client.ts';

/** What the loop trades through: the venue (live) or a paper account. */
export interface Broker {
  /** Called on every tick. */
  onTick(tick: Tick): Promise<void>;
  /** This wallet's positions on the bot's market. */
  positions(): Position[];
  book(todayPnl: bigint): Book;
  /** The realized result since 00:00 UTC of the day of `now` (ms). `HISTORY_INCOMPLETE` when it cannot be read in full. */
  today(now: number): Promise<bigint>;
  /** Called right before money moves: a live broker reads the chain again. */
  beforeAct(): Promise<void>;
  /** Carry out the allowed intents. Returns until when each kind waits. */
  execute(intents: Intent[], now: number): Promise<Hold>;
}

/**
 * Until when (in ms) nothing is sent again: opens together, closes by position id. A refused open never holds a close, and a
 * close refused for one position never holds another's.
 */
export interface Hold {
  open: number;
  closes: Map<string, number>;
}
/** Reads before the log says that an ended position has no result. After that it is looked for once a minute. */
const MAX_TRIES = 10;
const SLOW_TRY_MS = 60_000;
/** A close is tried again at least this often: holding one back can only cost its owner. */
const CLOSE_HOLD_MS = 30_000;
/** After the loss stop refused every open of a tick, opens wait this long. */
const OPEN_HOLD_MS = 30_000;
/**
 * The loop waits this long for today's result: longer, and the price that asked for the open is old and a close would wait.
 * The read goes on after that, and what it fetched is kept for the next one.
 */
const TODAY_MS = 3_000;
/** After a late answer the next read gets this long: on a slow endpoint every read takes more than 3 s, and no open would ever pass. */
const SLOW_TODAY_MS = 10_000;

/** The slow read that backs up the stream: the bot reads its accounts at least this often. */
const POLL_MS = 30_000;
const utcDay = (ms: number) => Math.floor(ms / 86_400_000);
export const dayStart = (ms = Date.now()) => utcDay(ms) * 86_400;

export async function trade(o: {
  market: string; strategy: Strategy; params: Params; limits: Limits; source: PriceSource; broker: Broker; signal: AbortSignal;
}): Promise<void> {
  const history = new History(2 * 3600 * 1000);
  const memory: Record<string, unknown> = {};
  const lastRefusal = new Map<string, number>();
  let lastEval = 0;
  const hold: Hold = { open: 0, closes: new Map() };
  for await (const tick of o.source.ticks([o.market], o.signal)) {
    if (tick.market !== o.market) continue;
    history.add(tick);
    await o.broker.onTick(tick);
    if (tick.time - lastEval < 1000) continue;
    lastEval = tick.time;

    const ctx: Context = {
      now: tick.time, market: o.market, price: tick.price,
      priceAgo: (s) => history.priceAgo(tick.time, s), range: (s) => history.range(tick.time, s),
      positions: o.broker.positions(), params: o.params, memory,
    };
    const before = copy(memory);
    const askAgain = () => {
      for (const k of Object.keys(memory)) delete memory[k];
      Object.assign(memory, before);
    };
    const asked = o.strategy.onTick(ctx);
    const intents = asked.filter((i) => tick.time >= (i.kind === 'close' ? (hold.closes.get(i.id) ?? 0) : hold.open));
    if (tick.time < hold.open && asked.some((i) => i.kind !== 'close')) askAgain();
    if (intents.length === 0) continue;

    const execute = async (allowed: Intent[]) => {
      const h = await o.broker.execute(allowed, tick.time);
      hold.open = Math.max(hold.open, h.open);
      for (const [id, until] of h.closes) hold.closes.set(id, until);
    };
    const say = (kind: string, why: string) => {
      if (tick.time - (lastRefusal.get(why) ?? -Infinity) < 60_000) return;
      lastRefusal.set(why, tick.time);
      log('risk-refused', { intent: kind, why });
    };
    const check = (opens: Intent[], todayPnl: bigint): Intent[] => {
      const verdict = guard(opens, o.broker.book(todayPnl), o.limits);
      for (const r of verdict.refused) say(r.intent.kind, r.why);
      return verdict.allowed;
    };

    // Closes go first: no limit and no read that only an open needs can hold one back.
    await o.broker.beforeAct();
    const closes = intents.filter((i) => i.kind === 'close');
    if (closes.length > 0) {
      await execute(closes);
      await o.broker.beforeAct();
    }
    // Then the opens: first against the limits that need no history, then against today's result, read now.
    const opens = check(intents.filter((i) => i.kind !== 'close'), 0n);
    if (opens.length === 0) continue;
    let todayPnl: bigint;
    try {
      todayPnl = await o.broker.today(tick.time);
    } catch (e) {
      if (!isIncomplete(e)) throw e;
      say('open', e.message);
      askAgain();
      hold.open = Math.max(hold.open, tick.time + e.waitMs);
      continue;
    }
    if (o.signal.aborted) return; // stopped during the read
    const allowed = check(opens, todayPnl);
    if (allowed.length > 0) await execute(allowed);
    else hold.open = Math.max(hold.open, tick.time + OPEN_HOLD_MS);
  }
}

const copy = (memory: Record<string, unknown>): Record<string, unknown> => {
  try {
    return structuredClone(memory);
  } catch {
    return { ...memory }; // it holds something that cannot be cloned, such as a function
  }
};

/** A position that was held and is not any more. `result` is what the chain says it paid, or null until that is found. */
interface Ended {
  stake: bigint;
  day: number;
  tries: number;
  nextTry: number;
  result: Settlement | null;
}

/** Positions as a strategy sees them, with their market. */
type Held = Position & { market: string };

/** The live broker: the chain is the state, read on a stream hint, before each send, and every 30 s. */
export class Live implements Broker {
  private h: Handles;
  private market: string;
  private dirty = true;
  private lastRead = 0;
  private lastCollect = 0;
  private reading: Promise<unknown> | null = null;
  private held: Held[] = [];
  private otherGame: Held[] = []; // it counts in the limits; the strategy does not see it
  private resolving = false;
  private patience = TODAY_MS;
  private known = new Map<string, bigint>(); // open id -> stake, to see a position end
  private ended = new Map<string, Ended>(); // kept until the history has it, or its day is over
  private wallet = { usdc: 0n, owed: 0n, custody: 0n, payerSol: 0 };

  constructor(h: Handles, market: string) {
    this.h = h;
    this.market = market;
  }

  wake(): void {
    this.dirty = true;
  }

  async onTick(): Promise<void> {
    if (this.dirty || Date.now() - this.lastRead > POLL_MS) await this.refresh();
  }

  /**
   * From the chain. A position that this bot saw end today and that the history does not have yet counts too: with its result,
   * or as a full loss until that is found.
   */
  async today(): Promise<bigint> {
    const late = incomplete('it is still being read', 5_000);
    if (this.reading !== null) throw late; // it started before now, so its answer may be too old to use
    const read = settledToday(this.h);
    this.reading = read;
    const done = () => { this.reading = null; };
    read.then(done, done);
    let timer: NodeJS.Timeout | undefined;
    const began = Date.now();
    const settled = await Promise.race([read, new Promise<never>((_, no) => {
      timer = setTimeout(() => { this.patience = SLOW_TODAY_MS; no(late); }, this.patience);
    })]).finally(() => clearTimeout(timer));
    if (Date.now() - began < TODAY_MS) this.patience = TODAY_MS;
    for (const s of settled[this.h.game]) {
      const id = s.seq.toString();
      const e = this.ended.get(id);
      if (e !== undefined && e.result === null) closed(id, s);
      this.ended.delete(id);
    }
    const day = utcDay(Date.now());
    let total = sum(settled);
    for (const e of this.ended.values()) {
      if (e.day !== day) continue;
      if (e.result === null) total -= e.stake;
      else if (e.result.settledAt === null || utcDay(e.result.settledAt * 1000) === day) total += e.result.pnl; // else it was yesterday's
    }
    return total;
  }

  positions(): Position[] {
    return this.held.filter((p) => p.market === this.market);
  }

  book(todayPnl: bigint): Book {
    return {
      open: this.held.length + this.otherGame.length, atStake: [...this.held, ...this.otherGame].reduce((s, p) => s + p.stake, 0n),
      free: this.wallet.usdc, held: this.wallet.owed + this.wallet.custody, todayPnl, sol: this.wallet.payerSol,
    };
  }

  async beforeAct(): Promise<void> {
    await this.refresh();
  }

  async execute(intents: Intent[], now: number): Promise<Hold> {
    const hold: Hold = { open: 0, closes: new Map() };
    for (const batch of batches(intents)) {
      try {
        log('sent', { ...(await sendBatch(this.h, this.market, batch)) });
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        log('refused', { category: e.category, code: e.code, message: e.message, retryable: e.retryable });
        const first = batch[0]!;
        if (first.kind === 'close') hold.closes.set(first.id, now + Math.min(e.waitMs, CLOSE_HOLD_MS));
        else hold.open = Math.max(hold.open, now + e.waitMs);
      }
    }
    this.dirty = true;
    return hold;
  }

  /** Read the chain, and account for every position that ended since the last read. */
  async refresh(): Promise<void> {
    const [held, otherGame, b] = await Promise.all([
      heldBy(this.h), heldBy({ ...this.h, game: this.h.game === 'minute' ? 'knockout' : 'minute' }), balances(this.h.rpc, this.h.owner, this.h.sender.payer),
    ]);
    this.held = held;
    this.otherGame = otherGame;
    this.wallet = b;
    this.lastRead = Date.now();
    this.dirty = false;
    const now = new Set(held.map((p) => p.id));
    for (const [id, stake] of this.known) if (!now.has(id)) this.ended.set(id, { stake, day: utcDay(Date.now()), tries: 0, nextTry: 0, result: null });
    for (const id of now) this.ended.delete(id); // held after all: an older node had left it out
    this.known = new Map(held.map((p) => [p.id, p.stake]));
    void this.resolve(); // beside the loop: a close never waits for the result of another position
    if (this.h.sender.canSend && b.owed + b.custody > 0n && Date.now() - this.lastCollect > 300_000) {
      this.lastCollect = Date.now();
      try {
        // Its own turn: the request behind this read must not take the collecting for its own transaction.
        const turn = this.h.sender.turn && { ...this.h.sender.turn, sent: null };
        const c = await collect({ ...this.h.sender, turn }, this.h.owner, true);
        if (c !== null) log('collected', { signature: c.signature });
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        log('refused', { category: e.category, code: e.code, message: e.message });
      }
    }
  }

  /** Look for the result of each position that ended. One read at a time; one that fails is made again after the next refresh. */
  private async resolve(): Promise<void> {
    if (this.resolving) return;
    this.resolving = true;
    try {
      for (const [id, e] of this.ended) {
        if (e.day !== utcDay(Date.now()) && (e.result !== null || e.tries >= MAX_TRIES)) this.ended.delete(id);
        else if (e.result === null && Date.now() >= e.nextTry) {
          const s = this.h.game === 'minute' ? await this.h.minute.settlement(BigInt(id), e.stake) : await this.h.knockout.settlement(BigInt(id));
          if (this.ended.get(id) !== e) continue; // the history had it first, or it is held after all
          if (s !== null) {
            e.result = s;
            closed(id, s);
          } else if (++e.tries >= MAX_TRIES) {
            e.nextTry = Date.now() + SLOW_TRY_MS;
            if (e.tries === MAX_TRIES) log('closed', { id, reason: 'not found on chain; counted as a loss until it is', pnl: money(-e.stake) });
          }
        }
      }
    } catch {
      // still in `ended`, so it counts as a loss until it is found
    } finally {
      this.resolving = false;
    }
  }
}

/** Every position and live round of the wallet, on every market. */
export async function heldBy(h: Handles): Promise<Held[]> {
  if (h.game === 'minute') {
    return (await h.minute.rounds()).map((r) => ({
      id: r.seq.toString(), game: 'minute', market: r.market, side: r.side, stake: r.total, entry: r.entryPrice, openedMs: r.openedAt * 1000, closing: false,
    }));
  }
  return (await h.knockout.positions()).map((p) => ({
    id: p.seq.toString(), game: 'knockout', market: p.market, side: p.side, stake: p.stake, entry: p.entryPrice,
    openedMs: p.openedAt * 1000, closing: p.state.startsWith('Exit') || p.state.startsWith('Stamped'),
  }));
}

const closed = (id: string, s: Settlement) => log('closed', { id, reason: s.reason, payout: money(s.payout), pnl: money(s.pnl) });

type SettledToday = Record<Game, Settlement[]>;
const sum = (t: SettledToday) => [...t.knockout, ...t.minute].reduce((s, x) => s + x.pnl, 0n);

/** What settled today (UTC) in both games, from the chain, in full or `HISTORY_INCOMPLETE`: any other failure means the same. */
export async function settledToday(h: Pick<Handles, 'knockout' | 'minute'>, clock = () => dayStart()): Promise<SettledToday> {
  try {
    for (;;) {
      const since = clock();
      const [knockout, minute] = await Promise.all([h.knockout.history({ since }), h.minute.history({ since })]);
      if (clock() === since) return { knockout, minute }; // else midnight passed, and this is yesterday's result
    }
  } catch (e) {
    if (isIncomplete(e)) throw e;
    log('today-unread', { why: e instanceof Error ? e.message : String(e) });
    throw incomplete('a read failed; the log says why');
  }
}
/** The wallet's realized result today. */
export const todayResult = async (h: Pick<Handles, 'knockout' | 'minute'>) => sum(await settledToday(h));

/** Intents that share a group (the two sides of a straddle) go in one transaction. */
function batches(intents: Intent[]): Intent[][] {
  const out = new Map<string, Intent[]>();
  intents.forEach((i, n) => {
    const key = i.kind === 'open' && i.group !== undefined ? `group ${i.group}` : `intent ${n}`;
    out.set(key, [...(out.get(key) ?? []), i]);
  });
  return [...out.values()];
}

const orderOf = (market: string, i: Extract<Intent, { kind: 'open' }>): Order => ({ market, side: i.side, usd: i.stake, target: i.takeProfitX, timer: i.timerS });

const NO_ID = { note: 'it landed, but its receipt could not be read: read your positions for its id' };

/** Send one batch of intents: one transaction. */
export async function sendBatch(h: Handles, market: string, batch: Intent[]) {
  const first = batch[0]!;
  if (first.kind === 'close') return { what: 'close', id: first.id, ...(await h.knockout.close(BigInt(first.id))) };
  if (first.kind === 'round') {
    const r = await h.minute.round({ market, side: first.side, usd: first.stake });
    return { what: 'round', seq: r.seq === null ? null : r.seq.toString(), signature: r.signature, ...(r.seq === null ? NO_ID : {}) };
  }
  const orders = batch.filter((i) => i.kind === 'open').map((i) => orderOf(market, i));
  const opened = await h.knockout.open(orders);
  return { what: 'open', signature: opened.signature, seqs: opened.seqs.map(String), ...(opened.seqs.length === 0 ? NO_ID : {}) };
}
