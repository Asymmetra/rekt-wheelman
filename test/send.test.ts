// A send whose answer is lost: never called safe to repeat, written down before it leaves, and settled before the next open.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { CLOCK_SYSVAR_HEX, delegatePda, feeTermsTablePda, govTablePda, toHex } from '@rekt-trading/1000x';
import { pendingOpens } from '../src/account.ts';
import { bundleOf } from '../src/client.ts';
import { Refusal } from '../src/errors.ts';
import { openRoundIx } from '../src/minute.ts';
import { RpcExhausted, transact, type Bundle, type Rpc, type Sender } from '../src/rpc.ts';
import { fakeRpc, tempDir } from './helpers.ts';

const key = Keypair.generate();
const bundle = (opens: boolean): Bundle => ({
  instructions: [SystemProgram.transfer({ fromPubkey: key.publicKey, toPubkey: key.publicKey, lamports: 1 })], computeUnits: 1000, opens,
});
const down = () => { throw new RpcExhausted('rpc.example.com failed 5 times: HTTP 503'); };

/** A chain whose send, status and height answers the test sets. */
function chain() {
  const c = { sent: 0, send: (() => 'ok') as () => unknown, status: (() => null) as () => unknown, height: 50 };
  const rpc = fakeRpc() as Rpc;
  Object.assign(rpc.conn as object, {
    sendRawTransaction: async () => { c.sent += 1; return c.send(); },
    getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [c.status()] }),
    getEpochInfo: async () => ({ blockHeight: c.height }),
  });
  const dir = tempDir('pending-');
  const s: Sender = { rpc, payer: key.publicKey, signer: key, maxPriorityFee: 1, tip: null, pending: pendingOpens(dir, key.publicKey), waitMs: 30 };
  return { c, s, dir };
}
const refusal = async (p: Promise<unknown>): Promise<Refusal> => {
  try { await p; } catch (e) { assert.ok(e instanceof Refusal, String(e)); return e; }
  throw new Error('it was not refused');
};
const LANDED = { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' };

test('the endpoint loses the answer to a send: not retryable, and the signature is named', async () => {
  for (const broken of ['send', 'status'] as const) {
    const { c, s } = chain();
    c[broken] = down;
    const e = await refusal(transact(s, bundle(true), true));
    assert.deepEqual([e.category, e.code, e.retryable], ['send', 'UNCONFIRMED', false], broken);
    assert.ok(e.message.includes(s.pending!.get()!.signature));
  }
});

test('the next open asks about the lost one first; landed means nothing is sent, once', async () => {
  const { c, s } = chain();
  c.send = down;
  await refusal(transact(s, bundle(true), true));
  const sent = c.sent;
  assert.equal((await refusal(transact(s, bundle(true), true))).code, 'UNCONFIRMED', 'still unknown');
  assert.equal(c.sent, sent);
  c.status = () => ({ ...LANDED, confirmationStatus: 'processed' });
  assert.equal((await refusal(transact(s, bundle(true), true))).code, 'UNCONFIRMED', 'processed can still be dropped');
  c.status = () => LANDED;
  const e = await refusal(transact(s, bundle(true), true));
  assert.deepEqual([e.code, e.retryable, c.sent, s.pending!.get()], ['EARLIER_OPEN_LANDED', false, sent, null]);
});

test('a lost open that expired or failed opens nothing: the next one goes out', async () => {
  for (const end of ['expired', 'failed'] as const) {
    const { c, s } = chain();
    c.send = down;
    await refusal(transact(s, bundle(true), true));
    const lost = s.pending!.get()!.signature;
    const sent = c.sent;
    if (end === 'expired') c.height = 101; // past lastValidBlockHeight, 100
    else c.status = () => ({ ...LANDED, err: { InstructionError: [0, 'Custom'] } });
    s.maxPriorityFee = 2; // another transaction than the lost one
    c.send = () => 'ok';
    await refusal(transact(s, { ...bundle(true), computeUnits: 2000 }, true));
    assert.ok(c.sent > sent, end);
    assert.notEqual(s.pending!.get()?.signature, lost);
  }
});

test('a close is never held by a lost open, and a dry run writes nothing down', async () => {
  const { c, s, dir } = chain();
  await transact(s, bundle(true), false);
  assert.deepEqual(readdirSync(dir), []);
  s.pending!.set({ signature: 'x', lastValidBlockHeight: 100 });
  await refusal(transact(s, bundle(false), true));
  assert.ok(c.sent > 0);
  assert.equal(s.pending!.get()!.signature, 'x');
});

test('a note that cannot be read stops the next open', async () => {
  const { c, s, dir } = chain();
  s.pending!.set({ signature: 'x', lastValidBlockHeight: 100 });
  const [file] = readdirSync(dir);
  writeFileSync(join(dir, file!), '{');
  assert.equal((await refusal(transact(s, bundle(true), true))).code, 'PENDING_UNREADABLE');
  assert.equal(c.sent, 0);
  assert.ok(existsSync(join(dir, file!)));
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
