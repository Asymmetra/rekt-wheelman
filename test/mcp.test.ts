// The MCP server: the protocol, the tool list (trading tools only with a session key or on paper),
// and every tool answering with the CLI's envelope. Only the connection is fake.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { AccountInfo } from '@solana/web3.js';
import { USDC_MINT } from '../src/account.ts';
import { ata } from '../src/client.ts';
import { makeCtx, type Ctx } from '../src/commands.ts';
import { serve, type Mode } from '../src/mcp.ts';
import type { SendFacts } from '../src/opens.ts';
import { transact } from '../src/rpc.ts';
import { bundle, fakeHandles, fakeRpc, keypairFile, NO_SEND, tempDir, tokenAccount } from './helpers.ts';

const dir = tempDir('mcp-');
const owner = keypairFile(dir, 'owner-keypair.json');
const session = keypairFile(dir, 'session-keypair.json');
const accounts = new Map<string, AccountInfo<Buffer>>([
  [ata(owner.key.publicKey, USDC_MINT).toBase58(), tokenAccount(50_000_000n)],
  [session.key.publicKey.toBase58(), { ...tokenAccount(0n), lamports: 100_000_000 }],
]);

async function ctxWith(env: Record<string, string>): Promise<Ctx> {
  const ctx = await makeCtx({ RPC_URL: 'https://rpc.example.com', STATE_DIR: tempDir('state-'), DAILY_LOSS_USDC: '5', ...env }, true);
  const rpc = fakeRpc(accounts);
  ctx.connect = async (cfg, game, signer, _referrer, facts) => fakeHandles(cfg, game, signer, rpc, [], facts);
  ctx.prices = { markets: ['BTC'], ticks: async function* () {}, latest: async (market) => ({ market, price: 100, time: Date.now() }) };
  return ctx;
}

/** Send requests on stdin, read the answers by id. */
async function talk(ctx: Ctx, mode: Mode, requests: unknown[]): Promise<Map<unknown, any>> {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d) => (out += d));
  const done = serve(ctx, { mode, input, output });
  for (const r of requests) input.write(`${typeof r === 'string' ? r : JSON.stringify(r)}\n`);
  // Stay until every request is answered: an open whose client is gone is not sent.
  const due = requests.filter((r) => typeof r === 'string' || (r as { id?: unknown }).id !== undefined).length;
  for (let i = 0; out.split('\n').length - 1 < due; i++) {
    assert.ok(i < 2000, 'no answer in 10 s');
    await new Promise((r) => setTimeout(r, 5));
  }
  input.end();
  await done;
  const answers = out.trim().split('\n').map((l) => JSON.parse(l) as { id: unknown });
  return new Map(answers.map((a) => [a.id, a]));
}
const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const envelope = (answer: any) => JSON.parse(answer.result.content[0].text);

test('initialize, ping, notifications and protocol errors', async () => {
  const a = await talk(await ctxWith({}), 'live', [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'resources/list' },
    { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    'not json',
  ]);
  assert.equal(a.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(a.get(1).result.serverInfo, { name: 'wheelman', version: JSON.parse(readFileSync('package.json', 'utf8')).version });
  assert.deepEqual(a.get(1).result.capabilities, { tools: {} });
  assert.deepEqual(a.get(2).result, {});
  assert.equal(a.get(3).error.code, -32601);
  assert.equal(a.get(4).result.protocolVersion, '2025-06-18');
  assert.equal(a.get(null).error.code, -32700);
  assert.equal(a.size, 5, 'the notification gets no answer');
});

test('read tools by default; the owner\'s key alone adds no trading tool', async () => {
  for (const env of [{}, { KEYPAIR_PATH: owner.path }] as Record<string, string>[]) {
    const tools = (await talk(await ctxWith(env), 'live', [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).get(1).result.tools;
    assert.deepEqual(tools.map((t: any) => t.name), ['markets', 'preview', 'positions', 'session_status']);
    assert.ok(tools.every((t: any) => t.annotations.readOnlyHint === true && t.inputSchema.type === 'object'));
  }
});

test('every read tool answers with the envelope', async () => {
  const a = await talk(await ctxWith({ OWNER: owner.key.publicKey.toBase58() }), 'live', [
    call(1, 'markets'), call(2, 'preview', { market: 'BTC', side: 'long', usd: '1', target: 2 }), call(3, 'positions'), call(4, 'session_status'),
    call(5, 'preview', { market: 'BTC', side: 'up', usd: '1' }), call(6, 'open', { market: 'BTC', side: 'long', usd: '1' }),
  ]);
  assert.equal(envelope(a.get(1)).data.length, 5);
  assert.equal(envelope(a.get(2)).data.payoutAtTarget, '1.824000');
  assert.equal(envelope(a.get(3)).data.balances.usdc, '50.000000');
  assert.equal(envelope(a.get(4)).data.state, 'none');
  assert.equal(a.get(1).result.isError, false);
  assert.deepEqual(envelope(a.get(5)), { ok: false, error: { category: 'config', code: 'BAD_ARGUMENT', message: 'side must be long or short', retryable: false } });
  assert.equal(a.get(5).result.isError, true);
  assert.equal(a.get(6).error.code, -32602, 'open is not a tool without a session key');
});

test('--paper adds open and close, and they trade on paper only', async () => {
  const ctx = await ctxWith({});
  const a = await talk(ctx, 'paper', [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    call(2, 'open', { market: 'BTC', side: 'long', usd: '1', target: 2, paper: false }),
  ]);
  assert.deepEqual(a.get(1).result.tools.map((t: any) => t.name), ['markets', 'preview', 'positions', 'session_status', 'open', 'close']);
  const opened = envelope(a.get(2));
  assert.deepEqual([opened.ok, opened.data.paper, opened.data.id], [true, true, '1']);
  const closed = await talk(ctx, 'paper', [call(3, 'close', { id: '1' })]);
  assert.equal(envelope(closed.get(3)).data.closed, true);
});

test('on a --paper server, positions shows the paper account without being asked', async () => {
  const ctx = await ctxWith({ OWNER: owner.key.publicKey.toBase58() });
  await talk(ctx, 'paper', [call(1, 'open', { market: 'BTC', side: 'long', usd: '1', target: 2 })]);
  for (const asked of [{}, { paper: false }]) {
    const shown = envelope((await talk(ctx, 'paper', [call(2, 'positions', asked)])).get(2));
    assert.equal(shown.data.paper, true);
    assert.deepEqual(shown.data.positions.map((p: any) => p.id), ['1']);
  }
  const real = envelope((await talk(ctx, 'live', [call(3, 'positions')])).get(3));
  assert.equal(real.data.balances.usdc, '50.000000', 'without --paper, positions is still the wallet');
});

test('with a session key, open and close trade live, signed by the session', async () => {
  const a = await talk(await ctxWith({ SESSION_KEYPAIR_PATH: session.path, OWNER: owner.key.publicKey.toBase58() }), 'live', [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' }, call(2, 'open', { market: 'BTC', side: 'long', usd: '1' }), call(3, 'close', { id: '7' }),
  ]);
  const tools = a.get(1).result.tools;
  assert.ok(tools.find((t: any) => t.name === 'close').annotations.destructiveHint);
  assert.deepEqual(envelope(a.get(2)).data, { what: 'open', signature: 'signature-open', seqs: ['7'] });
  assert.deepEqual(envelope(a.get(3)).data, { id: '7', signature: 'signature-close' });
});

test('--paper wins over a session key: open and close stay paper-only', async () => {
  const a = await talk(await ctxWith({ SESSION_KEYPAIR_PATH: session.path, OWNER: owner.key.publicKey.toBase58() }), 'paper', [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' }, call(2, 'open', { market: 'BTC', side: 'long', usd: '1', target: 2, paper: false }),
  ]);
  assert.match(a.get(1).result.tools.find((t: any) => t.name === 'open').description, /Paper only/);
  assert.equal(envelope(a.get(2)).data.paper, true);
});

test('--dry-run wins over a session key: open and close only simulate, whatever the agent asks', async () => {
  const calls: string[] = [];
  const ctx = await ctxWith({ SESSION_KEYPAIR_PATH: session.path, OWNER: owner.key.publicKey.toBase58() });
  const connect = ctx.connect!;
  ctx.connect = async (cfg, game, signer) => ({ ...(await connect(cfg, game, signer, null, NO_SEND)), ...fakeHandles(cfg, game, signer, fakeRpc(accounts), calls) });
  const a = await talk(ctx, 'dry-run', [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    call(2, 'open', { market: 'BTC', side: 'long', usd: '1', dry_run: false, paper: true }), call(3, 'open', { market: 'BTC', side: 'long', usd: '1', minute: true }), call(4, 'close', { id: '7' }),
  ]);
  for (const t of a.get(1).result.tools.filter((x: any) => ['open', 'close'].includes(x.name))) assert.match(t.description, /Dry run only/);
  for (const id of [2, 3, 4]) assert.deepEqual([envelope(a.get(id)).data.dryRun, envelope(a.get(id)).data.simulated], [true, true]);
  assert.deepEqual(calls.filter((c) => /^(open|close|round)/.test(c)), [], 'nothing reached a send');
});

const LIVE = { SESSION_KEYPAIR_PATH: session.path, OWNER: owner.key.publicKey.toBase58() };
const OPEN = { market: 'BTC', side: 'long', usd: '1' };

test('every tool states what it may do: only a live open or close can send, and an open is written down', async () => {
  const given: Record<string, unknown> = { open: OPEN, close: { id: '7' }, preview: OPEN };
  for (const mode of ['live', 'paper', 'dry-run'] as const) {
    const ctx = await ctxWith(LIVE);
    const tools = (await talk(ctx, mode, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).get(1).result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    for (const t of tools) {
      const seen: SendFacts[] = [];
      const connect = ctx.connect!;
      ctx.connect = async (cfg, game, signer, referrer, facts) => { seen.push(facts); return connect(cfg, game, signer, referrer, facts); };
      await talk(ctx, mode, [call(2, t.name, (given[t.name] ?? {}) as Record<string, unknown>)]);
      ctx.connect = connect;
      const trades = mode === 'live' && ['open', 'close'].includes(t.name); // a new tool that sends must be added here by hand
      for (const f of seen) assert.deepEqual([f.canSend, f.notes !== null, f.turn !== null && trades], [trades, trades, trades], `${mode} ${t.name}`);
      assert.ok(seen.length > 0 || t.name === 'markets' || t.name === 'session_status', t.name);
    }
  }
});

test('a wrong type, an unknown name or a missing argument is refused before anything runs', async () => {
  const ctx = await ctxWith(LIVE);
  let connected = 0;
  const connect = ctx.connect!;
  ctx.connect = (...a) => { connected += 1; return connect(...a); };
  const wrong: unknown[] = [{ ...OPEN, dry_run: 'true' }, { ...OPEN, dryRun: true }, { ...OPEN, paper: 1 }, { ...OPEN, usd: 1 }, { ...OPEN, side: 'up' }, { ...OPEN, target: '2' }, { ...OPEN, __proto__x: 1 }, { market: 'BTC', side: 'long' }, [OPEN], 'x'];
  const a = await talk(ctx, 'live', wrong.map((args, i) => call(i, 'open', args as Record<string, unknown>)));
  wrong.forEach((args, i) => assert.deepEqual([envelope(a.get(i)).ok, envelope(a.get(i)).error.code], [false, 'BAD_ARGUMENT'], JSON.stringify(args)));
  assert.equal(connected, 0);
});

/** A live server whose opens go through the real `transact`; `stall` holds the first simulation. */
async function slowServer(answerMs?: number) {
  const ctx = await ctxWith(LIVE);
  const x = { sent: 0, sims: 0, running: 0, most: 0, release: () => {} };
  const held = new Promise<void>((r) => (x.release = r));
  const rpc = fakeRpc(accounts);
  const simulate = rpc.conn.simulateTransaction.bind(rpc.conn) as (...a: unknown[]) => Promise<unknown>;
  Object.assign(rpc.conn as object, {
    simulateTransaction: async (...a: unknown[]) => { if (++x.sims === 1) await held; return simulate(...a); },
    sendRawTransaction: async () => { x.sent += 1; return 'ok'; },
    getSignatureStatuses: async () => ({ context: { slot: 500 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }),
    getEpochInfo: async () => ({ blockHeight: 50, absoluteSlot: 500 }),
  });
  ctx.connect = async (cfg, game, signer, _r, facts) => {
    const h = fakeHandles(cfg, game, signer, rpc, [], facts);
    h.knockout.open = async () => {
      x.most = Math.max(x.most, ++x.running);
      try {
        return { seqs: [7n], signature: (await transact(h.sender, bundle(), true)).signature! };
      } finally { x.running -= 1; }
    };
    return h;
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const out: string[] = [];
  output.on('data', (d) => out.push(...String(d).trim().split('\n')));
  const done = serve(ctx, { mode: 'live', input, output, answerMs });
  const write = (m: unknown) => input.write(`${JSON.stringify(m)}\n`);
  const until = async (f: () => boolean) => {
    for (let i = 0; !f(); i++) {
      assert.ok(i < 1000, 'waited 5 s for nothing');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { x, write, until, out, leave: () => input.end(), end: async () => { input.end(); await done; return new Map(out.map((l) => JSON.parse(l) as any).map((a) => [a.id, a])); } };
}

test('a client that gives up on an open and asks again gets one position', async () => {
  const s = await slowServer();
  s.write(call(1, 'open', OPEN));
  await s.until(() => s.x.sims === 1);
  s.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  s.write(call(2, 'open', OPEN));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.x.sims, 1, 'the second waits for the first to end');
  s.x.release();
  await s.until(() => s.x.sent > 0);
  const a = await s.end();
  assert.deepEqual([s.x.sent, s.x.most, a.has(1)], [1, 1, false]);
});

test('opens run one after the other, and one queued behind them is dropped when cancelled', async () => {
  const s = await slowServer();
  for (const id of [1, 2, 3]) s.write(call(id, 'open', OPEN));
  await s.until(() => s.x.sims === 1);
  s.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  await new Promise((r) => setTimeout(r, 20));
  s.x.release();
  await s.until(() => s.x.sims === 2);
  const a = await s.end();
  assert.equal(s.x.most, 1);
  assert.deepEqual([s.x.sent, a.has(2)], [2, false]);
  assert.equal(envelope(a.get(3)).ok, true);
});

test('an endpoint that hangs: every call is answered in time, and nothing is sent later', async () => {
  const s = await slowServer(100);
  s.write(call(1, 'open', OPEN));
  await s.until(() => s.x.sims === 1);
  s.write(call(2, 'open', OPEN));
  s.write(call(3, 'positions'));
  await s.until(() => s.out.length === 3);
  s.x.release();
  const a = await s.end();
  for (const id of [1, 2]) assert.deepEqual([envelope(a.get(id)).error.code, envelope(a.get(id)).error.retryable], ['TOO_LATE', true]);
  assert.equal(envelope(a.get(3)).ok, true);
  assert.equal(s.x.sent, 0);
});

test('a clock set back after the late answer sends nothing', async () => {
  const s = await slowServer(50);
  const real = Date.now;
  try {
    s.write(call(1, 'open', OPEN));
    await s.until(() => s.x.sims === 1);
    await s.until(() => s.out.length === 1);
    Date.now = () => real() - 3_600_000;
    s.x.release();
    const a = await s.end();
    assert.equal(envelope(a.get(1)).error.code, 'TOO_LATE');
    assert.equal(s.x.sent, 0);
  } finally { Date.now = real; }
});

test('a paper open that is answered late is not kept', async () => {
  const ctx = await ctxWith(LIVE);
  let asked = 0;
  ctx.prices = { markets: ['BTC'], ticks: async function* () {}, latest: async (market) => { if (++asked === 2) await new Promise((r) => setTimeout(r, 1300)); return { market, price: 100, time: Date.now() }; } };
  const input = new PassThrough();
  let out = '';
  const output = new PassThrough();
  output.on('data', (d) => (out += d));
  const done = serve(ctx, { mode: 'paper', input, output, answerMs: 50 });
  input.write(`${JSON.stringify(call(1, 'open', OPEN))}\n`);
  for (let i = 0; out === ''; i++) { assert.ok(i < 1000); await new Promise((r) => setTimeout(r, 5)); }
  await new Promise((r) => setTimeout(r, 500));
  input.end();
  await done;
  assert.equal(envelope(JSON.parse(out)).error.code, 'TOO_LATE');
  assert.deepEqual(envelope((await talk(ctx, 'paper', [call(2, 'positions')])).get(2)).data.positions, []);
});

test('an open not sent yet stays unsent when the client closes its end', async () => {
  const s = await slowServer();
  s.write(call(1, 'open', OPEN));
  await s.until(() => s.x.sims === 1);
  s.leave();
  await new Promise((r) => setTimeout(r, 30));
  s.x.release();
  await s.end();
  assert.equal(s.x.sent, 0);
});

test('a call without an id, with a used id or with a strange one does not run; a message that is no object is refused', async () => {
  const s = await slowServer();
  const bare = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'open', arguments: OPEN } };
  s.write(bare);
  for (const m of [null, 5, [call(8, 'open', OPEN)], { ...bare, id: null }, { ...bare, id: {} }]) s.write(m);
  await s.until(() => s.out.length === 5);
  assert.equal(s.x.sims, 0);
  for (const l of s.out) assert.equal(JSON.parse(l).error.code, -32600);
  s.write(call(1, 'open', OPEN));
  await s.until(() => s.x.sims === 1);
  s.write(call(1, 'open', OPEN));
  await s.until(() => s.out.length === 6);
  assert.match(JSON.parse(s.out[5]!).error.message, /still running/);
  s.x.release();
  await s.until(() => s.out.length === 7);
  await s.end();
  assert.deepEqual([s.x.sent, s.x.sims], [0, 1], 'the refusal may be read as the answer to the first');
});

test('a server whose first call met a dead endpoint recovers', async () => {
  const real = globalThis.fetch;
  let hits = 0;
  globalThis.fetch = (async () => { hits += 1; return new Response('{"jsonrpc":"2.0","id":"1","error":{"code":-32000,"message":"down"}}', { status: 200 }); }) as typeof fetch;
  try {
    const ctx = await makeCtx({ RPC_URL: 'https://rpc.example.com', STATE_DIR: tempDir('state-'), DAILY_LOSS_USDC: '5', OWNER: LIVE.OWNER }, true);
    for (let i = 0; i < 2; i++) {
      const before = hits;
      await talk(ctx, 'live', [call(1, 'positions')]);
      assert.ok(hits > before, `call ${i + 1} reached the endpoint`);
    }
  } finally { globalThis.fetch = real; }
});

test('the real server process writes nothing but JSON-RPC on stdout', async () => {
  const child = spawn(process.execPath, ['src/cli.ts', 'mcp'], { env: { PATH: process.env.PATH, STATE_DIR: tempDir('mcp-run-') } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  for (const m of [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, call(3, 'markets')]) {
    child.stdin.write(`${JSON.stringify(m)}\n`);
  }
  child.stdin.end();
  assert.equal(await new Promise((r) => child.on('close', r)), 0);
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id).sort(), [1, 2, 3]);
  // No RPC_URL: the tool says so in the envelope, and the server stays up.
  assert.match(envelope(lines.find((l) => l.id === 3)).error.message, /RPC_URL is required/);
});
