// A local MCP server on stdio: the CLI's commands as tools, each answering with the same envelope.
// Read tools always. `open` and `close` only when a session key is configured (they then trade with
// it, never with the owner's key), or with `wheelman mcp --paper` (they then trade on paper only) or
// `wheelman mcp --dry-run` (they then only simulate on mainnet).
import { createInterface } from 'node:readline';
import * as cmd from './commands.ts';
import { MARKETS, parseConfig } from './config.ts';
import { Refusal, envelopeOf, toJson, type Envelope } from './errors.ts';
import { redact } from './journal.ts';
import { maySend, type Turn } from './opens.ts';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const order = {
  market: { type: 'string', enum: MARKETS, description: 'the market' },
  side: { type: 'string', enum: ['long', 'short'] },
  usd: { type: 'string', description: 'what leaves the wallet, in USDC, like "1.50"' },
  target: { type: 'number', description: 'take-profit as a multiple of the stake (2 or more); omit for none' },
  timer: { type: 'number', description: 'the position timer in seconds (26 or more); omit for none' },
  minute: { type: 'boolean', description: 'a Minute round instead of a Knockout position' },
};
const modes = {
  paper: { type: 'boolean', description: 'simulated fills; sends nothing' },
  dry_run: { type: 'boolean', description: 'build and simulate on mainnet; sends nothing' },
};

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint: boolean };
  /** It opens a position: such calls run one after the other, limits check to answer, and never after their caller is gone. */
  opens: boolean;
  run: (ctx: cmd.Ctx, a: Record<string, unknown>, turn: Turn) => Promise<unknown>;
}

/** An MCP client stops waiting for a tool after about a minute, and the agent then asks again: answer before that. */
export const ANSWER_MS = 45_000;

/**
 * The arguments against the tool's own schema. A flag with the wrong type or name must not pass as "not given": `dry_run: "true"`
 * would then trade.
 */
function checked(tool: Tool, raw: unknown): Record<string, unknown> {
  const bad = (why: string) => new Refusal('config', 'BAD_ARGUMENT', why);
  const a = raw ?? {};
  if (typeof a !== 'object' || Array.isArray(a)) throw bad('the arguments must be an object');
  const known = tool.inputSchema.properties as Record<string, { type: string; enum?: readonly string[] }>;
  for (const [k, v] of Object.entries(a)) {
    const p = Object.hasOwn(known, k) ? known[k] : undefined;
    if (p === undefined) throw bad(`there is no argument ${k}; it takes ${Object.keys(known).join(', ') || 'none'}`);
    if (typeof v !== p.type || (typeof v === 'number' && !Number.isFinite(v))) throw bad(`${k} must be a ${p.type}`);
    if (p.enum !== undefined && !p.enum.includes(v as string)) throw bad(k === 'side' ? 'side must be long or short' : `${k} must be one of ${p.enum.join(', ')}`);
  }
  for (const k of tool.inputSchema.required ?? []) if (!Object.hasOwn(a, k)) throw bad(`${k} is required`);
  return a as Record<string, unknown>;
}

const args = (a: Record<string, unknown>, turn: Turn): cmd.Args => ({
  market: a.market as string | undefined, side: a.side as string | undefined, usd: a.usd === undefined ? undefined : String(a.usd),
  target: a.target as number | undefined, timer: a.timer as number | undefined, minute: a.minute === true, id: a.id === undefined ? undefined : String(a.id),
  paper: a.paper === true, dryRun: a.dry_run === true, turn,
});

const READ: Tool[] = [
  { name: 'markets', description: 'Every market: open or not and why, stake bounds, leverage, fees, room left on each side.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, openWorldHint: true }, opens: false, run: (ctx) => cmd.markets(ctx) },
  { name: 'preview', description: 'What an open costs and what it pays at its target and at its barrier, after every fee. Sends nothing.',
    inputSchema: { type: 'object', properties: order, required: ['market', 'side', 'usd'] }, annotations: { readOnlyHint: true, openWorldHint: true },
    opens: false, run: (ctx, a, turn) => cmd.preview(ctx, args(a, turn)) },
  { name: 'positions', description: 'The wallet\'s open positions and Minute rounds, its balances and today\'s result (the paper account with paper: true, and always on a --paper server).',
    inputSchema: { type: 'object', properties: { paper: modes.paper } }, annotations: { readOnlyHint: true, openWorldHint: true },
    opens: false, run: (ctx, a, turn) => cmd.positions(ctx, args(a, turn)) },
  { name: 'session_status', description: 'Where the session key stands: active, expired or ended, what it may still spend, when it expires.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, openWorldHint: true }, opens: false, run: (ctx) => cmd.sessionStatusCommand(ctx) },
];

/** What every tool call of a server does, fixed when it starts. */
export type Mode = 'live' | 'paper' | 'dry-run';

const NOTE: Record<Mode, string> = {
  live: ' Signed with the session key, inside its allowance and expiry, after the risk limits.',
  paper: ' Paper only: simulated fills, nothing is sent.',
  'dry-run': ' Dry run only: built and simulated on mainnet, nothing is sent.',
};

const trading = (mode: Mode): Tool[] => {
  const note = NOTE[mode];
  return [
    { name: 'open', description: `Open a Knockout position (or a Minute round with minute: true).${note}`,
      inputSchema: { type: 'object', properties: { ...order, ...modes }, required: ['market', 'side', 'usd'] },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }, opens: true, run: (ctx, a, turn) => cmd.open(ctx, args(a, turn)) },
    { name: 'close', description: `Ask the venue to close a Knockout position by its id.${note}`,
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'the position id (its seq)' }, market: order.market, ...modes }, required: ['id'] },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, opens: false, run: (ctx, a, turn) => cmd.close(ctx, args(a, turn)) },
  ];
};

/**
 * A `--paper` or `--dry-run` server runs every tool in that mode, whatever the caller passes. It is forced here, for the whole
 * list, so `positions` shows what a paper `open` did, and a tool added later cannot send.
 */
const FORCED = { paper: { paper: true, dry_run: false }, 'dry-run': { paper: false, dry_run: true } };
const forced = (tools: Tool[], mode: keyof typeof FORCED): Tool[] => tools.map((t) => ({ ...t, run: (ctx, a, turn) => t.run(ctx, { ...a, ...FORCED[mode] }, turn) }));

/** The tools this server offers: trading tools only with a session key, on paper or in a dry run. `--paper` and `--dry-run` win over a session key. */
function toolsFor(ctx: cmd.Ctx, mode: Mode): Tool[] {
  if (mode !== 'live') return forced([...READ, ...trading(mode)], mode);
  let session = false;
  try {
    session = parseConfig(ctx.env, {}, ctx.strategies).session !== null;
  } catch {
    // a bad configuration still serves the read tools, which then say what is wrong
  }
  return session ? [...READ, ...trading('live')] : READ;
}

export async function serve(ctx: cmd.Ctx, o: { mode: Mode; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream }): Promise<void> {
  const output = o.output ?? process.stdout;
  const tools = toolsFor(ctx, o.mode);
  const send = (message: unknown) => output.write(`${redact(toJson(message))}\n`);
  const lines = createInterface({ input: o.input ?? process.stdin, crlfDelay: Infinity });
  const pending: Promise<void>[] = [];
  const turns = new Map<string | number, Turn>();
  let lastOpen: Promise<unknown> = Promise.resolve();

  const run = (tool: Tool, raw: unknown, turn: Turn): Promise<unknown> => {
    const a = checked(tool, raw);
    if (!tool.opens) return tool.run(ctx, a, turn);
    const open = async () => {
      if (!maySend(turn)) throw new Refusal('send', 'TOO_LATE', 'the caller stopped waiting, so nothing was sent', true, 0);
      return tool.run(ctx, a, turn);
    };
    const mine = lastOpen.then(open, open);
    lastOpen = mine;
    return mine;
  };

  const answer = async (m: { id?: string | number; method?: string; params?: Record<string, unknown> }) => {
    const reply = (result: unknown) => send({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code: number, message: string) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'initialize': {
        const asked = String(m.params?.protocolVersion ?? '');
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} },
          serverInfo: { name: 'wheelman', version: '1.0.0' },
          instructions: 'Wheelman trades on Rekt Knockout and Minute. Every tool answers with {ok, data} or {ok: false, error: {category, code, message, retryable}}. Retry only when retryable is true.',
        });
      }
      case 'notifications/cancelled': {
        const turn = turns.get(m.params?.requestId as string | number);
        if (turn !== undefined) turn.state = 'cancelled';
        return;
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools.map(({ run: _run, opens: _opens, ...t }) => ({ ...t, inputSchema: { ...t.inputSchema, additionalProperties: false } })) });
      case 'tools/call': {
        const tool = tools.find((t) => t.name === m.params?.name);
        if (tool === undefined) return fail(-32602, `unknown tool ${String(m.params?.name)}`);
        let out: Envelope;
        const turn: Turn = { deadline: Date.now() + ANSWER_MS, state: 'waiting' };
        if (m.id !== undefined) turns.set(m.id, turn);
        try {
          out = { ok: true, data: await run(tool, m.params?.arguments, turn) };
        } catch (e) {
          out = envelopeOf(e instanceof Error || e instanceof Refusal ? e : new Error(String(e)));
        }
        if (m.id !== undefined) turns.delete(m.id);
        if (turn.state === 'cancelled') return; // the client asked for no answer
        return reply({ content: [{ type: 'text', text: toJson(out) }], isError: !out.ok });
      }
      default:
        if (m.id !== undefined) return fail(-32601, `unknown method ${String(m.method)}`);
    }
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    let m: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      m = JSON.parse(line) as typeof m;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      continue;
    }
    // A notification (no id) gets no answer; requests are answered as they finish.
    pending.push(answer(m).then(() => undefined));
  }
  // The client closed its end: it may never read what is still running, so those opens keep their note.
  for (const t of turns.values()) if (t.state === 'waiting') t.state = 'left';
  await Promise.all(pending);
}
