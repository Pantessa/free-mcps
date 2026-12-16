# Hyperliquid MCP (free, read-only)

Hyperliquid over MCP, straight from the venue's public API. No API key, no
account, no payment gate. Version 0.2.0.

```
POST https://hyperliquid-mcp.pantessa.com/mcp      (MCP Streamable HTTP)
GET  https://hyperliquid-mcp.pantessa.com/api/info (what this service is)
```

## The read-only promise

This service only ever does two things to Hyperliquid:

1. `POST https://api.hyperliquid.xyz/info`, the venue's public read endpoint.
2. Subscribe to the venue's WebSocket (`await_settlement` only).

It never calls `/exchange`, where orders, cancels, transfers and withdrawals
live. It holds no key, builds no order, and returns nothing a wallet could
sign. `order_preview` is arithmetic over a book it reads. `info_query` passes
only request types on an allowlist of reads (`lib/info-guard.ts`), and a test
pins that no exchange action name is on it.

Account data on Hyperliquid is public by address: any tool that takes `user`
works for any address.

## Tools (27)

### Markets

| Tool | What it answers |
|---|---|
| `markets` | Perp markets: price, 24h change and volume, open interest, funding, max leverage. `sort`: `volume` (default), `gainers`, `losers`, `funding_high`, `funding_low`, `open_interest`. `dex`: `main` (default), a builder dex, or `all`. Every row says its `dex`. |
| `dexes` | The builder dexes (HIP-3): full name, collateral token, market count, today's volume, busiest markets. This is where stocks, indices, commodities and FX trade. |
| `spot_markets` | Spot pairs, with `@N` names resolved to tokens. |
| `price` | Live mids. Named coins resolve on any dex; with no coins, the main book, or `dex: "xyz"` / `"all"`. |
| `orderbook` | L2 book: best bid and ask, spread, up to 20 levels a side. |
| `candles` | OHLCV for any coin and interval. |
| `funding` | One perp's funding history, its latest rate annualized, and the predicted next rate on Hyperliquid, Binance and Bybit. |
| `funding_scan` | The highest and lowest funding across perps, with the cross-venue prediction beside each. |
| `trades` | The recent public tape of one coin, with buy and sell volume. |
| `outcomes` | Outcome (prediction) markets: what is asked, each side and its price. |
| `order_preview` | A pre-trade check that **places nothing**: estimated fill price walking the live book, slippage, margin needed, estimated liquidation price, fee, and flags (under the $10 minimum, over the max leverage, past the visible depth, at the open-interest cap). |

### One account

| Tool | What it answers |
|---|---|
| `account` | The whole account in one call: value, available to trade, margin used, account leverage, unrealized P&L, P&L and volume by period, every position on every dex worked out, resting orders, last fills, funding paid and received, fee rates, spot balances in USD. Anything it could not read is named in `unread[]`. |
| `positions` | Only the positions, worked out: entry, mark, value, P&L, return on margin, leverage, liquidation price and the distance to it, margin used, funding paid since open. |
| `pnl` | Account value and P&L over a period, at most 60 points, with the change, the best and worst point and the largest drawdown. |
| `portfolio` | The original account view. Its fields are stable: the live site reads them. Builder-dex positions are under `perp.dexes[]`. |
| `open_orders` | Resting orders on every dex. |
| `fills` | Executed trades with closed P&L and fees. |
| `order_status` | One order by oid or cloid. |
| `order_history` | Recent orders with their final status and the reason in words. |
| `twap` | TWAP orders and their slice fills. |
| `ledger` | Funding payments, or deposits, withdrawals and transfers. |
| `fees` | Fee rates, discounts, 14-day volume, the next fee tier. |
| `await_settlement` | Waits on the WebSocket and returns the moment an order fills or ends. |

### Vaults, staking, lending

| Tool | What it answers |
|---|---|
| `vaults` | HLP by default; one vault by address; or the vaults an address has money in. |
| `staking` | Validators, and an address's delegations and rewards. |
| `borrow_lend` | Reserve rates, and an address's supplied and borrowed balances. |

### Everything else

| Tool | What it answers |
|---|---|
| `info_query` | Any read on the allowlist, raw. |

## Coin names

- Main book perps: `BTC`, `ETH`, `kPEPE` (any case in, exact case out).
- Builder-dex perps: `dex:TICKER`, for example `xyz:TSLA`. Any case works
  (`XYZ:tsla`). The venue itself is case sensitive; the service corrects it.
- A bare ticker that is not on the main book (`TSLA`, `GOLD`) resolves to
  wherever it trades the most today, a builder dex or a spot pair, and the
  response's `note` says which and what else carries the name.
- Spot: `HYPE/USDC`, or the native `@107`.
- Outcome sides: `#` + outcome id x 10 + side index (`#538920`), as `outcomes`
  returns them.

## Examples

A tool call is a JSON-RPC `tools/call` over `/mcp`:

```bash
curl -s -X POST https://hyperliquid-mcp.pantessa.com/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"order_preview","arguments":{"coin":"ETH","side":"long","usd":1000,"leverage":5}}}'
```

Arguments for a few common questions:

| Question | Tool and arguments |
|---|---|
| What is my whole account doing? | `account` `{"user":"0x…"}` |
| How close am I to liquidation? | `positions` `{"user":"0x…"}` |
| How did I do this month? | `pnl` `{"user":"0x…","period":"month"}` |
| Can I trade Tesla? | `markets` `{"coins":["TSLA"]}` |
| What is moving on the stock dex? | `markets` `{"dex":"xyz","sort":"gainers","minVolumeUsd":1000000}` |
| Where is funding highest? | `funding_scan` `{"first":5}` |
| What would a $1,000 ETH long at 5x cost me? | `order_preview` `{"coin":"ETH","side":"long","usd":1000,"leverage":5}` |
| Why did my order fail? | `order_history` `{"user":"0x…","outcome":"rejected"}` |
| What are the odds on the match? | `outcomes` `{"query":"arsenal"}` |

## Limits worth knowing

- The venue allows 1,200 weight a minute per IP. Most reads weigh 20, the
  light ones (book, mids, account state) weigh 2, and history reads cost more
  per 20 rows returned. `account` weighs roughly 130 to 300; `markets` with
  `dex: "all"` about 100 once a minute; `order_history` and `twap` up to 120
  to 240 for a very busy account. Past the limit the venue answers 429 and the
  tool says so.
- Mark prices, funding and volume are cached for 15 seconds; the wide scans
  (`dex: "all"`, `dexes`, `funding_scan`) for 60. The list of markets is cached
  for 5 minutes.
- Responses are cut at about 24,000 characters. The account tools do not let
  a large account turn into a cut-off string: `positions` and `account` list
  the largest positions that fit and say how many are not listed;
  `portfolio` and `open_orders` list the main book in full, then the
  builder-dex rows that fit, and count the rest.
- `account` reads funding for the last 7 days, or for fewer hours when an
  account holds so many positions that 7 days is more rows than one call
  reads. `funding.windowHours` says which.
- `order_preview` estimates. The liquidation price is for the position alone on
  its own margin; a cross position leans on the rest of the account. On a
  builder dex a deployer fee can apply on top of the rate shown.

## Develop

```bash
pnpm --filter hyperliquid-mcp-free typecheck
pnpm --filter hyperliquid-mcp-free test      # unit tests on canned venue payloads
pnpm --filter hyperliquid-mcp-free build
pnpm --filter hyperliquid-mcp-free smoke     # live, read-only, about 3 minutes (it pauses for the rate limit)
```

`HYPERLIQUID_API_URL` and `HYPERLIQUID_WS_URL` point the service at another
host (the testnet, for example). Code: tools in `lib/tools.ts`; the venue
client and the per-dex caches in `lib/hyperliquid.ts`; account tools in
`lib/account.ts`; market tools in `lib/market.ts`; vaults, staking and lending
in `lib/earn.ts`; the WebSocket watcher in `lib/watch.ts`.
