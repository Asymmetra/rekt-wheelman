// A send whose answer is lost: never called safe to repeat, written down before it leaves, and settled before the next open.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import { CLOCK_SYSVAR_HEX, delegatePda, feeTermsTablePda, govTablePda, toHex } from '@rekt-trading/1000x';
import { bundleOf } from '../src/client.ts';
import { handles, makeCtx } from '../src/commands.ts';
import { Refusal } from '../src/errors.ts';
import { openRoundIx } from '../src/minute.ts';
import { fateOf, openNotes, type Turn } from '../src/opens.ts';
import { RpcExhausted, transact, type Bundle, type Rpc, type Sender } from '../src/rpc.ts';
import { fakeRpc, keypairFile, tempDir } from './helpers.ts';

const key = Keypair.generate();
let n = 0; // every bundle is another transaction
const bundle = (opens: boolean): Bundle => ({
  instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: key.publicKey, lamports: 1 })], computeUnits: 1000 + ++n, opens,
});
const down = () => { throw new RpcExhausted('rpc.example.com failed 5 times: HTTP 503'); };

/** A chain whose send, status and height answers the test sets. */
function chain(dir = tempDir('notes-')) {
  const c = { sent: [] as string[], send: (() => 'ok') as () => unknown, status: ((_: string) => null) as (s: string) => unknown, height: (() => 50) as () => number | undefined, statusSlot: 500, simulate: async () => {} };
  const rpc = fakeRpc() as Rpc;
  const simulateTransaction = rpc.conn.simulateTransaction.bind(rpc.conn) as (...a: unknown[]) => Promise<unknown>;
  Object.assign(rpc.conn as object, {
    sendRawTransaction: async (b: Uint8Array) => { c.sent.push(VersionedTransaction.deserialize(b).message.recentBlockhash); return c.send(); },
    simulateTransaction: async (...a: unknown[]) => { await c.simulate(); return simulateTransaction(...a); },
    getSignatureStatuses: async (s: string[]) => ({ context: { slot: c.statusSlot }, value: [c.status(s[0]!)] }),
    getEpochInfo: async () => ({ blockHeight: c.height(), absoluteSlot: 500 }),
  });
  const notes = openNotes(dir, key.publicKey);
  const s: Sender = { rpc, payer: key.publicKey, signer: key, maxPriorityFee: 1, tip: null, canSend: true, notes, turn: null };
  return { c, s, dir, notes };
}
const turn = (ms = 150, state: Turn['state'] = 'waiting'): Turn => ({ deadline: Date.now() + ms, state, sent: null });
/** One request, whose caller waits 150 ms. */
const go = (s: Sender, b: Bundle, t = turn()) => transact({ ...s, turn: t }, b, true);
const refusal = async (p: Promise<unknown>): Promise<Refusal> => {
  try { await p; } catch (e) { assert.ok(e instanceof Refusal, String(e)); return e; }
  throw new Error('it was not refused');
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LANDED = { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' };

const FAILED = { ...LANDED, err: { InstructionError: [0, 'Custom'] } };
const processed = (s: object) => ({ ...s, confirmationStatus: 'processed' });
/** An open whose answer was lost: its note stays. */
async function lost(x: ReturnType<typeof chain>): Promise<string> {
  assert.equal((await refusal(go(x.s, bundle(true)))).code, 'UNCONFIRMED');
  return x.notes.get()!.signature;
}

test('the endpoint loses the answer to a send: not retryable, and the signature is named', async () => {
  for (const broken of ['send', 'status'] as const) {
    const { c, s, notes } = chain();
    c[broken] = down;
    const e = await refusal(go(s, bundle(true)));
    assert.deepEqual([e.category, e.code, e.retryable], ['send', 'UNCONFIRMED', false], broken);
    assert.ok(e.message.includes(notes.get()!.signature));
  }
});

test('the answer comes by the deadline, whatever the endpoint does', async () => {
  const { c, s } = chain();
  c.status = () => new Promise(() => {}) as never;
  s.rpc.conn.getSignatureStatuses = (() => new Promise(() => {})) as never;
  const at = Date.now();
  assert.equal((await refusal(go(s, bundle(true), turn(200)))).code, 'UNCONFIRMED');
  assert.ok(Date.now() - at < 1500);
});

test('the next open asks about the lost one first; landed means nothing is sent, once', async () => {
  const x = chain();
  const signature = await lost(x);
  const { c, s, notes } = x;
  const sent = c.sent.length;
  // Not an end: no word, a status that a fork can drop, a height that is a slot number, a node behind the height, a failed read.
  const unknown: [string, () => void][] = [
    ['no status', () => {}],
    ['landed, processed', () => (c.status = () => processed(LANDED))],
    ['failed, processed', () => (c.status = () => processed(FAILED))],
    ['an implausible height', () => (c.height = () => 22_000_000)],
    ['no height', () => (c.height = () => undefined)],
    ['a status node behind the height', () => { c.height = () => 101; c.statusSlot = 499; }],
    ['a failed status read', () => { c.height = () => 101; c.status = down; }],
  ];
  for (const [name, set] of unknown) {
    Object.assign(c, { status: () => null, height: () => 50, statusSlot: 500 });
    set();
    assert.equal((await refusal(go(s, bundle(true)))).code, 'UNCONFIRMED', name);
    assert.deepEqual([c.sent.length, notes.get()?.signature], [sent, signature], name);
  }
  Object.assign(c, { status: () => LANDED, height: () => 50, statusSlot: 500 });
  assert.equal((await refusal(go(s, bundle(true), turn(150, 'left')))).code, 'EARLIER_OPEN_LANDED');
  assert.equal(notes.get()?.signature, signature, 'its caller had left: the next one is told too');
  const e = await refusal(go(s, bundle(true)));
  assert.deepEqual([e.code, e.retryable, c.sent.length, notes.get()], ['EARLIER_OPEN_LANDED', false, sent, null]);
});

test('a lost open that expired or failed opens nothing: the next one goes out', async () => {
  for (const end of ['expired', 'failed'] as const) {
    const x = chain();
    const signature = await lost(x);
    const sent = x.c.sent.length;
    if (end === 'expired') x.c.height = () => 101; // past lastValidBlockHeight, 100
    else x.c.status = (s) => (s === signature ? FAILED : null);
    await refusal(go(x.s, bundle(true)));
    assert.ok(x.c.sent.length > sent, end);
    assert.notEqual(x.notes.get()!.signature, signature);
  }
});

test('an open that fails: final at confirmed, unknown at processed', async () => {
  const a = chain();
  a.c.status = () => FAILED;
  assert.notEqual((await refusal(go(a.s, bundle(true), turn(5000)))).code, 'UNCONFIRMED');
  assert.equal(a.notes.get(), null);
  const b = chain();
  b.c.status = () => processed(FAILED);
  assert.equal((await refusal(go(b.s, bundle(true)))).code, 'UNCONFIRMED');
  assert.ok(b.notes.get() !== null);
});

test('a caller removes only its own note', async () => {
  const dir = tempDir('notes-');
  const a = chain(dir);
  const b = chain(dir);
  const landed = new Set<string>();
  a.c.status = b.c.status = (s) => (landed.has(s) ? LANDED : null);
  const first = go(a.s, bundle(true), turn(5000));
  for (let i = 0; a.c.sent.length === 0; i++) { assert.ok(i < 1000); await wait(5); }
  await wait(50); // it asked once and heard nothing; it asks again after 1 s
  landed.add(a.notes.get()!.signature);
  assert.equal((await refusal(go(b.s, bundle(true)))).code, 'EARLIER_OPEN_LANDED');
  const second = await lost(b);
  await first;
  assert.equal(b.notes.get()?.signature, second);
});

test('two opens at once, from two processes: one is sent', async () => {
  const dir = tempDir('notes-');
  const [a, b] = [chain(dir), chain(dir)];
  // Both have looked for a note and found none before either sends.
  let waiting = 0;
  a.c.simulate = b.c.simulate = async () => { waiting += 1; for (let i = 0; waiting < 2 && i < 100; i++) await wait(2); };
  await Promise.all([refusal(go(a.s, bundle(true), turn(400))), refusal(go(b.s, bundle(true), turn(400)))]);
  assert.equal([a, b].filter((x) => x.c.sent.length > 0).length, 1);
});

test('no open leaves after its caller stopped waiting or cancelled; a late close still does', async () => {
  for (const late of ['deadline', 'cancelled', 'left'] as const) {
    const { c, s, notes } = chain();
    const t = turn(50);
    c.simulate = async () => { if (late === 'deadline') await wait(80); else t.state = late; };
    const e = await refusal(go(s, bundle(true), t));
    assert.deepEqual([e.code, c.sent.length, notes.get()], ['TOO_LATE', 0, null], late);
    const u = turn(50);
    c.simulate = async () => { if (late === 'deadline') await wait(80); else u.state = late; };
    await refusal(go(s, bundle(false), u));
    assert.equal(c.sent.length, late === 'cancelled' ? 0 : 1, late);
  }
});

test('an open whose caller left keeps its note, so a repeat is told', async () => {
  const { c, s, notes } = chain();
  c.status = () => LANDED;
  const t = turn(5000);
  c.send = () => { t.state = 'left'; return 'ok'; };
  await go(s, bundle(true), t);
  assert.equal(t.sent, notes.get()!.signature);
  assert.ok(notes.get() !== null);
  assert.equal((await refusal(go(s, bundle(true)))).code, 'EARLIER_OPEN_LANDED');
});

test('a close is never held by a lost open, and a dry run writes nothing down', async () => {
  const x = chain();
  await transact(x.s, bundle(true), false);
  assert.deepEqual(readdirSync(x.dir), []);
  const signature = await lost(x);
  const sent = x.c.sent.length;
  await refusal(go(x.s, bundle(false)));
  assert.ok(x.c.sent.length > sent);
  assert.equal(x.notes.get()!.signature, signature);
});

test('a sender that may not send sends nothing, and an open needs a place to be written down', async () => {
  const { c, s } = chain();
  for (const opens of [true, false]) assert.equal((await refusal(transact({ ...s, canSend: false }, bundle(opens), true))).code, 'CANNOT_SEND');
  assert.equal((await refusal(transact({ ...s, notes: null }, bundle(true), true))).code, 'NO_NOTES');
  assert.equal(c.sent.length, 0);
});

test('a note that cannot be read stops the next open', async () => {
  const x = chain();
  await lost(x);
  const sent = x.c.sent.length;
  const [file, ...more] = readdirSync(x.dir);
  assert.deepEqual(more, [], 'one file, and no temporary one');
  writeFileSync(join(x.dir, file!), '{');
  assert.equal((await refusal(go(x.s, bundle(true)))).code, 'PENDING_UNREADABLE');
  assert.equal(x.c.sent.length, sent);
  assert.ok(existsSync(join(x.dir, file!)));
});

test('a note that another process removes while this one reads is no note, not a damaged one', () => {
  const dir = tempDir('notes-');
  const notes = openNotes(dir, key.publicKey);
  assert.equal(notes.get(), null);
  notes.clear('x');
  assert.equal(readFileSync('src/opens.ts', 'utf8').includes('existsSync'), false, 'one read, not a check and then a read');
});

test('fateOf gives time its due: a long-gone note expires, however high the chain is now', async () => {
  const { c, s } = chain();
  c.height = () => 500_000;
  const note = { signature: 'x', lastValidBlockHeight: 100 };
  assert.equal(await fateOf(s.rpc, { ...note, at: Date.now() }), 'unknown');
  assert.equal(await fateOf(s.rpc, { ...note, at: Date.now() - 2 * 86_400_000 }), 'expired');
});

test('the real handles: what a command may do reaches its sender, and the note is the owner\'s, wherever the process runs', async () => {
  const dir = tempDir('handles-');
  const owner = keypairFile(dir, 'owner.json');
  const session = keypairFile(dir, 'session.json');
  const env = { RPC_URL: 'https://rpc.example.com', DAILY_LOSS_USDC: '5', OWNER: owner.key.publicKey.toBase58(), SESSION_KEYPAIR_PATH: session.path };
  const ctx = await makeCtx({ ...env, STATE_DIR: join(dir, 'state') }, true);
  ctx.rpcs.set(env.RPC_URL, Promise.resolve(fakeRpc()));
  const t = turn();
  const live = await handles(ctx, { key: 'signer' }, true, 'knockout', null, t);
  assert.deepEqual([live.sender.canSend, live.sender.turn === t, live.cfg.notesDir], [true, true, join(dir, 'state')]);
  live.sender.notes!.put({ signature: 'y', lastValidBlockHeight: 1, at: 1 });
  assert.equal(openNotes(join(dir, 'state'), owner.key.publicKey).get()?.signature, 'y');
  const dry = await handles(ctx, { key: 'signer' }, false);
  assert.deepEqual([dry.sender.canSend, dry.sender.notes], [false, null]);
  ctx.env.STATE_DIR = '.wheelman';
  assert.equal((await handles(ctx, {}, false)).cfg.notesDir, join(homedir(), '.wheelman'));
});

test('a round with a session key uses the session instruction, with its three accounts last; both count as opens', () => {
  const owner = Keypair.generate().publicKey;
  const z = toHex(owner);
  const a = {
    payer: z, player_wallet: z, funder: z, config: z, player: z, player_token: z, wallet_token: z, knockout_config: z, knockout_market: z,
    knockout_vault: z, knockout_vault_token: z, knockout_protocol_token: z, positions: z, knockout_program: z,
  };
  const round = { game_kind: 0, direction: 0, total_in: 1_000_000n, min_collateral_out: 990_000n };
  const table = toHex(feeTermsTablePda(owner).address); // `a` names the owner's address as the market
  const own = openRoundIx(owner, false, a, round, [z, table]);
  const ses = openRoundIx(owner, true, a, round, [z, table]);
  assert.deepEqual(ses.remaining.slice(0, -3), own.remaining, 'the same venue accounts, with the same flags');
  assert.equal(own.remaining.find((r) => r.address === table)?.writable, true);
  assert.deepEqual([own.name, ses.name], ['open_round', 'open_round_session']);
  const tail = bundleOf([ses]).instructions[0]!.keys.slice(-3).map((k) => [toHex(k.pubkey), k.isWritable]);
  assert.deepEqual(tail, [[toHex(delegatePda(owner).address), true], [toHex(govTablePda().address), false], [CLOCK_SYSVAR_HEX, false]]);
  assert.deepEqual([bundleOf([own]).opens, bundleOf([ses]).opens, bundleOf([{ ...own, name: 'request_close' }]).opens], [true, true, false]);
});
