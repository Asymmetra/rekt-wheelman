# Wheelman

Wheelman, the Rekt trading bot and CLI: a bot, a command line and a local MCP server for Rekt
Knockout and Minute. You run it on your own machine, with your own wallet and your own RPC endpoint.
It uses the Rekt SDK, `@rekt-trading/1000x` from npm, for both games, and it sends nothing the risk
limits have not allowed.

**Status: live on mainnet.** Install it from npm as `@rekt-trading/wheelman`, or run it from a clone of this repository.
`npm view @rekt-trading/wheelman version` prints the current release; [Changes](#changes) says what each one does.

- Documentation: <https://docs.rekt.money>
- Contact: support@asymmetra.xyz
- License: Apache-2.0 (see `LICENSE`)

## Start in two minutes

Node 22.18 or later.

```sh
npm install -g @rekt-trading/wheelman
```

Or run it from a clone: Node runs the TypeScript in `src/` directly there, with no build step. In a
clone, `npm link` puts `wheelman` on your path; without it, run `node src/cli.ts` in its place.

```sh
git clone https://github.com/Asymmetra/rekt-wheelman wheelman && cd wheelman
npm install && npm link
```

Then:

```sh
wheelman setup                           # wallet, RPC, strategy, risk limits; writes .env (mode 600)
wheelman markets                         # every market, its stake bounds and fees
wheelman preview BTC long 1 --target 2   # what an open costs and pays, after every fee
wheelman open BTC long 1 --paper         # a paper position: simulated, nothing sent
wheelman run --paper                     # the bot on paper
wheelman run --dry-run                   # builds and simulates the real transactions; sends nothing
wheelman run                             # the bot, trading
```

The wallet needs SOL for fees and rent (0.01 SOL is enough to start) and USDC for stakes.

## The CLI

| command | what it does |
|---|---|
| `markets` | every market: open or not and why, stake bounds, leverage, fees, room left on a side |
| `preview <market> <long\|short> <usd>` | the stake, the barrier, and the payout at the target and at the barrier, after every fee |
| `open <market> <long\|short> <usd>` | one Knockout position (`--target`, `--timer`), or a Minute round (`--minute`) |
| `close <id>` | asks the venue to close a position; the venue's keepers complete it |
| `positions` | open positions, live rounds, balances, today's result |
| `run [strategy]` | the bot |
| `setup` | onboarding; `--yes` takes every answer from the environment |
| `session start\|status\|end` | a session key for an agent (below) |
| `mcp` | a stdio MCP server with the same commands as tools (below) |

- `--paper` on `open`, `close`, `positions` and `run`: simulated fills on a paper account in
  `.wheelman/paper.json`. Nothing is sent.
- `--dry-run` on `open`, `close`, `run` and `session`: builds the real transaction, simulates it on
  mainnet, prints its compute units and bytes, and sends nothing. With no key, set `OWNER`.
- `--referrer <wallet>` on `open` and `session start`: links the owner to that referrer in the same
  transaction, when the owner has no link yet (a link is for life; a later trade leaves it out). The
  owner's key signs the link, so a session key cannot carry it. The referrer's record is made when it
  is missing; a referrer wallet that does not exist on chain is refused (6393). See
  [Referrals](https://docs.rekt.money/referrals).
- `-o json` prints one line: `{"ok": true, "data": ...}` or
  `{"ok": false, "error": {"category", "code", "message", "retryable"}}`. `retryable` is true only
  where sending the same request again cannot open a second position. The exit code is 0 on ok, 1 on
  an error, 2 on a bad flag.
- A refusal's `code` is read against **the program that failed** (the first `failed` line of the logs, else the
  instruction the error names), never by its number alone: the venue, Minute and the games programs reuse the same
  numbers. A code of another program is `PROGRAM_ERROR_<n>`, with the program id in `message`.
- Two refusals a trader can meet, in plain words in `message`: `ClassicTermsUnavailable` (6394), a Minute round on a
  market whose round terms are not set on the venue (`retryable` is false: use another market or try later); and
  `SideCoverCapReached` (6395), a side of the market that is full for the size of the pool (`retryable` is true: take
  the other side, use a smaller stake or a nearer target, or try again later). A refused transaction moves no stake (it may cost the network
  fee), and the stake of an order already placed comes back when the order times out.

Every `open`, from the CLI, an agent or the bot, passes the same risk limits. Amounts in the output
are USDC with 6 decimals; ids are text.

## Agents

Users bring their own agent (Claude Code, Codex, Cursor, or any MCP client). Wheelman hosts no agent
and holds no model key.

- **Session keys.** `wheelman session start --allowance 20 --expires 24h` (signed by the owner,
  once) authorises a freshly generated key to trade for the owner's wallet: at most the allowance in USDC, until
  the expiry. It also creates the owner's book when there is none and sends the key 0.02 SOL for its
  own fees (`--fuel`). The key is written to `wallets/session-keypair.json` (mode 600) before the
  transaction is sent. The command prints the two settings the agent needs: `OWNER` and
  `SESSION_KEYPAIR_PATH`. `wheelman session end` (the owner) ends it, drops the allowance and
  returns the key's SOL. The owner's key never goes to the agent. For Minute rounds, the owner plays one round first.
- **MCP.** `wheelman mcp --env agent.env` serves `markets`, `preview`, `positions` and
  `session_status`. With a session key configured it adds `open` and `close`, signed by the
  session key; with `--paper` it adds them as paper-only, and `positions` shows the paper account;
  with `--dry-run` it adds them as simulations on mainnet. Those two servers send nothing at all, the collecting of
  payouts included. It never signs with the owner's key.

  | client | how to add it |
  |---|---|
  | Claude Code | `claude mcp add wheelman -- wheelman mcp --env /path/to/agent.env` |
  | Codex | in `~/.codex/config.toml`: `[mcp_servers.wheelman]`, `command = "wheelman"`, `args = ["mcp", "--env", "/path/to/agent.env"]` |
  | Cursor | in `.cursor/mcp.json`: `{"mcpServers": {"wheelman": {"command": "wheelman", "args": ["mcp", "--env", "/path/to/agent.env"]}}}` |

  From a clone without `npm link`, the command is `node /path/to/wheelman/src/cli.ts` in place of
  `wheelman`. Add `--paper` or `--dry-run` after `mcp` for a server that cannot send.

  `agent.env` holds `RPC_URL`, `OWNER`, `SESSION_KEYPAIR_PATH` and the risk limits, and no owner key.
- **Skill.** `skills/wheelman/SKILL.md` teaches an agent the CLI: copy the folder into your agent's
  skills folder.

## How it works

- **An open is an order.** The venue fills it at its own next price, after a short delay, or returns
  the whole stake. Wheelman needs prices only for a strategy's signal and for paper fills.
- **An open with a lost answer is settled before the next one.** Wheelman writes an open down before it sends it, in
  one file for each owner. If the answer is lost (`UNCONFIRMED`), the next open first asks the chain about that one:
  `EARLIER_OPEN_LANDED` means it landed and nothing was sent now, so read `positions` before another open.
  `PENDING_UNREADABLE` means the file is damaged: check `positions`, then delete the file that the message names.
  The file is in `STATE_DIR` when that is an absolute path, else in `~/.wheelman`. In a container, put it on a volume.
  Processes on different machines do not see each other's file, and two processes of one wallet can each read the
  open-position limit before the other's open lands: trade one wallet from one process.
- **The MCP server answers every call in about 45 s.** It runs opens one after the other. It does not send an open that
  was cancelled, that is past that time, or whose client closed the connection (`TOO_LATE`: that open was not sent). An
  argument with a wrong type or an unknown name is refused (`BAD_ARGUMENT`). A request that your RPC endpoint does not
  answer in 10 s counts as failed, and is tried again.
- **The limits count both games.** An open Minute round counts for a Knockout open, and the other way round.
- **The daily loss stop needs the whole day.** Before each live open, Wheelman reads today's results (UTC, both games) from
  the chain. If your RPC endpoint is behind, does not return a transaction of today, or keeps less than a day, the open is
  refused (`HISTORY_INCOMPLETE`) and `positions` shows `today` as null: not known, not zero. Closes do not need the history.
- **The venue closes positions.** A position ends at its barrier (the stake is gone), at its
  take-profit, at its timer, or after a close request. The venue's keepers send every close. A
  Minute round runs on Minute's clock and has no early close.
- **The chain is the state.** Positions, balances and today's settled results are read from the
  chain, so a restart or a fresh container is safe. `.wheelman/` holds the log, the paper account
  and a cache of settled transactions (they never change, so each is fetched once).
- **One loop.** Once a second the strategy reads the latest price and its own positions and returns
  intents. The risk guard checks each one. Each transaction is simulated first and sent only when it
  simulated clean. The result is read from the chain (the opened `seq`, the settlement).
- **One code path.** The CLI, the MCP server and the bot call the same functions. The venue layer
  (`src/client.ts`) has the shape of the SDK's Knockout client: `market`, `preview`, `open`,
  `positions`, `close`, `settlement`, `history`, `build`.

## Strategies

The bot runs one strategy. Pick one with `STRATEGY`, and set its parameters with `PARAM_<NAME>`. Every parameter has a default
and a bound, and the bot refuses a value outside the bound. The defaults are starting points, not
recommendations.

**`knockout-momentum`** (Knockout). Open in the direction of a move larger than trigger_bps over lookback_s.

| variable | default | bounds | meaning |
|---|---|---|---|
| `PARAM_STAKE_USDC` | 1 | 0.2 to 1000 | stake per position, in USDC |
| `PARAM_LOOKBACK_S` | 30 | 5 to 3600 | the window the move is measured over, in seconds |
| `PARAM_TRIGGER_BPS` | 5 | 1 to 1000 | the smallest move that opens a position, in basis points |
| `PARAM_TAKE_PROFIT_X` | 2 | 2 to 1000, or 0 | take-profit as a multiple of the stake, 0 for none |
| `PARAM_TIME_STOP_S` | 60 | 26 to 86400, or 0 | the position timer: the venue closes the position then; 0 for none |
| `PARAM_COOLDOWN_S` | 60 | 0 to 86400 | seconds to wait after a position ends |

**`knockout-fade`** (Knockout). Open against a sharp move; close when the price is back where the move started.

| variable | default | bounds | meaning |
|---|---|---|---|
| `PARAM_STAKE_USDC` | 1 | 0.2 to 1000 | stake per position, in USDC |
| `PARAM_LOOKBACK_S` | 20 | 5 to 3600 | the window the move is measured over, in seconds |
| `PARAM_TRIGGER_BPS` | 10 | 1 to 1000 | the smallest move that opens a position, in basis points |
| `PARAM_TAKE_PROFIT_X` | 2 | 2 to 1000, or 0 | take-profit as a multiple of the stake, 0 for none |
| `PARAM_TIME_STOP_S` | 30 | 26 to 86400, or 0 | the position timer: the venue closes the position then; 0 for none |
| `PARAM_COOLDOWN_S` | 60 | 0 to 86400 | seconds to wait after a position ends |
| `PARAM_CLOSE_ON_REVERT` | yes | yes, no | close when the price returns to where the move started |

**`knockout-straddle`** (Knockout). In a quiet market, open a long and a short of the same stake
together, in one transaction. A knockout ends one side; the other side runs to its take-profit or
its timer. One wallet may hold both sides of a market.

| variable | default | bounds | meaning |
|---|---|---|---|
| `PARAM_STAKE_USDC` | 1 | 0.2 to 1000 | stake of each side, in USDC |
| `PARAM_QUIET_S` | 60 | 5 to 3600 | the window the quiet filter looks at, in seconds |
| `PARAM_QUIET_BPS` | 3 | 0.1 to 1000 | open only when the range over quiet_s is at most this, in basis points |
| `PARAM_TAKE_PROFIT_X` | 3 | 2 to 1000, or 0 | take-profit as a multiple of the stake, 0 for none |
| `PARAM_TIME_STOP_S` | 120 | 26 to 86400, or 0 | the position timer: the venue closes the position then; 0 for none |
| `PARAM_COOLDOWN_S` | 120 | 0 to 86400 | seconds to wait after a position ends |

**`minute-trend`** (Minute). Each round, take the side of the move over lookback_s; skip a move below min_bps.

| variable | default | bounds | meaning |
|---|---|---|---|
| `PARAM_STAKE_USDC` | 1 | 0.01 to 100 | the total each round takes from the wallet, in USDC |
| `PARAM_LOOKBACK_S` | 30 | 5 to 3600 | the window the trend is measured over, in seconds |
| `PARAM_MIN_BPS` | 2 | 0 to 1000 | skip the round when the move is smaller than this, in basis points |

**`minute-schedule`** (Minute). Play every Nth minute at a fixed stake and side rule, inside a daily UTC window.

| variable | default | bounds | meaning |
|---|---|---|---|
| `PARAM_STAKE_USDC` | 1 | 0.01 to 100 | the total each round takes from the wallet, in USDC |
| `PARAM_EVERY_N` | 1 | 1 to 1440 | play in every Nth minute of the clock |
| `PARAM_SIDE` | alternate | long, short, alternate | the side of each round |
| `PARAM_START_HOUR_UTC` | 0 | 0 to 23 | the first hour of the window (UTC) |
| `PARAM_END_HOUR_UTC` | 24 | 1 to 24 | the hour the window ends (UTC) |

**`template`** (Knockout). A skeleton that never trades, with every field explained: `src/strategies/template.ts` in a
clone, `dist/strategies/template.js` in the npm package.

The venue's own bounds also apply: the stake must be inside the venue's limits (Minute's for a
round), which Wheelman reads from the chain.

### Write your own strategy

A strategy is `{ id, game, description, params, onTick(ctx) }`. `onTick` runs about once a second, returns intents and
sends nothing. Put it in a module that exports an array named `strategies`. This one opens a long when the price goes
above its highest price of the last `window_s` seconds. Save it as `breakout.mjs`:

```js
export const strategies = [{
  id: 'breakout',
  game: 'knockout',
  description: 'Open a long above the high of the window.',
  params: {
    stake_usdc: { kind: 'usdc', default: '1', min: '0.2', max: '1000', help: 'stake per position, in USDC' },
    window_s: { kind: 'number', default: '1800', min: 5, max: 7200, help: 'the window, in seconds' },
  },
  onTick(ctx) {
    const before = ctx.memory.range; // the window as it was at the last call, without the current price
    ctx.memory.range = ctx.range(ctx.params.window_s);
    if (!before || ctx.positions.length > 0 || ctx.price <= before.high) return [];
    return [{ kind: 'open', side: 'long', stake: ctx.params.stake_usdc, takeProfitX: 2, timerS: 60 }];
  },
}];
```

Then name the file, from the folder you run in, and run it on paper:

```sh
EXTRA_STRATEGIES=./breakout.mjs STRATEGY=breakout wheelman run --paper
```

- **`ctx.range(seconds)` includes the current price**, so `ctx.price > ctx.range(1800).high` is never true. Compare
  with the range of the call before, as above.
- **Prices are kept for 2 hours, from when the bot starts.** `priceAgo` and `range` return null until the bot has seen
  that many seconds, and always for more than 7,200. For a longer window, keep your own values in `ctx.memory`.
- **A parameter of kind `usdc` is a stake:** Wheelman refuses a value above `MAX_STAKE_USDC`. Use kind `number` for any
  other dollar amount.

In a clone you can also add the strategy to `registry()` in `src/strategies/index.ts`.

## Configuration

Environment variables only: `.env` on your machine (or `--env <file>`), the host's settings
elsewhere. `.env.example` lists every variable with one line on each. The ones you set:

| variable | meaning |
|---|---|
| `RPC_URL` | required: your HTTPS RPC endpoint |
| `KEYPAIR_PATH` or `WALLET_SECRET_KEY` | the owner's wallet |
| `OWNER`, `SESSION_KEYPAIR_PATH` | an agent's settings: the wallet's address and its session key |
| `STRATEGY`, `MARKET`, `PARAM_*` | what the bot trades |
| `MAX_STAKE_USDC`, `MAX_OPEN`, `DAILY_LOSS_USDC`, `MIN_BALANCE_USDC` | the risk limits |
| `PRICE_SOURCE` | `coinbase` (live, no key), `pyth` (your own Pyth key), `auto` (Pyth when you set a key, else Coinbase) or `replay` (a tape, paper mode) |
| `PYTH_API_KEY` or `PYTH_API_KEY_FILE` | your own Pyth Pro key, for `pyth` and `auto` |

Wheelman checks every variable before its first RPC call and refuses a bad value with the reason.

## Risk limits

The risk guard sits between every intent and the venue: the bot's, `open`'s and an agent's. It never
blocks a close. It counts the worst case, every open stake lost, so no limit is passed after the fact.

| variable | default | Wheelman opens nothing that would |
|---|---|---|
| `MAX_STAKE_USDC` | 1 | stake more than this in one position or round |
| `MAX_OPEN` | 2 | hold more than this many positions and rounds at once |
| `DAILY_LOSS_USDC` | required | lose more than this today (UTC), counting every open stake as lost |
| `MIN_BALANCE_USDC` | 0 | leave the wallet below this, counting every open stake as lost |

**Wheelman refuses to trade without a daily loss stop.** Today's loss is read from the chain, so a
restart does not reset it. `MAX_STAKE_USDC` must not be above `DAILY_LOSS_USDC`, or Wheelman does not start: for a daily
limit under 1, lower `MAX_STAKE_USDC` and `PARAM_STAKE_USDC` too, because both are 1 by default. A session key adds the owner's own ceiling: its allowance and expiry.

## Paper mode

Paper results are priced by the SDK's own settlement arithmetic, with the terms a real position
freezes at open: the barrier, the target, the exit fee and the market's fee terms (the share of a
gain the venue keeps). A Minute round also pays Minute's own fees. Two things differ from live: the
fill is the next price Wheelman sees, not the venue's, and a one-shot command checks the barrier only
at the prices it reads (`run --paper` sees every tick). The borrow fee is not modelled; it is 0 today.
A paper result tests what Wheelman does; it does not say what live trading pays.

## RPC: any provider

Drop in any endpoint: Helius, Triton, QuickNode, or your own node. Wheelman uses little:

- **Stream first, poll last.** The bot subscribes to its own accounts (websocket, or Yellowstone gRPC
  with `GRPC_URL`), reads once after every reconnect, and reads at least every 30 s as a fallback.
- **Only its own accounts.** One `getMultipleAccounts` reads the venue, a market and the wallet's
  book. When a position ends, it reads its own book's latest transactions once to learn what it
  paid. It never scans a program's accounts.
- **One rate limit and one backoff per endpoint.** On HTTP 429 or JSON-RPC -32005 it waits 1 s,
  doubles to 30 s with jitter, and stops loudly after 5 attempts. `RPC_FALLBACK_URL` takes over only
  while `RPC_URL` fails.
- **`confirmed` on every call.** The blockhash and the priority fee are cached for a few seconds.
- **One send, one bounded rebroadcast.** It simulates first, sends with `maxRetries: 0`, sends the
  same bytes again every 2 s, and stops when the transaction confirms or its blockhash expires. On a
  Helius endpoint it asks Helius for the priority fee; elsewhere it uses recent fees. `SEND_URL` may
  point at a send-only endpoint.
- **No key in a log.** Every log line names the host only and redacts keys from URLs and errors.
- **It refuses early:** a non-mainnet endpoint, an unlisted market or a stake the venue does not take
  stops it before any spend.

## Prices

A price is needed only for a strategy's signal and for paper fills. Pick the source with `PRICE_SOURCE`:

| `PRICE_SOURCE` | What it reads | Needs |
|---|---|---|
| `coinbase` (the default) | Coinbase's public ticker, for BTC, ETH, SOL, XRP and HYPE | nothing: no key, no account |
| `pyth` | Pyth Pro's price stream, with your own key | `PYTH_API_KEY` (or `PYTH_API_KEY_FILE`) |
| `auto` | Pyth when a key is set, Coinbase when not | optional: `PYTH_API_KEY` |
| `replay` | a tape, for paper mode: one JSON line a price, `{"time": 1767225600000, "market": "BTC", "price": 100000}` | `REPLAY_FILE` |

To use your own Pyth key, set `PYTH_API_KEY=<your key>` and `PRICE_SOURCE=pyth` (or leave `PRICE_SOURCE=auto`).
The key goes to Pyth over its stream connection and nowhere else, and no log line carries it. Wheelman finds the
feed of your market in Pyth's public feed list when it starts, so there is no table to keep. When a market has no
single feed there, Wheelman refuses with the way to name one: `PYTH_FEEDS=<market>=<Pyth feed id>`. If Pyth closes
the connection six times without a price, Wheelman stops and says to check the key. A Pyth key is for prices only:
trading the venue never needs one.

To add a source, write one function in `src/prices.ts` that returns a `PriceSource`.

## Hosting

The same variables work everywhere. One process, no database, no web server. A fatal error exits
non-zero, so every host restarts it. `Dockerfile` and `render.yaml` are templates for your own host:
you run Wheelman, with your own wallet; nobody hosts it for you.

- **Any server:** `npm ci --omit=dev && npm start` (that is `wheelman run`), under your process manager.
- **Docker:** `docker build -t wheelman .` then
  `docker run --env-file .env -v "$PWD/wallets:/app/wallets:ro" wheelman`.
- **Render:** `render.yaml` describes one background worker. Set `RPC_URL` and `DAILY_LOSS_USDC` in
  the dashboard and put the keypair in a Secret File named `bot-keypair.json` (or set
  `WALLET_SECRET_KEY`).

## Safety

- Wallet and session key files are written with mode 600 and never printed, logged or sent. Back up
  the wallet.
- Use a wallet for Wheelman alone, and fund it with what you are ready to lose. At the barrier a
  position pays nothing.
- Give an agent a session key, never the wallet. Size its allowance for one session and end it when
  you are done: a token allowance has no clock of its own.
- Never commit `.env`, `wallets/` or a keypair file; `.gitignore` excludes them.
- Use `--paper` and `--dry-run` before trading, and after every change you make.

## Changes

- **1.2.1:** the daily loss limit needs the whole of today's result. When the endpoint cannot give all of it, an open is
  refused with `HISTORY_INCOMPLETE`, which is safe to retry, and `positions` shows `today` as null. The commands and the
  bot read today's result from the chain in the same way, for both games.
- **1.2.0:** a lost answer to a send no longer leads to a second position: the next open first asks the chain about the
  earlier one. Minute rounds work with a session key. `wheelman mcp --dry-run` only simulates, and `wheelman mcp --paper`
  runs every tool on the paper account. The MCP server checks every argument, opens one position at a time and answers
  within 45 seconds. `session status` shows what the key can really spend, and a session key gets 0.02 SOL by default.
- **1.1.1:** works with `@rekt-trading/1000x` 0.10.0, which matches the upgraded venue. A Minute round on a market whose
  classic terms the venue cannot freeze is refused in paper mode as it is on chain (`ClassicTermsUnavailable`, 6394),
  and 6394 and `SideCoverCapReached` (6395) are reported in plain words.
- **1.1.0:** works with `@rekt-trading/1000x` 0.9.0, which matches the upgraded venue. `--referrer <wallet>` on `open`
  and `session start` links the owner to a referrer in the same transaction when the owner has no link yet.
- **1.0.5:** works with `@rekt-trading/1000x` 0.8.2: paper mode takes a classic Minute round's terms from the SDK's
  `openFeeTerms` with the classic option, which applies the venue's whole rule for the classic slot.
- **1.0.4:** works with `@rekt-trading/1000x` 0.8.1, which matches the upgraded venue; a classic Minute round carries
  the market's fee-terms table writable, and paper mode prices a classic round on the market's classic Minute slot where it
  names one. A refusal's `code` is read against the program that failed, never by its number alone.
- **1.0.3:** works with `@rekt-trading/1000x` 0.7.0, which the upgraded programs need: every open and add carries
  the Instructions sysvar and the writable `CapitalState`, on Knockout and on Minute rounds. Update from 1.0.2, whose
  opens the upgraded programs refuse.
- **1.0.2:** works on every live market with `@rekt-trading/1000x` 0.6.0 (install 0.6.0 or later). Opens, Minute
  rounds and close requests take their accounts from the market's feed kind, read on every request. HYPE is
  added; gold (XAU) is removed while its market is paused.
- **1.0.1:** the first release through the publish workflow.

## Development

`npm run check` runs the type check and the tests (Node's own test runner, no network).
