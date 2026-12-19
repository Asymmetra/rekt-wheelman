// An open the SDK calls expired, though it landed between two reads. Its own file: the height is first read after 30 s.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { openNotes } from '../src/opens.ts';
import { Refusal } from '../src/errors.ts';
import { transact, type Rpc } from '../src/rpc.ts';
import { bundle, fakeRpc, tempDir } from './helpers.ts';

test('expired only when a status read after the height says so', { timeout: 60_000 }, async () => {
  const key = Keypair.generate();
  const rpc = fakeRpc() as Rpc;
  let landed = false;
  Object.assign(rpc.conn as object, {
    sendRawTransaction: async () => 'ok',
    getSignatureStatuses: async () => ({ context: { slot: 500 }, value: [landed ? { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } : null] }),
    getEpochInfo: async () => { landed = true; return { blockHeight: 101, absoluteSlot: 500 }; },
    getTransaction: async () => { throw new Error('503'); },
  });
  const notes = openNotes(tempDir('notes-'), key.publicKey);
  const e = await transact({ rpc, payer: key.publicKey, signer: key, maxPriorityFee: 1, tip: null, canSend: true, notes, turn: null }, bundle(), true).then(() => null, (x: unknown) => x as Refusal);
  assert.notEqual(e?.code, 'EXPIRED');
  if (e !== null) assert.deepEqual([e.code, e.retryable, notes.get() !== null], ['UNCONFIRMED', false, true]);
});
