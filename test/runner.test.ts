// The live broker: what it holds after a refusal, and that a broker which cannot send does not try to collect.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountInfo, PublicKey } from '@solana/web3.js';
import { configPda, minutePlayerPda, minutePlayerTokenPda } from '@rekt-trading/1000x';
import { USDC_MINT } from '../src/account.ts';
import { ata } from '../src/client.ts';
import { handles, makeCtx } from '../src/commands.ts';
import { Refusal } from '../src/errors.ts';
import { Live } from '../src/runner.ts';
import { fakeHandles, fakeRpc, keypairFile, tempDir, tokenAccount } from './helpers.ts';

const dir = tempDir('runner-');
const owner = keypairFile(dir, 'owner.json');
const accounts = new Map<string, AccountInfo<Buffer>>([
  [ata(owner.key.publicKey, USDC_MINT).toBase58(), tokenAccount(50_000_000n)],
  [minutePlayerTokenPda(minutePlayerPda(owner.key.publicKey).address).address.toBase58(), tokenAccount(1_000_000n)], // owed: USDC in the Minute account
]);
async function live(canSend: boolean) {
  const ctx = await makeCtx({ RPC_URL: 'https://rpc.example.com', STATE_DIR: tempDir('state-'), DAILY_LOSS_USDC: '5', KEYPAIR_PATH: owner.path });
  ctx.connect = async (cfg, game, signer, _r, facts) => fakeHandles(cfg, game, signer, fakeRpc(accounts), [], facts);
  return handles(ctx, { key: 'signer' }, canSend);
}
const refuse = (waitMs: number) => async () => { throw new Refusal('venue', 'Nope', 'no', false, waitMs); };

test('a refused open holds opens; a refused close holds that position only, and briefly', async () => {
  const h = await live(true);
  h.knockout.open = refuse(600_000);
  h.knockout.close = refuse(600_000);
  const broker = new Live(h, 'BTC');
  const open = await broker.execute([{ kind: 'open', side: 'long', stake: 1_000_000n, takeProfitX: 0, timerS: 0 }], 1000);
  assert.deepEqual([open.open, open.closes.size], [601_000, 0]);
  const close = await broker.execute([{ kind: 'close', id: '1' }], 1000);
  assert.deepEqual([close.open, [...close.closes]], [0, [['1', 31_000]]]);
});

test('money owed is collected only by a broker that may send', async () => {
  for (const canSend of [true, false]) {
    const h = await live(canSend);
    let collects = 0;
    const read = h.rpc.conn.getMultipleAccountsInfo.bind(h.rpc.conn);
    h.rpc.conn.getMultipleAccountsInfo = (async (keys: PublicKey[]) => {
      if (keys.some((k) => k.equals(configPda().address))) collects += 1; // only `collect` reads the venue's config here
      return read(keys);
    }) as never;
    await new Live(h, 'BTC').refresh().catch(() => undefined);
    assert.equal(collects, canSend ? 1 : 0);
  }
});

test('collecting does not mark the request behind it as sent', async () => {
  const h = await live(true);
  const turn = { deadline: Date.now() + 5000, state: 'waiting' as const, sent: null };
  h.sender.turn = turn;
  let seen: unknown;
  const { conn } = h.rpc;
  const read = conn.getMultipleAccountsInfo.bind(conn);
  conn.getMultipleAccountsInfo = (async (keys: PublicKey[]) => read(keys)) as never;
  h.sender = new Proxy(h.sender, { get: (t, k) => Reflect.get(t, k), ownKeys: (t) => { seen = 'copied'; return Reflect.ownKeys(t); } });
  await new Live(h, 'BTC').refresh().catch(() => undefined);
  assert.deepEqual([seen, turn.sent], ['copied', null]);
});
