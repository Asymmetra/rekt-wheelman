// Today's result is read in full or refused: a loss that is missing would weaken the daily loss stop.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, type AccountInfo } from '@solana/web3.js';
import { FRESH_TRADER_ACCOUNT_BYTES, IDL, MINUTE_IDL, PROGRAM_ID, encodeValue, toHex, type ConfigView, type FrozenTx, type TransactionReader } from '@rekt-trading/1000x';
import { USDC_MINT } from '../src/account.ts';
import { ata, createKnockoutClient } from '../src/client.ts';
import { close, handles, makeCtx, open, positions, run, type Ctx } from '../src/commands.ts';
import { Refusal } from '../src/errors.ts';
import { createMinuteClient } from '../src/minute.ts';
import { settledSince, wholeReader, type HistoryConnection } from '../src/history.ts';
import { Live, settledToday, trade } from '../src/runner.ts';
import { fakeHandles, fakeRpc, keypairFile, tempDir, tokenAccount } from './helpers.ts';

const key = Keypair.generate().publicKey;
const config = { params: { entryFeeBps: 0n } } as unknown as ConfigView;
const SINCE = 1_000_000;
const VENUE = new PublicKey(PROGRAM_ID);
const OTHER = Keypair.generate().publicKey;
const ED25519 = new PublicKey('Ed25519SigVerify111111111111111111111111111');

/** An event of the venue as its log line, with every field that the test does not name at zero. */
function event(name: string, fields: Record<string, unknown>): string {
  const idl = IDL as unknown as { events: { name: string; discriminator: number[] }[]; types: { name: string; type: { fields: { name: string; type: string }[] } }[] };
  const types = new Map(idl.types.map((t) => [t.name, t]));
  const out = [...idl.events.find((e) => e.name === name)!.discriminator];
  for (const f of types.get(name)!.type.fields) {
    const zero = f.type === 'pubkey' ? '00'.repeat(32) : f.type === 'bool' ? false : typeof f.type !== 'string' ? null : /64|128/.test(f.type) ? 0n : 0;
    encodeValue(f.type as never, (f.name in fields ? fields[f.name] : zero) as never, types as never, out, f.name);
  }
  return `Program data: ${Buffer.from(out).toString('base64')}`;
}
const ours = (...lines: string[]) => [`Program ${VENUE.toBase58()} invoke [1]`, ...lines, `Program ${VENUE.toBase58()} success`];
const opened = (seq: bigint) => event('PositionOpened', { owner: toHex(key), seq });
const returned = (seq: bigint) => event('OpenVoided', { owner: toHex(key), seq });
const tx = (logMessages: string[] | null, keys = [key, VENUE]) => ({
  slot: 1, blockTime: SINCE, meta: { logMessages, loadedAddresses: null },
  transaction: { message: { compiledInstructions: [{ programIdIndex: 1, data: new Uint8Array() }], getAccountKeys: () => ({ get: (i: number) => keys[i] }) } },
});
function book(nextSeq: bigint): Buffer {
  const b = Buffer.alloc(FRESH_TRADER_ACCOUNT_BYTES);
  b.set((IDL as unknown as { accounts: { name: string; discriminator: number[] }[] }).accounts.find((a) => a.name === 'TraderAccount')!.discriminator);
  b.writeBigUInt64LE(nextSeq, 72);
  return b;
}

interface World { times: (number | null)[]; txs?: Record<number, unknown>; failed?: number[]; nextSeq?: bigint; first?: number; firstTime?: number | null; behind?: number }
/** An endpoint with one transaction for each time, newest first. */
function world(w: World) {
  const asked: string[] = [];
  const slots: unknown[] = [];
  let behind = w.behind ?? 0;
  const all = w.times.map((blockTime, i) => ({ signature: `s${i}`, slot: 1, err: w.failed?.includes(i) ? { InstructionError: [0, 'x'] } : null, memo: null, blockTime }));
  const conn = {
    getAccountInfoAndContext: async () => ({ context: { slot: 77 }, value: w.nextSeq === undefined ? null : { data: book(w.nextSeq) } }),
    getSignaturesForAddress: async (_k: unknown, o: { before?: string; limit: number; minContextSlot: number }) => {
      slots.push(o.minContextSlot);
      if (behind-- > 0) throw Object.assign(new Error('behind'), { code: -32016 });
      const from = o.before === undefined ? 0 : all.findIndex((s) => s.signature === o.before) + 1;
      return all.slice(from, from + o.limit);
    },
    getFirstAvailableBlock: async () => w.first ?? 0,
    getBlocks: async (a: number) => (a >= (w.first ?? 0) + 5000 ? [a + 1] : []), // the oldest ones are gone by now
    getBlockTime: async () => w.firstTime ?? null,
  } as unknown as HistoryConnection;
  const inner = {
    signatures: async () => { throw new Error('a second list'); },
    transaction: async (s: string) => { asked.push(s); const i = Number(s.slice(1)); return w.txs && i in w.txs ? w.txs[i] : tx(ours()); },
  } as unknown as TransactionReader;
  return { read: () => settledSince({ conn, reader: wholeReader(inner), book: key, owner: key, config, since: SINCE, seen: 0 }), asked, slots };
}
const incomplete = (p: Promise<unknown>, why = /./) =>
  assert.rejects(p, (e: Refusal) => e.code === 'HISTORY_INCOMPLETE' && e.category === 'rpc' && e.retryable && why.test(e.message));

test('it reads every transaction since the moment, from one list that is as new as the book', async () => {
  const x = world({ times: [SINCE + 9, null, SINCE, SINCE - 1, SINCE - 2] });
  assert.deepEqual(await x.read(), []);
  assert.deepEqual([x.asked.sort(), x.slots], [['s0', 's1', 's2'], [77]], 'one with no time may be from today');
  assert.deepEqual(await world({ times: [SINCE - 1] }).read(), []);
  assert.deepEqual(await world({ times: [] }).read(), []);
});

test('one that the endpoint does not return is a refusal, never a smaller sum; an old or a failed one does not matter', async () => {
  await incomplete(world({ times: [SINCE + 2, SINCE + 1], txs: { 1: null } }).read(), /did not return 1 of 2/);
  await incomplete(world({ times: [null, SINCE - 1], txs: { 0: null } }).read());
  assert.deepEqual(await world({ times: [SINCE + 1, SINCE - 1], txs: { 1: null } }).read(), []);
  assert.deepEqual(await world({ times: [SINCE + 1, SINCE - 1], txs: { 0: null }, failed: [0] }).read(), []);
});

test('one without its logs counts as not returned, unless it cannot hide a settlement', async () => {
  const today = (t: unknown) => world({ times: [SINCE + 1, SINCE - 1], txs: { 0: t } }).read();
  const truncated = [`Program ${OTHER.toBase58()} invoke [1]`, 'Log truncated'];
  for (const t of [tx(null), tx([]), tx(truncated), tx(truncated, [])]) await incomplete(today(t), /did not return/);
  assert.deepEqual(await today(tx(truncated, [key, OTHER])), [], 'cut logs, and the venue is not in it');
  assert.deepEqual(await today(tx([], [key, ED25519])), [], 'a signature check logs nothing');
  const unmapped = tx([]);
  unmapped.transaction.message.compiledInstructions = [];
  await incomplete(today(unmapped), /did not return/);
});

test('one without its logs is never stored, and one that was stored before is read again', async () => {
  const kept = new Map<string, FrozenTx>();
  const store = { get: (s: string) => kept.get(s), set: (s: string, t: FrozenTx) => { kept.set(s, t); } };
  let logs: string[] | null = null;
  let asked = 0;
  const inner = { signatures: async () => [], transaction: async () => { asked += 1; return tx(logs); } } as unknown as TransactionReader;
  assert.equal(await wholeReader(inner, store).transaction('s'), null);
  assert.equal(kept.size, 0);
  logs = ours();
  for (const bad of [[], ['Log truncated']]) {
    kept.set('s', { slot: 1, blockTime: 1, logs: bad, keys: [key.toBase58(), VENUE.toBase58()], ixs: [{ p: 1, d: '' }] });
    assert.deepEqual((await wholeReader(inner, store).transaction('s'))!.meta!.logMessages, logs);
  }
  await wholeReader(inner, store).transaction('s');
  assert.equal(asked, 3, 'the whole one comes from the store');
});

test('a day longer than one list is read in pages, and a day that is too long is a refusal', async () => {
  const x = world({ times: [...(Array(2500).fill(SINCE + 1) as number[]), SINCE - 1], failed: Array.from({ length: 2400 }, (_, i) => i) });
  assert.deepEqual(await x.read(), []);
  assert.deepEqual([x.slots.length, x.asked.length], [3, 100], 'failed transactions are not read');
  await incomplete(world({ times: Array(10_000).fill(SINCE + 1) as number[], failed: Array.from({ length: 10_000 }, (_, i) => i) }).read(), /more than 10000/);
});

test('a node that is behind is asked again, then refused', async () => {
  assert.deepEqual(await world({ times: [SINCE - 1], behind: 1 }).read(), []);
  await incomplete(world({ times: [SINCE - 1], behind: 9 }).read(), /behind/);
});

test('a list that ends inside today is whole only when the node keeps the whole day, or the book explains itself', async () => {
  const day = { times: [SINCE + 9], first: 500 };
  await incomplete(world({ ...day, firstTime: SINCE }).read(), /full day/);
  await incomplete(world({ ...day, firstTime: null }).read(), /full day/);
  assert.deepEqual(await world({ ...day, firstTime: SINCE - 1 }).read(), []);
  assert.deepEqual(await world({ ...day, first: 0 }).read(), [], 'an archive');
  assert.deepEqual(await world({ ...day, firstTime: null, nextSeq: 1n }).read(), [], 'a book that never opened');
  assert.deepEqual(await world({ ...day, times: [], firstTime: null }).read(), [], 'a wallet that never used the game');
  await incomplete(world({ ...day, times: [], firstTime: null, nextSeq: 2n }).read(), /full day/);
  assert.deepEqual(await world({ ...day, firstTime: null, nextSeq: 2n, txs: { 0: tx(ours(opened(1n), returned(1n))) } }).read(), []);
  await incomplete(world({ ...day, firstTime: null, nextSeq: 3n, txs: { 0: tx(ours(opened(2n), returned(2n))) } }).read(), /full day/);
});

test('a position that the book numbered today and nothing explains is a refusal', async () => {
  const day = (nextSeq: bigint, ...lines: string[]) => world({ times: [SINCE + 1, SINCE - 1], nextSeq, txs: { 0: tx(ours(...lines)) } }).read();
  assert.deepEqual(await day(8n, opened(6n), returned(6n), opened(7n), returned(7n)), []);
  await incomplete(day(8n, opened(6n), opened(7n), returned(7n)), /position 6/); // its end is missing
  await incomplete(day(9n, opened(6n), returned(6n), opened(7n), returned(7n)), /position 8/); // it is missing altogether
  assert.deepEqual(await day(8n), [], 'none opened today');
});

// ---- the commands and the bot ----

const owner = keypairFile(tempDir('history-'), 'owner.json');
const accounts = new Map<string, AccountInfo<Buffer>>([
  [ata(owner.key.publicKey, USDC_MINT).toBase58(), tokenAccount(50_000_000n)],
  [owner.key.publicKey.toBase58(), { ...tokenAccount(0n), lamports: 100_000_000 }],
]);
const hole = new Refusal('rpc', 'HISTORY_INCOMPLETE', 'a hole', true);
const held = { seq: 1n, market: 'BTC', side: 'long', stake: 1_000_000n, entryPrice: 100, barrierPrice: 99, targetPrice: null, state: 'Open', openedAt: 1, timerEndsAt: null, closableFromSlot: 0n };
async function wallet(history: () => Promise<unknown[]>, game: 'knockout' | 'minute' = 'knockout') {
  const calls: string[] = [];
  const ctx: Ctx = await makeCtx({ RPC_URL: 'https://rpc.example.com', RPC_WS_URL: 'ws://localhost:9', STATE_DIR: tempDir('state-'), DAILY_LOSS_USDC: '5', MAX_OPEN: '5', STRATEGY: 'knockout-momentum', KEYPAIR_PATH: owner.path });
  ctx.connect = async (cfg, g, signer, _r, facts) => {
    const h = fakeHandles(cfg, g, signer, fakeRpc(accounts), calls, facts);
    h[game].history = history as never;
    return h;
  };
  return { ctx, calls, sent: () => calls.filter((c) => /^(open|close|round)/.test(c)).map((c) => c.split(' ')[0]) };
}

test('with a hole in either game, open refuses, a close goes out, and positions still answers', async () => {
  for (const game of ['knockout', 'minute'] as const) {
    let broken = true;
    const { ctx, sent } = await wallet(async () => { if (broken) throw hole; return []; }, game);
    const order = { market: 'BTC', side: 'long', usd: '1' };
    await assert.rejects(open(ctx, order), (e) => e === hole);
    assert.deepEqual(sent(), []);
    const p = (await positions(ctx, {})) as { today: string | null; balances: { usdc: string } };
    assert.deepEqual([p.today, p.balances.usdc], [null, '50.000000']);
    await close(ctx, { id: '1' });
    assert.deepEqual(sent(), ['close']);
    broken = false;
    await open(ctx, order);
    assert.deepEqual(sent(), ['close', 'open']);
  }
});

const turn = () => new Promise((r) => setImmediate(r));
const ticks = (n: number, start = Date.now()) => ({ markets: ['BTC'], latest: async () => ({}), ticks: async function* () { for (let i = 0; i < n; i++) yield { market: 'BTC', price: 100, time: start + i * 1000 }; } }) as never;
const wanted = { kind: 'open', side: 'long', stake: 1_000_000n, takeProfitX: 0, timerS: 0 } as const;

test('any failure of the read is the same refusal, for a command and in full words', async () => {
  for (const e of [new Error('-32603'), new Refusal('rpc', 'RPC_UNAVAILABLE', 'no', true)]) {
    const { ctx, sent } = await wallet(async () => { throw e; });
    await assert.rejects(open(ctx, { market: 'BTC', side: 'long', usd: '1' }), (x: Refusal) => x.code === 'HISTORY_INCOMPLETE' && x.retryable);
    assert.deepEqual([sent(), ((await positions(ctx, {})) as { today: unknown }).today], [[], null]);
  }
});

test('a bot whose history fails still closes, opens nothing, and asks again later', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (const e of [hole, new Error('403')]) await failing(e);
});
async function failing(error: Error) {
  let reads = 0;
  const { ctx, sent } = await wallet(async () => { reads += 1; throw error; });
  const connect = ctx.connect!;
  ctx.connect = async (...a) => { const h = await connect(...a); h.knockout.positions = async () => [held] as never; return h; };
  ctx.strategies.get('knockout-momentum')!.onTick = () => [wanted, { kind: 'close', id: '1' }];
  ctx.prices = ticks(32);
  const stop = new AbortController();
  await run(ctx, {}, stop.signal).finally(() => stop.abort());
  assert.equal(sent().length, 32);
  assert.ok(sent().every((c) => c === 'close'));
  assert.equal(reads, 3, 'at the start, at the first open, and 30 s later');
}

test('a history that never answers holds no close, not even at the start', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { ctx, sent } = await wallet(() => new Promise(() => {}));
  const connect = ctx.connect!;
  ctx.connect = async (...a) => {
    const h = await connect(...a);
    let first = true;
    h.knockout.positions = async () => { const all = first ? [held, { ...held, seq: 2n }] : [held]; first = false; return all as never; };
    h.knockout.settlement = () => new Promise(() => {}); // nor does the result of one that ended
    return h;
  };
  ctx.strategies.get('knockout-momentum')!.onTick = () => [wanted, { kind: 'close', id: '1' }];
  ctx.prices = ticks(4);
  const stop = new AbortController();
  const began = Date.now();
  await run(ctx, {}, stop.signal).finally(() => stop.abort());
  assert.deepEqual(sent(), Array(4).fill('close'));
  assert.ok(Date.now() - began < 1500);
});

test('the open positions of the other game count in the limits', async () => {
  const rounds = Array.from({ length: 4 }, (_, i) => ({ seq: BigInt(i + 1), market: 'BTC', side: 'long', total: 1_000_000n, entryPrice: 100, deadline: 1, openedAt: 1 }));
  const { ctx, sent } = await wallet(async () => []);
  const connect = ctx.connect!;
  ctx.connect = async (...a) => { const h = await connect(...a); h.minute.rounds = async () => rounds as never; return h; };
  const order = { market: 'BTC', side: 'long', usd: '1' };
  await open(ctx, order);
  rounds.push({ ...rounds[0]!, seq: 9n });
  await assert.rejects(open(ctx, order), /MAX_OPEN/);
  rounds.splice(1);
  rounds[0]!.total = 4_500_000n;
  await assert.rejects(open(ctx, order), /daily loss stop: lost \$0\.00 today, \$4\.50 at stake/);
  assert.deepEqual(sent(), ['open']);
});

test('a loss of today in either game counts for an open in the other', async () => {
  for (const game of ['knockout', 'minute'] as const) {
    const { ctx, sent } = await wallet(async () => [{ seq: 1n, pnl: -4_500_000n, payout: 0n, reason: 'x' }], game);
    for (const minute of [true, false]) await assert.rejects(open(ctx, { market: 'BTC', side: 'long', usd: '1', minute }), /daily loss stop: lost \$4\.50 today/);
    assert.deepEqual(sent(), []);
  }
});

test('an open whose bot was stopped during the read is not sent', async () => {
  const stop = new AbortController();
  const sent: string[] = [];
  await trade({
    market: 'BTC', params: {}, signal: stop.signal, source: ticks(3), strategy: { onTick: () => [wanted] } as never,
    limits: { maxStake: 1_000_000n, maxOpen: 9, dailyLoss: 5_000_000n, minBalance: 0n },
    broker: {
      onTick: async () => {}, positions: () => [], beforeAct: async () => {}, today: async () => { stop.abort(); return 0n; },
      book: (todayPnl) => ({ open: 0, atStake: 0n, free: 10_000_000n, held: 0n, todayPnl, sol: 1 }),
      execute: async (intents) => { sent.push(...intents.map((i) => i.kind)); return { open: 0, closes: new Map() }; },
    },
  });
  assert.deepEqual(sent, []);
});

test('the loop asks for the result of the day of each open, and only after the closes', async () => {
  const order: string[] = [];
  const midnight = Date.UTC(2026, 0, 2);
  let pnl = -5_000_000n;
  await trade({
    market: 'BTC', params: {}, signal: new AbortController().signal, source: ticks(40, midnight - 1000),
    limits: { maxStake: 1_000_000n, maxOpen: 9, dailyLoss: 5_000_000n, minBalance: 0n },
    strategy: { onTick: () => [wanted, { kind: 'close', id: '1' }] } as never,
    broker: {
      onTick: async () => {}, positions: () => [], beforeAct: async () => { order.push('read'); },
      today: async (now) => { order.push(`today ${(now - midnight) / 1000}`); const p = pnl; pnl = 0n; return p; },
      book: (todayPnl) => ({ open: 0, atStake: 0n, free: 10_000_000n, held: 0n, todayPnl, sol: 1 }),
      execute: async (intents, now) => { order.push(...intents.map((i) => i.kind)); return intents[0]!.kind === 'close' ? { open: 0, closes: new Map([['1', now + 600_000]]) } : { open: now + 600_000, closes: new Map() }; },
    },
  });
  assert.deepEqual(order, ['read', 'close', 'read', 'today -1', 'read', 'today 29', 'open']);
});

test('a result that midnight made old is read again', async () => {
  const days = [1, 2, 2, 2];
  const asked: number[] = [];
  const history = async (o?: { since?: number }) => { asked.push(o!.since!); return [{ pnl: o!.since === 1 ? 50n : -1n }]; };
  assert.deepEqual(await settledToday({ knockout: { history }, minute: { history } } as never, () => days.shift()!), { knockout: [{ pnl: -1n }], minute: [{ pnl: -1n }] });
  assert.deepEqual(asked, [1, 1, 2, 2]);
});

/** A bot whose one position is held, with what the chain answers for it in the test's hands. */
async function bot() {
  const w = { held: [held] as unknown[], found: async (): Promise<unknown> => null, chain: async (): Promise<unknown[]> => [] };
  const { ctx } = await wallet(() => w.chain());
  const h = await handles(ctx, { key: 'signer' }, true);
  h.knockout.positions = async () => w.held as never;
  h.knockout.settlement = (() => w.found()) as never;
  const live = new Live(h, 'BTC');
  const refresh = async () => { await live.refresh(); await turn(); };
  await refresh();
  return { w, live, refresh };
}
const paid = (pnl: bigint, settledAt = Math.floor(Date.now() / 1000)) => ({ seq: 1n, pnl, payout: 0n, reason: 'x', settledAt });
const late = (e: Refusal) => e.code === 'HISTORY_INCOMPLETE' && e.waitMs === 5_000;

test('an ended position counts as lost until its result is found, then with its result until the history has it', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { w, live, refresh } = await bot();
  assert.equal(await live.today(), 0n);
  w.held = [];
  await refresh();
  assert.equal(await live.today(), -1_000_000n, 'no result yet');
  w.found = async () => paid(-900_000n);
  await refresh();
  assert.equal(await live.today(), -900_000n, 'found, and the history of an older node does not have it');
  w.chain = async () => [paid(-900_000n)];
  assert.equal(await live.today(), -900_000n, 'in both: counted once');
  w.chain = async () => [];
  assert.equal(await live.today(), 0n, 'the history had it');
});

test('a result found while the history is read still counts', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { w, live, refresh } = await bot();
  let give = (_: unknown) => {};
  let release = (_: unknown[]) => {};
  w.held = [];
  w.found = () => new Promise((r) => { give = r; });
  w.chain = () => new Promise((r) => { release = r; });
  await refresh();
  const today = live.today();
  give(paid(-1_000_000n));
  await turn();
  release([]);
  assert.equal(await today, -1_000_000n);
});

test('a position that an older node left out is not lost, and a stake that came back late is not either', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) });
  const { w, live, refresh } = await bot();
  w.held = [];
  await refresh();
  w.held = [held];
  await refresh();
  assert.equal(await live.today(), 0n, 'held after all');
  w.held = [];
  let tries = 0;
  w.found = async () => { tries += 1; return null; };
  for (let i = 0; i < 15; i++) await refresh();
  assert.equal(tries, 10);
  w.found = async () => { tries += 1; return paid(0n); };
  await refresh();
  assert.equal(await live.today(), -1_000_000n);
  t.mock.timers.setTime(Date.UTC(2026, 0, 1, 12, 1));
  await refresh();
  assert.deepEqual([await live.today(), tries], [0n, 11], 'looked for once a minute');
});

test('an ended position counts on the day it ended, not on the next', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 23, 59) });
  const { w, live, refresh } = await bot();
  w.held = [];
  await refresh();
  assert.equal(await live.today(), -1_000_000n);
  t.mock.timers.setTime(Date.UTC(2026, 0, 2, 0, 1));
  assert.equal(await live.today(), 0n);
  w.held = [held];
  await refresh();
  w.held = [];
  w.found = async () => paid(700_000n, Date.UTC(2026, 0, 1, 23, 59, 59) / 1000);
  await refresh();
  assert.equal(await live.today(), 0n, "seen today, and yesterday's result");
});

test("today's result is waited for 3 s, and 10 s after a late answer; a read that began earlier is never used", async (t) => {
  t.mock.method(console, 'log', () => {});
  const { w, live } = await bot();
  w.held = [];
  await live.refresh();
  await live.today();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1, 12) });
  let release = (_: unknown[]) => {};
  w.chain = () => new Promise((r) => { release = r; });
  const answer = async (ms: number) => { const p = live.today().then(() => 'used', (e) => late(e) ? 'late' : e); t.mock.timers.tick(ms); await turn(); release([]); await turn(); return p; };
  const first = live.today();
  await assert.rejects(live.today(), late);
  release([]);
  await first;
  assert.deepEqual([await answer(2_999), await answer(3_000)], ['used', 'late']);
  assert.deepEqual([await answer(9_999), await answer(10_000)], ['used', 'late'], 'a slow endpoint');
  assert.deepEqual([await answer(1_000), await answer(3_000)], ['used', 'late'], 'it was quick again');
  w.held = [held];
  await live.refresh();
  assert.deepEqual([await answer(3_000), await answer(3_000)], ['late', 'late'], 'never longer while there is something to close');
});

/** The loop on a broker whose first read of today's result is late, and whose first send may be refused. */
async function waiting(strategy: unknown, params: unknown, n: number, refuseFirst = false) {
  const start = Date.UTC(2026, 0, 1, 12);
  const sent: [string, number][] = [];
  let reads = 0;
  let opens = 0;
  await trade({
    market: 'BTC', params: params as never, signal: new AbortController().signal, source: ticks(n, start), strategy: strategy as never,
    limits: { maxStake: 1_000_000n, maxOpen: 9, dailyLoss: 5_000_000n, minBalance: 0n },
    broker: {
      onTick: async () => {}, positions: () => [], beforeAct: async () => {},
      today: async () => { if (++reads === 1 && !refuseFirst) throw new Refusal('rpc', 'HISTORY_INCOMPLETE', 'late', true, 5_000); return 0n; },
      book: (todayPnl) => ({ open: 0, atStake: 0n, free: 10_000_000n, held: 0n, todayPnl, sol: 1 }),
      execute: async (intents, now) => {
        for (const i of intents) sent.push([i.kind === 'close' ? 'close' : i.side, (now - start) / 1000]);
        const refused = refuseFirst && intents.some((i) => i.kind !== 'close') && ++opens === 1;
        return { open: refused ? now + 600_000 : 0, closes: new Map() };
      },
    },
  });
  return sent;
}

test('minute-schedule asks again for a round that had to wait, and keeps its side', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { minuteSchedule } = await import('../src/strategies/minute.ts');
  const params = { every_n: 1, side: 'alternate', start_hour_utc: 0, end_hour_utc: 24, stake_usdc: 1_000_000n };
  assert.deepEqual(await waiting(minuteSchedule, params, 130), [['long', 5], ['short', 60], ['long', 120]]);
});

test('the memory of a strategy is its own: nothing is taken back when an open has to wait', async (t) => {
  t.mock.method(console, 'log', () => {});
  class Counter { n = 0; add() { this.n += 1; } }
  const kept = new Counter();
  let waited = 0;
  const strategy = { onTick: (c: { memory: Record<string, unknown>; openWaited: boolean; now: number }) => {
    const counter = (c.memory.counter ??= kept) as Counter;
    counter.add();
    if (c.openWaited) waited += 1;
    if (counter.n <= 3) return [wanted, ...(c.memory.closed === true ? [] : [(c.memory.closed = true, { kind: 'close', id: '1' })])];
    return [];
  } };
  assert.deepEqual(await waiting(strategy, {}, 20), [['close', 0]]);
  assert.deepEqual([kept.n, waited], [20, 3], 'told on the tick after each open that waited');
});

test('an open that was tried and refused is not called waiting; one during the hold after it is', async (t) => {
  t.mock.method(console, 'log', () => {});
  const flags: boolean[] = [];
  const strategy = { onTick: (c: { openWaited: boolean }) => { flags.push(c.openWaited); return flags.length <= 2 ? [wanted] : []; } };
  assert.deepEqual(await waiting(strategy, {}, 5, true), [['long', 0]]);
  assert.deepEqual(flags, [false, false, true, false, false]);
});

test('the history is read no older than the positions were', async () => {
  const account = (idl: unknown, name: string, size: number) => {
    const b = Buffer.alloc(size);
    b.set((idl as { accounts: { name: string; discriminator: number[] }[] }).accounts.find((a) => a.name === name)!.discriminator);
    return { data: b };
  };
  const venue = account(IDL, 'Config', 264);
  const minute = account(MINUTE_IDL, 'MinuteConfig', 208);
  const floors: unknown[] = [];
  let slot = 900;
  let behind = 1;
  const conn = {
    getAccountInfo: async () => venue,
    getMultipleAccountsInfo: async () => [venue, minute],
    getMultipleAccountsInfoAndContext: async (keys: unknown[]) => ({ context: { slot: slot-- }, value: keys.map(() => null) }),
    getAccountInfoAndContext: async (_k: unknown, o: { minContextSlot?: number }) => {
      floors.push(o.minContextSlot);
      if (behind-- > 0) throw Object.assign(new Error('behind'), { code: -32016 });
      return { context: { slot: 950 }, value: null };
    },
    getSignaturesForAddress: async () => [],
  };
  const o = { owner: key, signer: null, rpc: { conn }, canSend: false, notes: null, turn: null } as never;
  const k = createKnockoutClient(o);
  const m = createMinuteClient(o);
  await k.history({ since: 1 });
  for (const read of [() => k.positions(), () => k.positions(), () => m.rounds()]) await read();
  await k.history({ since: 1 });
  await m.history({ since: 1 });
  assert.deepEqual(floors, [undefined, undefined, 900, 898], 'the newest slot that was seen');
});
