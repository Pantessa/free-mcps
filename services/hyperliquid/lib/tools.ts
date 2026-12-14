import { z } from "zod";
import type { createMcpHandler } from "mcp-handler";
import { queries, infoRequest, clip, MARKET_SORTS, rateLimitedWithin, RATE_LIMIT_HELP, type HlResult } from "./hyperliquid";
import { guardInfoRequest, ALLOWED_INFO_TYPES } from "./info-guard";
import { awaitSettlement } from "./watch";
import { accountQueries, PNL_PERIODS } from "./account";
import { marketQueries } from "./market";
import { earnQueries } from "./earn";

/** The words for a failed read. A failure during or just after a 429 from the venue says so. */
export function describeError(result: HlResult): string {
  const base = `Hyperliquid API error (HTTP ${result.status}): ${JSON.stringify(result.data)}`;
  return result.status === 429 || rateLimitedWithin(5_000) ? `${base} ${RATE_LIMIT_HELP}` : base;
}

function present(result: HlResult) {
  if (!result.ok) {
    return {
      content: [
        {
          type: "text" as const,
          text: describeError(result),
        },
      ],
      isError: true,
    };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(clip(result.data)) }] };
}

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(clip(payload)) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

type Server = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

// ── Shared arg schemas ───────────────────────────────────────────────────────

// The account address. Yeetful's planner substitutes the connected user's
// wallet as $USER_ADDRESS — "my positions" / "my fills" resolve to this.
const userArg = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/)
  .describe(
    "EVM address (0x…) of the Hyperliquid account. For the CONNECTED USER's own portfolio/orders/fills, pass their wallet address ($USER_ADDRESS).",
  );

// Planners pass coins as an array OR a comma-separated string — accept both.
const coinsArg = z
  .preprocess(
    (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v),
    z.array(z.string()).max(50).optional(),
  )
  .describe('Coin filter, e.g. ["BTC","ETH"] (or "BTC,ETH"). Builder-dex perps are "dex:TICKER" ("xyz:TSLA"); a bare "TSLA" resolves to wherever it trades most. Spot pairs like "PURR/USDC" also resolve.');

// Which perp book: the main one, one builder dex (HIP-3), or every dex.
const dexArg = z
  .string()
  .min(1)
  .max(24)
  .optional()
  .describe('Which perp book: "main" (default: crypto perps), a builder dex name ("xyz" = stocks, commodities, FX; list them with `dexes`), or "all".');

const COIN_HELP =
  'Coin: a perp ("ETH"), a builder-dex perp ("xyz:TSLA", or bare "TSLA" which resolves to the dex where it trades most), or a spot pair ("HYPE/USDC", "@107").';

const firstArg = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("How many to return (default ~20, max 100).");

// Order id: numeric oid, "12345" as a string, or a 0x… cloid.
const oidArg = z
  .preprocess(
    (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v),
    z.union([z.number().int().positive(), z.string().regex(/^0x[0-9a-fA-F]{32}$/)]),
  )
  .describe("Order id: the numeric oid from open_orders/fills, or the 0x… cloid (client order id).");

const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w", "1M"] as const;

/** Register the Hyperliquid market + portfolio tool surface. */
export function registerHyperliquidTools(server: Server): void {
  // ── Market data ────────────────────────────────────────────────────────────
  server.registerTool(
    "markets",
    {
      title: "Perp Markets",
      description:
        "Hyperliquid perpetual markets: mark/mid/oracle price, 24h change + volume, open interest (USD), hourly + annualized funding, max leverage. Default = top main-book markets by 24h volume. `sort` reorders (gainers, losers, funding_high, funding_low, open_interest); `dex` picks the book: \"main\" (crypto), a builder dex such as \"xyz\" (stocks, commodities, FX: TSLA, NVDA, GOLD, EUR), or \"all\". Pass `coins` for specific ones (\"xyz:TSLA\" or bare \"TSLA\"). Every row says its `dex`. Answers 'what's trading on Hyperliquid' / 'top gainers' / 'can I trade Tesla' / 'BTC funding rate'.",
      inputSchema: {
        coins: coinsArg,
        first: firstArg,
        sort: z.enum(MARKET_SORTS).optional().describe("Order: volume (default), gainers, losers (24h change), funding_high, funding_low (hourly funding), open_interest."),
        dex: dexArg,
        minVolumeUsd: z.number().min(0).optional().describe("Leave out markets that traded less than this today (useful with gainers/losers/funding sorts, where thin markets crowd the top)."),
      },
    },
    async ({ coins, first, sort, dex, minVolumeUsd }) =>
      present(await queries.perpMarkets({ coins, first, sort, dex, minVolumeUsd })),
  );

  server.registerTool(
    "spot_markets",
    {
      title: "Spot Markets",
      description:
        "Hyperliquid spot pairs (HYPE/USDC, PURR/USDC, …): mark/mid price, 24h change + volume. Native '@N' pair names are resolved to token names; the returned `nativeName` is what orderbook/candles/await_settlement expect for spot coins.",
      inputSchema: { coins: coinsArg, first: firstArg },
    },
    async ({ coins, first }) => present(await queries.spotMarkets({ coins, first })),
  );

  server.registerTool(
    "price",
    {
      title: "Live Prices",
      description:
        "Live mid prices. With `coins`, resolves perp names (BTC), builder-dex perps (xyz:TSLA, or bare TSLA) and spot aliases (HYPE/USDC) in one call — the cheapest way to answer 'what's ETH at?' / 'what's Tesla at on Hyperliquid?'. Without `coins`, returns the main-book perp mids; pass `dex` (a builder dex name or \"all\") for the stock, commodity and FX perps.",
      inputSchema: { coins: coinsArg, dex: dexArg },
    },
    async ({ coins, dex }) => present(await queries.prices({ coins, dex })),
  );

  server.registerTool(
    "orderbook",
    {
      title: "Orderbook (L2)",
      description:
        "L2 orderbook for one coin (perp on any dex, or spot): best bid/ask, mid, spread %, and up to 20 aggregated levels per side.",
      inputSchema: {
        coin: z.string().min(1).describe(COIN_HELP),
        depth: z.number().int().min(1).max(20).optional().describe("Levels per side (default 10, max 20)."),
        nSigFigs: z
          .number()
          .int()
          .min(2)
          .max(5)
          .optional()
          .describe("Aggregate price levels to N significant figures (2–5; omit for full precision)."),
      },
    },
    async ({ coin, depth, nSigFigs }) => present(await queries.orderbook({ coin, depth, nSigFigs })),
  );

  server.registerTool(
    "candles",
    {
      title: "Candles (OHLCV)",
      description:
        "OHLCV candle history for one coin (perp on any dex, or spot). Choose an `interval` and either `hoursBack` (default 24) or explicit startTime/endTime (ms). Keep interval × window sane — the response is capped.",
      inputSchema: {
        coin: z.string().min(1).describe(COIN_HELP),
        interval: z.enum(INTERVALS).describe("Candle interval."),
        hoursBack: z.number().min(0.1).max(24 * 90).optional().describe("Lookback window in hours (default 24)."),
        startTime: z.number().int().optional().describe("Window start, ms since epoch (overrides hoursBack)."),
        endTime: z.number().int().optional().describe("Window end, ms since epoch (default now)."),
      },
    },
    async ({ coin, interval, hoursBack, startTime, endTime }) =>
      present(await queries.candles({ coin, interval, hoursBack, startTime, endTime })),
  );

  server.registerTool(
    "funding",
    {
      title: "Funding Rates",
      description:
        "Funding for one perp: recent hourly funding history, the latest rate annualized, plus the PREDICTED next rate on Hyperliquid vs Binance/Bybit (cross-venue basis; main-book coins only). Works for builder-dex perps too (\"xyz:TSLA\"). Rates are hourly fractions — ×24×365 for APR. To rank funding across markets use funding_scan.",
      inputSchema: {
        coin: z.string().min(1).describe('Perp coin name, e.g. "ETH", "kPEPE", "xyz:TSLA".'),
        hoursBack: z.number().min(1).max(24 * 30).optional().describe("History window in hours (default 24)."),
      },
    },
    async ({ coin, hoursBack }) => present(await queries.funding({ coin, hoursBack })),
  );

  server.registerTool(
    "dexes",
    {
      title: "Builder Dexes",
      description:
        "The builder dexes on Hyperliquid (HIP-3): separate perp books run by third parties that list what the main book does not: stocks (TSLA, NVDA), indices, commodities (gold, oil), FX. For each: name, full name, collateral token, live market count, today's volume and open interest, and its busiest markets. Answers 'can I trade stocks on Hyperliquid' / 'what is xyz' / 'where does gold trade'. Coins there are named \"dex:TICKER\" (xyz:TSLA).",
      inputSchema: {
        top: z.number().int().min(1).max(15).optional().describe("Busiest markets to list per dex (default 5)."),
      },
    },
    async ({ top }) => present(await marketQueries.dexes({ top })),
  );

  server.registerTool(
    "order_preview",
    {
      title: "Order Preview (places nothing)",
      description:
        "A pre-trade check for a perp market order. PLACES NOTHING: it reads the live book and the market's rules and does arithmetic; no order is built, signed or sent. Give coin, side and a USD size (and leverage): get the estimated fill price walking the book, slippage against the mid, the size after rounding, margin needed, an estimated liquidation price and how far it is, the estimated fee, the funding cost per day, and flags: below the $10 minimum, above the coin's max leverage, larger than the book's visible depth, market at its open-interest cap, isolated-only, delisted. With `user` it uses that account's leverage setting and fee rate and flags too little collateral. Use it BEFORE proposing a trade.",
      inputSchema: {
        coin: z.string().min(1).describe('Perp coin: "ETH", "xyz:TSLA", or bare "TSLA".'),
        side: z.enum(["long", "short", "buy", "sell"]).describe("long/buy or short/sell."),
        usd: z.number().positive().describe("Order size in US dollars of position value (not margin)."),
        leverage: z.number().min(1).max(100).optional().describe("Leverage to assume. Default: the account's setting for this coin when `user` is given, else 1."),
        user: userArg.optional(),
      },
    },
    async ({ coin, side, usd, leverage, user }) => present(await marketQueries.orderPreview({ coin, side, usd, leverage, user })),
  );

  server.registerTool(
    "funding_scan",
    {
      title: "Funding Scan",
      description:
        "Rank funding across perp markets: the highest (longs pay most) and the lowest (shorts pay most) hourly funding rates, annualized, with volume and open interest, and beside each the venue's PREDICTED next rate on Hyperliquid, Binance and Bybit on an hourly footing. `dex` picks the book (main default, a builder dex, or all); thin markets are left out by `minVolumeUsd` (default $1M today). Answers 'where is funding highest' / 'which shorts get paid'. For one coin's funding history use funding.",
      inputSchema: {
        first: z.number().int().min(1).max(50).optional().describe("How many at each end (default 10)."),
        dex: dexArg,
        minVolumeUsd: z.number().min(0).optional().describe("Skip markets that traded less than this today (default 1,000,000)."),
      },
    },
    async ({ first, dex, minVolumeUsd }) => present(await marketQueries.fundingScan({ first, dex, minVolumeUsd })),
  );

  server.registerTool(
    "trades",
    {
      title: "Recent Trades (tape)",
      description:
        "The recent public trades of one coin (perp on any dex, spot, or an outcome side): time, taker side (buy lifted the ask, sell hit the bid), price, size and USD value, plus buy and sell volume and the average price over the trades read. Answers 'what just traded' / 'is it mostly buying or selling right now'.",
      inputSchema: {
        coin: z.string().min(1).describe(COIN_HELP),
        first: z.number().int().min(1).max(100).optional().describe("How many trades to list (default 20)."),
        includeUsers: z.boolean().optional().describe("Also return each trade's buyer and seller address (public on the venue). Default false."),
      },
    },
    async ({ coin, first, includeUsers }) => present(await marketQueries.trades({ coin, first, includeUsers })),
  );

  server.registerTool(
    "outcomes",
    {
      title: "Outcome Markets",
      description:
        "Hyperliquid's outcome (prediction) markets: sports results, rate decisions, price levels by a date. For each market: what is asked (the venue's template fields: teams, date, target price, source), each side (Yes / No, or a team) with its price between 0 and 1, and the coin name to read its book. `query` filters by words (\"arsenal\", \"btc\", \"federal\"). Answers 'what can I bet on' / 'what are the odds on X'. Prices are market prices, not forecasts by this service.",
      inputSchema: {
        query: z.string().max(80).optional().describe("Words that must all appear in the market (team, coin, competition, template)."),
        template: z.string().max(60).optional().describe('Only this template, e.g. "binaryPrice", "priceTouch", "sportsContestWinner".'),
        first: z.number().int().min(1).max(100).optional().describe("How many markets to return (default 20)."),
      },
    },
    async ({ query, template, first }) => present(await marketQueries.outcomes({ query, template, first })),
  );

  // ── Account / portfolio (the $USER_ADDRESS surface) ────────────────────────
  server.registerTool(
    "portfolio",
    {
      title: "Account Portfolio",
      description:
        "Full Hyperliquid account view for an address: perp positions (size, entry, liquidation px, unrealized PnL, leverage), margin + collateral, spot balances, and day/week/month/all-time PnL. THE tool for 'what are my positions' / 'how is my account doing'. `perp.positions` is the main book; positions on builder dexes (stocks, commodities, FX) are under `perp.dexes[]`. For the same account with every number worked out (mark, return, distance to liquidation, funding paid), use `account`. For 'how much can I trade with', read `perp.availableToTradeUsd`, NOT `perp.withdrawableUsd`: on a unified account (`accountMode` = \"unifiedAccount\", also portfolio margin) collateral lives in spot USDC and `withdrawableUsd` reads ~0 while the account is fully funded.",
      inputSchema: { user: userArg },
    },
    async ({ user }) => present(await queries.portfolio({ user })),
  );

  server.registerTool(
    "account",
    {
      title: "Whole Account (one call)",
      description:
        "The WHOLE Hyperliquid account for an address in ONE call, with the numbers worked out: total value, available to trade, margin used and its share of value, account leverage, unrealized P&L, P&L and volume for day / week / month / all time, every position on every dex ENRICHED (side, size, entry, mark, value, unrealized P&L in USD and as return on margin, leverage, liquidation price and the percent from the mark to it, margin used, funding paid since open), the count and first resting orders, the last fills (closed P&L, fee), funding paid and received over 7 days, fee rates, account mode, and spot balances with USD values. Prefer this over stitching portfolio + open_orders + fills + ledger. A part that could not be read is null and named in `unread[]`, never shown as zero. Heavier than `positions`: use that when only positions are needed.",
      inputSchema: { user: userArg },
    },
    async ({ user }) => present(await accountQueries.account({ user })),
  );

  server.registerTool(
    "positions",
    {
      title: "Positions (enriched)",
      description:
        "Only the open perp positions of an address, on every dex (main book and builder dexes), each with: side, size, entry, mark, value, unrealized P&L in USD and as return on margin, leverage and its type, liquidation price and the percent the mark must move to reach it, margin used, and funding paid since open (positive = paid, negative = received). Cheap. Answers 'what am I holding' / 'how close am I to liquidation' / 'how is my ETH long doing'.",
      inputSchema: {
        user: userArg,
        coin: z.string().optional().describe('Only this coin ("ETH", "xyz:TSLA" or bare "TSLA").'),
      },
    },
    async ({ user, coin }) => present(await accountQueries.positions({ user, coin })),
  );

  server.registerTool(
    "pnl",
    {
      title: "P&L Over Time",
      description:
        "An address's account value and P&L as a series over a period (day, week, month or allTime), cut to at most 60 points, with the start, the end, the change, the best and worst point, and the largest drawdown. Answers 'how did my account do this week' / 'chart my P&L' / 'what was my worst drawdown'. `scope: \"perp\"` leaves spot out.",
      inputSchema: {
        user: userArg,
        period: z.enum(PNL_PERIODS).optional().describe("day, week (default), month or allTime."),
        scope: z.enum(["all", "perp"]).optional().describe("all (default: perps + spot) or perp (perps only)."),
      },
    },
    async ({ user, period, scope }) => present(await accountQueries.pnl({ user, period, scope })),
  );

  server.registerTool(
    "open_orders",
    {
      title: "Open Orders",
      description:
        "An address's resting orders on every dex (main book, builder dexes, spot) with full detail: side, size, limit price, order type, trigger/TP-SL info, reduce-only flag, oid + cloid. Answers 'what orders do I have open?'.",
      inputSchema: { user: userArg },
    },
    async ({ user }) => present(await queries.openOrders({ user })),
  );

  server.registerTool(
    "fills",
    {
      title: "Trade Fills",
      description:
        "An address's executed trades (fills): price, size, side, direction (Open Long / Close Short…), closed PnL, fee, oid, tx hash. Most recent first; optionally time-bounded. Answers 'what did I trade today?' / 'did my order execute?'.",
      inputSchema: {
        user: userArg,
        startTime: z.number().int().optional().describe("Only fills at/after this ms timestamp."),
        endTime: z.number().int().optional().describe("Only fills at/before this ms timestamp."),
        first: firstArg,
      },
    },
    async ({ user, startTime, endTime, first }) =>
      present(await queries.fills({ user, startTime, endTime, first })),
  );

  server.registerTool(
    "order_status",
    {
      title: "Order Status",
      description:
        "Status of ONE order by oid or cloid: open / filled / canceled / rejected (+ the order's details and status timestamp). For live 'tell me when it settles', use await_settlement instead.",
      inputSchema: { user: userArg, oid: oidArg },
    },
    async ({ user, oid }) => present(await queries.orderStatus({ user, oid })),
  );

  server.registerTool(
    "ledger",
    {
      title: "USDC Ledger",
      description:
        "An address's USDC ledger: `kind=funding` for funding payments paid/received per position, `kind=transfers` for deposits, withdrawals, transfers and liquidations. Defaults to the last 7 days.",
      inputSchema: {
        user: userArg,
        kind: z.enum(["funding", "transfers"]).describe("funding = funding payments; transfers = deposits/withdrawals/transfers/liquidations."),
        startTime: z.number().int().optional().describe("Window start, ms since epoch (default 7 days ago)."),
        endTime: z.number().int().optional().describe("Window end, ms since epoch (default now)."),
      },
    },
    async ({ user, kind, startTime, endTime }) =>
      present(await queries.ledger({ user, kind, startTime, endTime })),
  );

  server.registerTool(
    "order_history",
    {
      title: "Order History (final status)",
      description:
        "An address's recent orders, one row per order with its FINAL status: filled, canceled, rejected, triggered or still open, and the reason in plain words (for example 'Rejected: not enough margin for the order', 'Canceled: it was reduce-only and there was no position left'). Filter by `coin` or `outcome`. Answers 'why did my order not go through' / 'what happened to my stop'. For one order by id use order_status; for executions use fills.",
      inputSchema: {
        user: userArg,
        first: z.number().int().min(1).max(100).optional().describe("How many to return (default 25, max 100)."),
        coin: z.string().optional().describe('Only this coin ("ETH", "xyz:TSLA").'),
        outcome: z.enum(["open", "filled", "canceled", "rejected", "triggered"]).optional().describe("Only orders that ended this way."),
      },
    },
    async ({ user, first, coin, outcome }) => present(await accountQueries.orderHistory({ user, first, coin, outcome })),
  );

  server.registerTool(
    "twap",
    {
      title: "TWAP Orders",
      description:
        "An address's TWAP orders (a large order the venue works in small slices over minutes or hours): coin, side, size, how much has executed and at what average price, duration, status (activated = running, finished, terminated = canceled, error), plus the latest slice fills. Answers 'how is my TWAP going'.",
      inputSchema: {
        user: userArg,
        first: z.number().int().min(1).max(50).optional().describe("How many TWAPs and slice fills to return (default 10)."),
      },
    },
    async ({ user, first }) => present(await accountQueries.twap({ user, first })),
  );

  server.registerTool(
    "fees",
    {
      title: "Fee Rates",
      description:
        "What an address pays to trade: its perp and spot taker and maker rates, the venue's base rates, its staking and referral discounts, its 14-day volume (taker and maker, by day) and how much more volume reaches the next fee tier. Answers 'what are my fees' / 'how do I pay less'.",
      inputSchema: { user: userArg },
    },
    async ({ user }) => present(await accountQueries.fees({ user })),
  );

  // ── Vaults, staking, borrow/lend ───────────────────────────────────────────
  const optionalAddress = (what: string) =>
    z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional()
      .describe(what);

  server.registerTool(
    "vaults",
    {
      title: "Vaults",
      description:
        "Hyperliquid vaults. With no arguments: HLP, the protocol's own vault (APR, value locked, P&L by period). With `vaultAddress`: that vault's detail (leader, APR, value locked, P&L, commission, whether deposits are open). With `user`: the vaults that address has money in, with equity, P&L and lock-up. APR is the venue's figure from past returns, not a promise. The venue offers no list of every vault.",
      inputSchema: {
        user: optionalAddress("An address, to see the vaults it has money in ($USER_ADDRESS for the connected user)."),
        vaultAddress: optionalAddress("A vault's address, for its detail."),
      },
    },
    async ({ user, vaultAddress }) => present(await earnQueries.vaults({ user, vaultAddress })),
  );

  server.registerTool(
    "staking",
    {
      title: "Staking (HYPE)",
      description:
        "HYPE staking: the validators by stake (name, stake, commission, active or jailed, the venue's predicted APR, uptime), and with `user` that address's delegated and undelegated HYPE, each delegation, pending withdrawals and rewards over the last 30 days. Answers 'who can I stake with' / 'how much am I earning from staking'.",
      inputSchema: {
        user: optionalAddress("An address, to add its delegations and rewards ($USER_ADDRESS for the connected user)."),
        first: z.number().int().min(1).max(50).optional().describe("How many validators to list (default 10)."),
      },
    },
    async ({ user, first }) => present(await earnQueries.staking({ user, first })),
  );

  server.registerTool(
    "borrow_lend",
    {
      title: "Borrow / Lend",
      description:
        "Hyperliquid's borrow/lend market: for each token the yearly supply and borrow rates, utilization, totals supplied and borrowed, and its loan-to-value; with `user`, that address's supplied and borrowed balances, health, and interest earned and paid. Answers 'what does USDC earn on Hyperliquid' / 'what am I borrowing'.",
      inputSchema: {
        user: optionalAddress("An address, to add its balances and interest ($USER_ADDRESS for the connected user)."),
      },
    },
    async ({ user }) => present(await earnQueries.borrowLend({ user })),
  );

  // ── Real-time settlement (WebSocket) ───────────────────────────────────────
  server.registerTool(
    "await_settlement",
    {
      title: "Await Settlement (live)",
      description:
        "BLOCK until an order settles, then report it — the real-time 'did it go through?' tool. Subscribes to the address's fills + order updates over Hyperliquid's WebSocket and returns as soon as a matching fill or terminal order status (filled/canceled/rejected) lands, or after `timeoutSeconds` (default 30, max 45). With `oid` it watches that order (checking first whether it ALREADY settled); with just `coin` or nothing it resolves on the address's next fill. On timeout the order may simply still be resting — check open_orders or call again.",
      inputSchema: {
        user: userArg,
        oid: oidArg.optional(),
        coin: z.string().optional().describe("Only settle on events for this coin (perp name or spot nativeName)."),
        timeoutSeconds: z.number().min(1).max(45).optional().describe("Max seconds to wait (default 30, max 45)."),
      },
    },
    async ({ user, oid, coin, timeoutSeconds }) => {
      const result = await awaitSettlement({ user, oid, coin, timeoutSeconds });
      return result.outcome === "error" ? fail(result.note) : ok(result);
    },
  );

  // ── Escape hatch ───────────────────────────────────────────────────────────
  // The curated tools cover the common intents; this exposes the FULL public
  // read surface (vaults, staking, fees, sub-accounts, TWAP fills…) so new
  // intents don't each need a new tool. READ-ONLY by construction — it only
  // ever POSTs to /info (trading lives on /exchange, which this service never
  // touches, and there is nothing signable here).
  server.registerTool(
    "info_query",
    {
      title: "Raw Info Query (read-only)",
      description: [
        "Escape hatch: run any READ-ONLY Hyperliquid /info request for data the other tools don't cover. Pass the JSON body, e.g. {\"type\":\"userFees\",\"user\":\"0x…\"} or {\"type\":\"vaultDetails\",\"vaultAddress\":\"0x…\"}.",
        `Allowed types: ${[...ALLOWED_INFO_TYPES].join(", ")}.`,
        "Timestamps are ms since epoch; prices/sizes are strings; user-data types take `user` (an address — $USER_ADDRESS for the connected user). Responses truncated ~24k chars.",
      ].join("\n"),
      inputSchema: {
        request: z
          .preprocess(
            // Planners often pass the body as a JSON string — accept both.
            (v) => {
              if (typeof v !== "string") return v;
              try {
                return JSON.parse(v);
              } catch {
                return v;
              }
            },
            z.record(z.unknown()),
          )
          .describe('The /info request body as an object (or JSON string), e.g. {"type":"userFees","user":"0x…"}.'),
      },
    },
    async ({ request }) => {
      const guard = guardInfoRequest(request);
      if (!guard.ok) return fail(`Request rejected: ${guard.error}`);
      return present(await infoRequest(request as Record<string, unknown>));
    },
  );
}

// JSON Schema for the PRIMARY tool, used in the Bazaar discovery extension.
// Kept in sync with `portfolio` above (this is what the validator reads).
export const PRIMARY_TOOL = {
  name: "portfolio",
  description:
    "Full Hyperliquid account view for an address: perp positions (main book and builder dexes), margin, spot balances, PnL. Other tools: account (the whole account worked out, one call), positions, pnl, markets, dexes (stocks, commodities, FX), spot_markets, price, orderbook, candles, funding, funding_scan, trades, outcomes, order_preview (pre-trade check, places nothing), open_orders, fills, order_status, order_history, twap, ledger, fees, vaults, staking, borrow_lend, await_settlement (live WebSocket settlement watch), info_query (read-only escape hatch).",
  inputSchema: {
    type: "object",
    properties: {
      user: {
        type: "string",
        description: "EVM address (0x…) of the Hyperliquid account — $USER_ADDRESS for the connected user.",
      },
    },
    required: ["user"],
    additionalProperties: false,
  },
  example: { user: "0x0000000000000000000000000000000000000000" },
} as const;
