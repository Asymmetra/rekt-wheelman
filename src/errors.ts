// One error type for every refusal, and the one JSON envelope the CLI and the MCP server print.
//   { ok: true, data }   or   { ok: false, error: { category, code, message, retryable } }
// `retryable` is true only where sending the same request again cannot open a second position.

export type Category = 'config' | 'venue' | 'risk' | 'rpc' | 'send' | 'session' | 'paper' | 'internal';

export class Refusal extends Error {
  readonly category: Category;
  readonly code: string;
  readonly retryable: boolean;
  /** How long a loop waits before it tries again, in ms. */
  readonly waitMs: number;
  constructor(category: Category, code: string, message: string, retryable = false, waitMs = retryable ? 30_000 : 600_000) {
    super(message);
    this.category = category;
    this.code = code;
    this.retryable = retryable;
    this.waitMs = waitMs;
  }
}

/**
 * Plain words for venue refusals a person meets in ordinary use, keyed by the SDK's error name. They replace the
 * catalogue's operator-facing `fix` text; the name and the code stay in the message so a report can quote them.
 */
export const PLAIN_VENUE: Record<string, string> = {
  ClassicTermsUnavailable:
    'this market cannot take a Minute round right now: its round terms are not set on the venue. Your stake did not move. Use another market, or try again later.',
  SideCoverCapReached:
    'this side of the market is full for the size of the pool right now. Your stake did not move; the stake of an order that was already placed comes back when the order times out. Take the other side, use a smaller stake or a nearer target, or try again later.',
};

export type Envelope = { ok: true; data: unknown } | { ok: false; error: { category: Category; code: string; message: string; retryable: boolean } };

export function envelopeOf(e: unknown): Envelope {
  if (e instanceof Refusal) return { ok: false, error: { category: e.category, code: e.code, message: e.message, retryable: e.retryable } };
  return { ok: false, error: { category: 'internal', code: 'UNEXPECTED', message: e instanceof Error ? e.message : String(e), retryable: false } };
}

/** JSON with bigint as decimal text. */
export const toJson = (value: unknown, indent?: number): string =>
  JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), indent);
