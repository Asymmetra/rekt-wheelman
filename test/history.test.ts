// Today's result is read in full or refused: a loss that is missing would weaken the daily loss stop.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, type AccountInfo } from '@solana/web3.js';
import type { ConfigView, TransactionReader } from '@rekt-trading/1000x';
import { USDC_MINT } from '../src/account.ts';
import { ata } from '../src/client.ts';
import { makeCtx, open, positions, type Ctx } from '../src/commands.ts';
import { Refusal } from '../src/errors.ts';
import { settledSince } from '../src/history.ts';
import { fakeHandles, fakeRpc, keypairFile, tempDir, tokenAccount } from './helpers.ts';

const key = Keypair.generate().publicKey;
const config = { params: { entryFeeBps: 0n } } as unknown as ConfigView;
const SINCE = 1_000_000;
/** A transaction with nothing of ours in it: what matters here is whether the endpoint returns it. */
const TX = { slot: 1, blockTime: SINCE, meta: { logMessages: [], loadedAddresses: null }, transaction: { message: { compiledInstructions: [], getAccountKeys: () => ({ get: () => undefined }) } } };
function reader(times: (number | null)[], lost: number[] = []) {
  const asked: string[] = [];
  let lists = 0;
  const conn = {
    getSignaturesForAddress: async () => { lists += 1; return times.map((blockTime, i) => ({ signature: `s${i}`, slot: 1, err: null, memo: null, blockTime })); },
  } as never;
  const r = {
    signatures: async () => { throw new Error('a second list'); },
    transaction: async (s: string) => { asked.push(s); return lost.includes(Number(s.slice(1))) ? null : TX; },
  };
  return { conn, r: r as unknown as TransactionReader, asked, lists: () => lists };
}
const read = (x: ReturnType<typeof reader>) => settledSince(x.conn, x.r, key, key, config, SINCE);
const incomplete = (p: Promise<unknown>) => assert.rejects(p, (e: Refusal) => e.code === 'HISTORY_INCOMPLETE' && e.retryable);

test('it reads every transaction since the moment, from one list', async () => {
  const x = reader([SINCE + 9, null, SINCE, SINCE - 1, SINCE - 2]);
  assert.deepEqual(await read(x), []);
  assert.deepEqual([x.asked.sort(), x.lists()], [['s0', 's1', 's2'], 1], 'one with no time may be from today');
  assert.deepEqual(await read(reader([SINCE - 1])), []);
  assert.deepEqual(await read(reader([])), []);
});

test('one that the endpoint does not return is a refusal, never a smaller sum; an old one does not matter', async () => {
  await incomplete(read(reader([SINCE + 2, SINCE + 1], [1])));
  await incomplete(read(reader([null, SINCE - 1], [0])));
  assert.deepEqual(await read(reader([SINCE + 1, SINCE - 1], [1])), []);
});

test('a day that does not fit in one list is a refusal; one that just ends in it is not', async () => {
  await incomplete(read(reader(Array(1000).fill(SINCE + 1) as number[])));
  assert.deepEqual(await read(reader([...(Array(999).fill(SINCE + 1) as number[]), SINCE - 1])), []);
});

test('with a hole in today, open refuses and positions still answers', async () => {
  const dir = tempDir('history-');
  const owner = keypairFile(dir, 'owner.json');
  const accounts = new Map<string, AccountInfo<Buffer>>([
    [ata(owner.key.publicKey, USDC_MINT).toBase58(), tokenAccount(50_000_000n)],
    [owner.key.publicKey.toBase58(), { ...tokenAccount(0n), lamports: 100_000_000 }],
  ]);
  for (const game of ['knockout', 'minute'] as const) {
    const calls: string[] = [];
    const ctx: Ctx = await makeCtx({ RPC_URL: 'https://rpc.example.com', STATE_DIR: tempDir('state-'), DAILY_LOSS_USDC: '5', KEYPAIR_PATH: owner.path });
    const hole = new Refusal('rpc', 'HISTORY_INCOMPLETE', 'a hole', true);
    let broken = true;
    ctx.connect = async (cfg, g, signer, _r, facts) => {
      const h = fakeHandles(cfg, g, signer, fakeRpc(accounts), calls, facts);
      h[game].history = async () => { if (broken) throw hole; return []; };
      return h;
    };
    const order = { market: 'BTC', side: 'long', usd: '1' };
    await assert.rejects(open(ctx, order), (e) => e === hole);
    assert.deepEqual(calls.filter((c) => c.startsWith('open')), []);
    const p = (await positions(ctx, {})) as { today: string | null; balances: { usdc: string } };
    assert.deepEqual([p.today, p.balances.usdc], [null, '50.000000']);
    broken = false;
    await open(ctx, order);
    assert.equal(calls.filter((c) => c.startsWith('open')).length, 1);
  }
});
