// RPC for any provider. The rules: stream first and poll last; read only the bot's own accounts;
// one rate limit and one backoff per endpoint; `confirmed` on every call; send with
// maxRetries 0 and one bounded rebroadcast; never log a key.
import {
  ComputeBudgetProgram, Connection, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction,
  type AddressLookupTableAccount, type Keypair, type TransactionInstruction,
} from '@solana/web3.js';
import {
  MINUTE_PROGRAM_ID, PACKET_LIMIT_BYTES, PROGRAM_ID, confirmSignature, connectionSignatureReader, encodeBase58, errorForCode, errorReadings, minuteErrorForCode,
  programErrorCode,
  type Confirmation,
} from '@rekt-trading/1000x';
import type { Config } from './config.ts';
import { PLAIN_VENUE, Refusal } from './errors.ts';
import { hostOf, log, redact } from './journal.ts';

/** The Clock sysvar: slot and unix time in the same read as the accounts. */
export const CLOCK = new PublicKey('SysvarC1ock11111111111111111111111111111111');

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const ATTEMPTS = 5;

/**
 * An endpoint that failed 5 times. Retryable: every READ is. A failed send is not proof that nothing was sent (the endpoint
 * can take the bytes and lose the answer), so `sendAndConfirm` never lets this out once a transaction is signed for sending.
 */
export class RpcExhausted extends Refusal {
  constructor(message: string) {
    super('rpc', 'RPC_UNAVAILABLE', message, true, 60_000);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait 1 s, doubling to 30 s, with 25 % jitter either way. */
export const backoffMs = (attempt: number, rand: () => number = Math.random): number =>
  Math.min(30_000, 1000 * 2 ** attempt) * (0.75 + rand() * 0.5);

/** A token bucket: at most `perSecond` requests a second, shared by every caller of one endpoint. */
function bucket(perSecond: number): () => Promise<void> {
  let tokens = perSecond;
  let last = Date.now();
  return async function take() {
    for (;;) {
      const now = Date.now();
      tokens = Math.min(perSecond, tokens + ((now - last) / 1000) * perSecond);
      last = now;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(((1 - tokens) / perSecond) * 1000);
    }
  };
}

/**
 * A fetch for one endpoint, with its standby. HTTP 429, a 5xx, JSON-RPC -32005 or a network error
 * waits and tries again, 5 times, then the standby takes over for 60 s; then the bot stops loudly.
 * The primary and the standby are never used at the same time.
 */
export function gatedFetch(primary: string, standby: string | null, perSecond: number, fetcher: typeof fetch = fetch, pause = sleep) {
  const take = bucket(perSecond);
  let primaryDownUntil = 0;
  return async (_input: unknown, init?: RequestInit): Promise<Response> => {
    const urls = standby !== null && Date.now() < primaryDownUntil ? [standby] : [primary, ...(standby === null ? [] : [standby])];
    let problem = '';
    for (const url of urls) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        await take();
        try {
          const res = await fetcher(url, init);
          const body = await res.text();
          if (res.status !== 429 && res.status < 500 && !/"code"\s*:\s*-32005/.test(body)) {
            return new Response(body, { status: res.status, headers: { 'content-type': 'application/json' } });
          }
          problem = `HTTP ${res.status}`;
        } catch (e) {
          problem = (e as Error).message;
        }
        if (attempt < ATTEMPTS - 1) await pause(backoffMs(attempt));
      }
      if (url === primary && standby !== null) {
        primaryDownUntil = Date.now() + 60_000;
        log('rpc-standby', { from: hostOf(primary), to: hostOf(standby) });
      }
    }
    throw new RpcExhausted(redact(`${urls.map(hostOf).join(' and ')} failed ${ATTEMPTS} times: ${problem}`));
  };
}

export interface Rpc {
  conn: Connection;
  send: Connection;
  /** A raw JSON-RPC call through the same gate (for provider methods web3.js does not have). */
  call(method: string, params: unknown[]): Promise<unknown>;
  host: string;
}

export function makeRpc(cfg: Pick<Config, 'rpcUrl' | 'fallbackUrl' | 'sendUrl' | 'maxRps'>): Rpc {
  const reads = gatedFetch(cfg.rpcUrl, cfg.fallbackUrl, cfg.maxRps);
  // Sends have their own gate, so reads never delay a send.
  const sends = cfg.sendUrl === cfg.rpcUrl ? gatedFetch(cfg.rpcUrl, cfg.fallbackUrl, cfg.maxRps) : gatedFetch(cfg.sendUrl, null, cfg.maxRps);
  const conn = new Connection(cfg.rpcUrl, { commitment: 'confirmed', fetch: reads as typeof fetch, disableRetryOnRateLimit: true });
  const send = new Connection(cfg.sendUrl, { commitment: 'confirmed', fetch: sends as typeof fetch, disableRetryOnRateLimit: true });
  return {
    conn,
    send,
    host: hostOf(cfg.rpcUrl),
    async call(method, params) {
      const res = await reads(cfg.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
      if (body.error !== undefined) throw new Error(redact(`${method}: ${body.error.message ?? 'error'}`));
      return body.result;
    },
  };
}

/** Refuse to run against any cluster but mainnet. */
export async function checkCluster(rpc: Rpc): Promise<void> {
  const genesis = await rpc.conn.getGenesisHash();
  if (genesis !== MAINNET_GENESIS) throw new Refusal('config', 'NOT_MAINNET', `${rpc.host} is not a Solana mainnet endpoint (genesis ${genesis})`);
}

let feeCache: { at: number; key: string; fee: number } | null = null;

/** The priority fee in micro-lamports per compute unit, cached 10 s, never above `max`. */
async function priorityFee(rpc: Rpc, writable: PublicKey[], max: number): Promise<number> {
  const key = writable.map((k) => k.toBase58()).join();
  if (feeCache !== null && feeCache.key === key && Date.now() - feeCache.at < 10_000) return feeCache.fee;
  let fee: number;
  if (rpc.host.endsWith('helius-rpc.com')) {
    const r = (await rpc.call('getPriorityFeeEstimate', [{ accountKeys: writable.map((k) => k.toBase58()), options: { recommended: true } }])) as { priorityFeeEstimate?: number };
    fee = r.priorityFeeEstimate ?? 0;
  } else {
    const samples = (await rpc.conn.getRecentPrioritizationFees({ lockedWritableAccounts: writable })).map((s) => s.prioritizationFee).sort((a, b) => a - b);
    fee = samples.length === 0 ? 0 : samples[Math.floor(samples.length * 0.75)]!;
  }
  fee = Math.min(max, Math.ceil(fee));
  feeCache = { at: Date.now(), key, fee };
  return fee;
}

/**
 * Send signed bytes with maxRetries 0, send the same bytes again every 2 s, and stop when the
 * cluster confirms the signature or the blockhash expires (judged by getEpochInfo's block height).
 */
async function sendAndConfirm(rpc: Rpc, tx: VersionedTransaction, signature: string, lastValidBlockHeight: number, waitMs: number): Promise<Confirmation> {
  const bytes = tx.serialize();
  const options = { skipPreflight: true, maxRetries: 0 } as const;
  // A send that fails may still have arrived: only the chain says. Go on to ask it, and keep sending the same bytes.
  const first = rpc.send.sendRawTransaction(bytes, options).catch((e: unknown) => log('send-answer-lost', { signature, message: redact(e instanceof Error ? e.message : String(e)) }));
  let done = false;
  void (async () => {
    await first;
    while (!done) {
      await sleep(2000);
      if (!done) await rpc.send.sendRawTransaction(bytes, options).catch(() => undefined);
    }
  })();
  try {
    return await confirmSignature(connectionSignatureReader(rpc.conn), signature, lastValidBlockHeight, {
      waitMs,
      pollMs: 1000,
      heightAfterMs: 30_000,
      heightEveryMs: 5000,
    });
  } catch (e) {
    throw unconfirmed(signature, e instanceof Error ? ` (${redact(e.message)})` : '');
  } finally {
    done = true; // the loop above never rejects and sends nothing more: the answer does not wait for it
  }
}

const unconfirmed = (signature: string, why = '') =>
  new Refusal('send', 'UNCONFIRMED', `${signature} is not confirmed${why}: read your positions before you send again`, false, 60_000);

/** An open that was sent and whose end is not known yet. Kept outside the process, so a restart still knows it. */
export interface PendingOpen {
  signature: string;
  lastValidBlockHeight: number;
}
export interface PendingOpens {
  get(): PendingOpen | null;
  set(p: PendingOpen | null): void;
}

/**
 * Before another open: what became of the last one whose answer was lost? Landed: say so once, and open nothing, because the
 * caller may be repeating it. Failed or expired: it can never open anything, go on. Not known: refuse.
 */
async function settlePending(rpc: Rpc, pending: PendingOpens): Promise<void> {
  const p = pending.get();
  if (p === null) return;
  // The height first: a signature absent AFTER its last valid block has passed can never land.
  let height: number;
  let status;
  try {
    height = (await rpc.conn.getEpochInfo('confirmed')).blockHeight ?? 0;
    status = (await rpc.conn.getSignatureStatuses([p.signature], { searchTransactionHistory: true })).value[0] ?? null;
  } catch (e) {
    throw unconfirmed(p.signature, ` (an earlier open; ${redact(e instanceof Error ? e.message : String(e))})`);
  }
  if (status === null && height <= p.lastValidBlockHeight) throw unconfirmed(p.signature, ' (an earlier open)');
  if (status !== null && status.err === null) {
    if (status.confirmationStatus === 'processed') throw unconfirmed(p.signature, ' (an earlier open)');
    pending.set(null);
    throw new Refusal('send', 'EARLIER_OPEN_LANDED', `an earlier open, ${p.signature}, landed after its answer was lost. Nothing was sent now. Read your positions; open again only if you want one more`, false, 5_000);
  }
  pending.set(null);
}

/** Who pays and signs a transaction, and what it may spend on fees. */
export interface Sender {
  rpc: Rpc;
  /** The fee payer: the owner, or a session key that signs and pays. */
  payer: PublicKey;
  /** null in a dry run with no key: the simulation then skips the signature check. */
  signer: Keypair | null;
  /** Other keys that sign the same transaction (a session key returning its fuel). */
  cosigners?: Keypair[];
  maxPriorityFee: number;
  tip: { lamports: number; account: PublicKey } | null;
  /** Where an open is written down before it is sent, until its end is known. */
  pending?: PendingOpens;
  /** How long to wait for a confirmation, in ms (150 s). An agent's client gives up sooner than that. */
  waitMs?: number;
}

/** Instructions and the compute units they need. */
export interface Bundle {
  instructions: TransactionInstruction[];
  computeUnits: number;
  lookupTables?: AddressLookupTableAccount[];
  /** It opens a position or a round: never sent while an earlier open is unresolved. */
  opens?: boolean;
}

export interface Sent {
  signature: string | null;
  units: number;
  bytes: number;
  logs: string[];
}

const blockhashes = new WeakMap<Rpc, { at: number; blockhash: string; lastValidBlockHeight: number }>();
const WAIT: Record<string, number> = { immediately: 5_000, 'after-state-changes': 30_000, 'after-governance': 600_000, never: 600_000 };

/**
 * The one path every transaction takes: the compute budget, the priority fee, an optional tip,
 * the size check, a simulation, and (when `send`) one send with a bounded rebroadcast, confirmed
 * by the cluster. A refusal at any step throws a Refusal; nothing is sent after a failed simulation.
 */
export async function transact(s: Sender, bundle: Bundle, send: boolean): Promise<Sent> {
  const pending = send && bundle.opens === true ? s.pending : undefined;
  if (pending !== undefined) await settlePending(s.rpc, pending);
  const writable = [...new Set(bundle.instructions.flatMap((x) => x.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())))];
  const fee = await priorityFee(s.rpc, writable.map((k) => new PublicKey(k)), s.maxPriorityFee);
  const list = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: bundle.computeUnits }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }),
    ...bundle.instructions,
  ];
  if (s.tip !== null && s.tip.lamports > 0) list.push(SystemProgram.transfer({ fromPubkey: s.payer, toPubkey: s.tip.account, lamports: s.tip.lamports }));
  let hash = blockhashes.get(s.rpc);
  if (hash === undefined || Date.now() - hash.at > 5_000) {
    hash = { at: Date.now(), ...(await s.rpc.conn.getLatestBlockhash('confirmed')) };
    blockhashes.set(s.rpc, hash);
  }
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: s.payer, recentBlockhash: hash.blockhash, instructions: list }).compileToV0Message(bundle.lookupTables ?? []));
  if (s.signer !== null) tx.sign([s.signer, ...(s.cosigners ?? [])]);
  const bytes = tx.serialize().length;
  if (bytes > PACKET_LIMIT_BYTES) throw new Refusal('send', 'TOO_LARGE', `the transaction is ${bytes} bytes; the limit is ${PACKET_LIMIT_BYTES}`);

  // Simulate first, always. Without a key (a dry run), skip the signature check.
  const sim = await s.rpc.conn.simulateTransaction(tx, { commitment: 'confirmed', sigVerify: s.signer !== null, replaceRecentBlockhash: s.signer === null });
  const programs = list.map((x) => x.programId.toBase58());
  if (sim.value.err !== null) throw refusalOf(sim.value.err, sim.value.logs ?? [], programs);
  const units = sim.value.unitsConsumed ?? 0;
  if (!send) return { signature: null, units, bytes, logs: sim.value.logs ?? [] };
  if (s.signer === null) throw new Refusal('config', 'NO_SIGNER', 'there is no key to sign with');

  const signature = encodeBase58(tx.signatures[0]!); // known before the send
  // Another open of this wallet may have been written down while this one was built: one at a time.
  const other = pending?.get() ?? null;
  if (other !== null) throw unconfirmed(other.signature, ' (an earlier open)');
  pending?.set({ signature, lastValidBlockHeight: hash.lastValidBlockHeight });
  blockhashes.delete(s.rpc);
  const out = await sendAndConfirm(s.rpc, tx, signature, hash.lastValidBlockHeight, s.waitMs ?? 150_000);
  if (out.confirmation === 'expired' || out.confirmation === 'confirmed') pending?.set(null);
  // An expired blockhash with no landing can never land: a resend is safe. An unknown is not.
  if (out.confirmation === 'expired') throw new Refusal('send', 'EXPIRED', `${signature} did not land before its blockhash expired`, true, 5_000);
  if (out.confirmation !== 'confirmed') throw unconfirmed(signature);
  if (out.err !== null) throw refusalOf(out.err, out.landed?.logMessages ?? [], programs);
  return { signature, units: out.landed?.computeUnits ?? units, bytes, logs: out.landed?.logMessages ?? [] };
}

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/**
 * The program that refused: the first `Program <id> failed: ...` line (the innermost frame). With no
 * such line, the top-level program of the instruction the error names (`programs[i]` is instruction i's).
 */
export function failedProgramOf(logs: string[], err?: unknown, programs: string[] = []): string | null {
  for (const l of logs) {
    const m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed: /.exec(l);
    if (m !== null) return m[1]!;
  }
  const at = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError?.[0];
  return typeof at === 'number' ? (programs[at] ?? null) : null;
}

/**
 * Name a failure with the catalogue OF THE PROGRAM THAT FAILED, never by the number alone. The venue,
 * Minute and the games programs reuse the same numbers for different errors (a Duel 6058-6060 is not
 * the venue's 6058-6060), so a code is read only against the program id in the logs.
 */
export function refusalOf(err: unknown, logs: string[], programs: string[] = []): Refusal {
  const code = programErrorCode(err);
  if (code === null) return new Refusal('venue', 'TRANSACTION_ERROR', JSON.stringify(err), false);
  const program = failedProgramOf(logs, err, programs);
  if (program === TOKEN_PROGRAM) {
    return new Refusal('venue', 'TOKEN_TRANSFER_FAILED', `the USDC transfer failed (token error ${code}): does the wallet hold the stake?`, true);
  }
  if (program === MINUTE_PROGRAM_ID) {
    const m = minuteErrorForCode(code);
    if (m === null) return new Refusal('venue', `MINUTE_ERROR_${code}`, `Minute refused with code ${code}, which this SDK does not know: update it`, false);
    // Minute's refusals carry no retry class; these three clear when the state changes.
    const later = ['OpensPaused', 'VenueOpensPaused', 'NoFreeRoundSlot'].includes(m.name);
    return new Refusal('venue', m.name, `Minute ${m.name} (${code}): ${m.msg ?? ''}`.trim(), later);
  }
  if (program === PROGRAM_ID) {
    const v = errorForCode(code);
    if (v === null) return new Refusal('venue', `ERROR_${code}`, `the venue refused with code ${code}, which this SDK does not know: update it`, false);
    const retryable = v.retryable === 'immediately' || v.retryable === 'after-state-changes';
    return new Refusal('venue', v.name, `${v.name} (${code}): ${PLAIN_VENUE[v.name] ?? v.fix}`, retryable, WAIT[v.retryable] ?? 60_000);
  }
  if (program !== null) {
    // Another program (a game, a token extension, a guard): its codes are its own. Name it; do not guess.
    return new Refusal('venue', `PROGRAM_ERROR_${code}`, `program ${program} refused with code ${code}`, false);
  }
  // Neither the logs nor the instruction name the program, so give every reading this SDK has.
  const readings = errorReadings(code);
  const text = readings.length === 0 ? `code ${code}` : readings.map((r) => `${r.program} ${r.name}`).join(' or ');
  return new Refusal('venue', `ERROR_${code}`, `the chain refused with ${text}; nothing names the program`, false);
}

/**
 * Wake the bot when one of its accounts changes: a websocket accountSubscribe, or a Yellowstone
 * gRPC stream when GRPC_URL is set. A hint only says "read now"; the bot then reads the accounts
 * over HTTP. After every (re)connect it reads once, because a stream has no replay.
 */
export async function watch(cfg: Config, accounts: PublicKey[], onHint: (why: string) => void, signal: AbortSignal): Promise<void> {
  if (cfg.grpcUrl !== null) return grpcWatch(cfg.grpcUrl, cfg.grpcToken, accounts, onHint, signal);
  let failures = 0;
  let current: WebSocket | null = null;
  signal.addEventListener('abort', () => current?.close(), { once: true });
  const open = () => {
    if (signal.aborted) return;
    const ws = new WebSocket(cfg.wsUrl);
    current = ws;
    ws.onopen = () => {
      accounts.forEach((a, i) => {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'accountSubscribe', params: [a.toBase58(), { encoding: 'base64', commitment: 'confirmed' }] }));
      });
    };
    let acked = 0;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; result?: unknown; error?: { message?: string } };
      if (m.method === 'accountNotification') onHint('account changed');
      else if (m.error !== undefined) log('stream-refused', { detail: redact(m.error.message ?? 'error') });
      else if (m.id !== undefined && ++acked === accounts.length) {
        failures = 0;
        onHint('stream subscribed');
      }
    };
    ws.onclose = () => {
      if (signal.aborted) return;
      log('stream-closed', { host: hostOf(cfg.wsUrl) });
      setTimeout(open, backoffMs(failures++));
    };
    ws.onerror = () => ws.close();
  };
  open();
}

async function grpcWatch(url: string, token: string | null, accounts: PublicKey[], onHint: (why: string) => void, signal: AbortSignal): Promise<void> {
  const name = '@triton-one/yellowstone-grpc';
  let mod: { default: new (u: string, t: string | undefined, o: undefined) => any; CommitmentLevel: { CONFIRMED: number } };
  try {
    mod = await import(name);
  } catch {
    throw new Error(`GRPC_URL needs the gRPC client: run npm install ${name}`);
  }
  let failures = 0;
  const open = async () => {
    if (signal.aborted) return;
    try {
      const client = new mod.default(url, token ?? undefined, undefined);
      await client.connect();
      const stream = await client.subscribe();
      signal.addEventListener('abort', () => stream.destroy(), { once: true });
      const retry = () => {
        if (signal.aborted) return;
        log('stream-closed', { host: hostOf(url) });
        setTimeout(open, backoffMs(failures++));
      };
      stream.on('error', () => stream.destroy());
      stream.on('close', retry);
      stream.on('data', (u: { account?: unknown }) => u.account !== undefined && onHint('account changed'));
      // The bot's own accounts only, never an empty filter (that would stream everything).
      const request = {
        accounts: { bot: { account: accounts.map((a) => a.toBase58()), owner: [], filters: [] } },
        slots: {}, transactions: {}, transactionsStatus: {}, blocks: {}, blocksMeta: {}, entry: {},
        accountsDataSlice: [], commitment: mod.CommitmentLevel.CONFIRMED,
      };
      stream.write(request, (err: unknown) => {
        if (err) return stream.destroy();
        failures = 0;
        onHint('stream subscribed');
      });
    } catch (e) {
      log('stream-refused', { host: hostOf(url), detail: redact((e as Error).message) });
      setTimeout(open, backoffMs(failures++));
    }
  };
  // Load the client now, so a missing package stops the bot at start.
  void open();
}
