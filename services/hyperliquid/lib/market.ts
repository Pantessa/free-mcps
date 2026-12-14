// Market tools beyond the per-coin reads: the builder dexes, a pre-trade
// check, a funding scan, the public tape and the outcome markets.
//
// READ-ONLY: every request is a POST to the venue's public `/info` endpoint.
// `order_preview` is arithmetic over a book it reads; it builds no order and
// there is nothing here a wallet could sign. Shapes measured 2026-12-14.

import {
  infoRequest,
  resolveCoin,
  dexRegistry,
  dexIsLive,
  perpDexCtxs,
  marketRowsFor,
  marketRow,
  spotSnapshot,
  MAIN_DEX,
  SCAN_TTL_MS,
  type HlOpts,
  type HlResult,
  type MarginTier,
  type MarketRow,
  type PerpMetaCache,
} from "./hyperliquid";

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const round = (x: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(x * f) / f;
};
const px = (x: number | null): number | null => (x === null || x === 0 ? x : Number(x.toPrecision(6)));
const isErr = (v: unknown): v is HlResult =>
  typeof v === "object" && v !== null && "ok" in v && (v as HlResult).ok === false;

// ── order_preview: pure arithmetic ───────────────────────────────────────────

export interface BookLevel {
  px: string;
  sz: string;
  n?: number;
}

export interface BookWalk {
  filledUsd: number;
  filledSize: number;
  avgPx: number | null;
  worstPx: number | null;
  levelsUsed: number;
  /** USD resting on the levels read, the whole side. */
  visibleUsd: number;
  /** true when the levels read hold less than the size asked for. */
  exceedsDepth: boolean;
}

/** Take `usd` of notional from one side of a book, best price first. */
export function walkBook(levels: BookLevel[], usd: number): BookWalk {
  let left = usd;
  let cost = 0;
  let size = 0;
  let worst: number | null = null;
  let used = 0;
  let visible = 0;
  for (const level of levels) {
    const price = n(level.px);
    const sz = n(level.sz);
    if (price === null || sz === null || price <= 0 || sz <= 0) continue;
    const levelUsd = price * sz;
    visible += levelUsd;
    if (left <= 1e-9) continue;
    const take = Math.min(levelUsd, left);
    cost += take;
    size += take / price;
    left -= take;
    worst = price;
    used++;
  }
  return {
    filledUsd: cost,
    filledSize: size,
    avgPx: size > 0 ? cost / size : null,
    worstPx: worst,
    levelsUsed: used,
    visibleUsd: visible,
    exceedsDepth: left > 1e-6,
  };
}

/** The margin tier a notional falls in: the last tier whose lower bound it reaches. */
export function tierMaxLeverage(tiers: MarginTier[] | undefined, notionalUsd: number, fallback: number): number {
  let max = fallback;
  for (const t of tiers ?? []) {
    if ((n(t.lowerBound) ?? 0) <= notionalUsd) max = t.maxLeverage;
  }
  return max;
}

/**
 * Estimated liquidation price for a NEW position holding exactly its own
 * margin (how an isolated position behaves; a cross position also leans on the
 * rest of the account, so it liquidates later than this).
 *
 * The venue's formula (docs, "Liquidations"):
 *   liq = price - side * margin_available / size / (1 - l * side)
 *   l = 1 / maintenance_leverage, maintenance_leverage = 2 * max leverage
 *   margin_available = margin - maintenance_margin_required
 * Checked 2026-12-14 against a live isolated position (xyz:NBIS, 10x, margin
 * 4554.61 on 230.38 at mark 84.02): the formula gives 67.63, the venue said
 * 67.6358.
 */
export function estimateLiquidationPx(args: {
  entryPx: number;
  side: "long" | "short";
  leverage: number;
  maxLeverage: number;
}): number | null {
  const { entryPx, leverage, maxLeverage } = args;
  if (!(entryPx > 0) || !(leverage > 0) || !(maxLeverage > 0)) return null;
  const s = args.side === "long" ? 1 : -1;
  const l = 1 / (2 * maxLeverage);
  const marginPerUnit = entryPx / leverage - entryPx * l;
  if (marginPerUnit <= 0) return null; // leverage at or past the maintenance line
  const liq = entryPx - (s * marginPerUnit) / (1 - l * s);
  return liq > 0 ? liq : null;
}

/** Round a size DOWN to the market's size decimals, as an order must be. */
export function floorSize(size: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.floor(size * f + 1e-9) / f;
}

/** The venue's base perp taker rate (`userFees.feeSchedule.cross`, measured 2026-12-14). */
export const BASE_PERP_TAKER_RATE = 0.00045;
/** The venue's minimum order value. */
export const MIN_ORDER_USD = 10;

export interface PreviewFlag {
  flag:
    | "below_minimum"
    | "above_max_leverage"
    | "exceeds_visible_depth"
    | "at_open_interest_cap"
    | "delisted"
    | "isolated_only"
    | "size_rounds_to_zero"
    | "insufficient_collateral"
    | "high_slippage";
  detail: string;
}

type Side = "long" | "short";
const sideOf = (s: string): Side | null => {
  const v = s.trim().toLowerCase();
  if (v === "long" || v === "buy" || v === "b") return "long";
  if (v === "short" || v === "sell" || v === "a") return "short";
  return null;
};

// ── Outcome markets: pure parsing ────────────────────────────────────────────

/**
 * An outcome's description is `key:value|key:value` (measured 2026-12-14 on all
 * 320 outcomes). A value can itself hold a colon (`feed:https://...`), so only
 * the first colon of each part splits.
 */
export function parseOutcomeFields(description: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(description ?? "").split("|")) {
    const i = part.indexOf(":");
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** "template:priceTouch" -> "priceTouch"; "Recurring" stays. */
export const templateName = (name: string | undefined): string => String(name ?? "").replace(/^template:/, "");

/** A side's name: "template:Yes" -> "Yes"; "template:{shortNameA}" -> that field. */
export function sideName(spec: string | undefined, fields: Record<string, string>): string {
  const raw = String(spec ?? "").replace(/^template:/, "");
  return raw.replace(/\{(\w+)\}/g, (_, key: string) => fields[key] ?? `{${key}}`);
}

/**
 * The `allMids` / `l2Book` key of one side of an outcome: "#" + outcome * 10 +
 * side index. Measured 2026-12-14: the 320 outcomes x 2 sides give 640 keys,
 * and they are exactly the 640 "#" keys `allMids` returns.
 */
export const outcomeCoin = (outcome: number, sideIndex: number): string => `#${outcome * 10 + sideIndex}`;

interface RawOutcome {
  outcome: number;
  name?: string;
  description?: string;
  sideSpecs?: { name?: string }[];
  quoteToken?: string;
  venue?: string;
}
interface RawQuestion {
  question: number;
  name?: string;
  description?: string;
  fallbackOutcome?: number;
  namedOutcomes?: number[];
  settledNamedOutcomes?: number[];
}

export function shapeOutcomes(
  meta: { outcomes?: RawOutcome[]; questions?: RawQuestion[] },
  mids: Record<string, string> | null,
) {
  const questionOf = new Map<number, { q: RawQuestion; role: "named" | "fallback" }>();
  for (const q of meta.questions ?? []) {
    for (const id of q.namedOutcomes ?? []) questionOf.set(id, { q, role: "named" });
    if (typeof q.fallbackOutcome === "number") questionOf.set(q.fallbackOutcome, { q, role: "fallback" });
  }
  return (meta.outcomes ?? []).map((o) => {
    const fields = parseOutcomeFields(o.description);
    const link = questionOf.get(o.outcome);
    const qFields = link ? parseOutcomeFields(link.q.description) : null;
    const all = { ...(qFields ?? {}), ...fields };
    return {
      outcome: o.outcome,
      template: templateName(o.name),
      fields,
      sides: (o.sideSpecs ?? []).map((spec, i) => {
        const coin = outcomeCoin(o.outcome, i);
        return { name: sideName(spec.name, all), coin, price: mids ? (mids[coin] ?? null) : null };
      }),
      quoteToken: o.quoteToken ?? null,
      venue: o.venue ?? null,
      ...(link
        ? { question: { id: link.q.question, template: templateName(link.q.name), fields: qFields ?? {}, role: link.role } }
        : {}),
      search: `${o.name ?? ""} ${o.description ?? ""} ${link?.q.name ?? ""} ${link?.q.description ?? ""}`.toLowerCase(),
    };
  });
}

type ShapedOutcome = ReturnType<typeof shapeOutcomes>[number];

/**
 * Put the outcomes of one question together (a match and its three results),
 * leaving standalone outcomes as they are. Order follows the first appearance.
 */
export function groupOutcomes(outcomes: ShapedOutcome[]) {
  type Leaf = { outcome: number; template: string; fields: Record<string, string>; role?: string; sides: ShapedOutcome["sides"] };
  type Market =
    | { kind: "question"; question: number; template: string; fields: Record<string, string>; quoteToken: string | null; venue: string | null; outcomes: Leaf[] }
    | ({ kind: "outcome"; quoteToken: string | null; venue: string | null } & Leaf);
  const out: Market[] = [];
  const byQuestion = new Map<number, Extract<Market, { kind: "question" }>>();
  for (const o of outcomes) {
    if (!o.question) {
      out.push({ kind: "outcome", outcome: o.outcome, template: o.template, fields: o.fields, sides: o.sides, quoteToken: o.quoteToken, venue: o.venue });
      continue;
    }
    let group = byQuestion.get(o.question.id);
    if (!group) {
      group = { kind: "question", question: o.question.id, template: o.question.template, fields: o.question.fields, quoteToken: o.quoteToken, venue: o.venue, outcomes: [] };
      byQuestion.set(o.question.id, group);
      out.push(group);
    }
    group.outcomes.push({ outcome: o.outcome, template: o.template, fields: o.fields, role: o.question.role, sides: o.sides });
  }
  // Named outcomes first, the catch-all "fallback" last.
  for (const g of byQuestion.values()) g.outcomes.sort((a, b) => Number(a.role === "fallback") - Number(b.role === "fallback"));
  return out;
}

let outcomeCache: { at: number; meta: { outcomes?: RawOutcome[]; questions?: RawQuestion[] } } | null = null;
/** Test seam. */
export function clearMarketCaches(): void {
  outcomeCache = null;
}

// ── The tools ────────────────────────────────────────────────────────────────

export const marketQueries = {
  /** The builder dexes: who runs them, how many markets, today's volume, what trades most. */
  dexes: async (args: { top?: number }, opts?: HlOpts): Promise<HlResult> => {
    const reg = await dexRegistry(opts);
    if (!reg.ok) return { ok: false, status: 502, data: "The venue's dex list could not be read." };
    const top = Math.min(Math.max(args.top ?? 5, 1), 15);
    const [spot, mainRead, ...reads] = await Promise.all([
      spotSnapshot(opts).catch(() => null),
      perpDexCtxs(MAIN_DEX, opts, SCAN_TTL_MS).catch((): HlResult => ({ ok: false, status: 502, data: null })),
      // A dex with every market delisted is not read (weight 20 each): its row says so instead.
      ...reg.dexes.map((d) =>
        dexIsLive(d)
          ? perpDexCtxs(d.name, opts, SCAN_TTL_MS).catch((): HlResult => ({ ok: false, status: 502, data: null }))
          : Promise.resolve(null),
      ),
    ]);
    const unread: string[] = [];
    const summarize = (name: string, r: PerpMetaCache | HlResult) => {
      if (isErr(r)) {
        unread.push(name);
        return null;
      }
      const m = r as PerpMetaCache;
      const rows: MarketRow[] = [];
      let delisted = 0;
      m.universe.forEach((a, i) => {
        if (a.isDelisted) delisted++;
        else rows.push(marketRow(a, m.ctxs[i], name));
      });
      rows.sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
      return {
        markets: rows.length,
        delistedMarkets: delisted,
        volume24hUsd: round(rows.reduce((s, x) => s + (x.volume24hUsd ?? 0), 0), 2),
        openInterestUsd: round(rows.reduce((s, x) => s + (x.openInterestUsd ?? 0), 0), 2),
        topMarkets: rows.slice(0, top).map((x) => ({ coin: x.coin, markPx: x.markPx, change24hPct: x.change24hPct, volume24hUsd: x.volume24hUsd, maxLeverage: x.maxLeverage })),
      };
    };
    const tokenName = (i: number | null): string | null => (i === null ? null : (spot?.tokens.find((t) => t.index === i)?.name ?? `token ${i}`));
    const dexes = reg.dexes
      .map((d, i) => {
        const read = reads[i];
        const head = { dex: d.name, fullName: d.fullName, collateral: tokenName(d.collateralToken) };
        if (read === null || read === undefined) {
          return { ...head, markets: 0, delistedMarkets: d.universe.length, volume24hUsd: null, openInterestUsd: null, topMarkets: [], status: "Every market on this dex is delisted." };
        }
        const s = summarize(d.name, read);
        return { ...head, ...(s ?? { markets: null, delistedMarkets: null, volume24hUsd: null, openInterestUsd: null, topMarkets: [] }) };
      })
      .sort((a, b) => (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1));
    const main = summarize(MAIN_DEX, mainRead);
    return {
      ok: true,
      status: 200,
      data: {
        count: dexes.length,
        dexes,
        main: main ? { dex: MAIN_DEX, fullName: "Hyperliquid main book", collateral: "USDC", ...main } : null,
        note: 'Builder-dex coins are named "dex:TICKER" (xyz:TSLA). Every market tool takes that name; `markets` with dex lists one dex in full.',
        ...(unread.length > 0 ? { unread } : {}),
      },
    };
  },

  /**
   * A pre-trade check. Reads the live book and the market's rules and does the
   * arithmetic; it places nothing and there is nothing to sign.
   */
  orderPreview: async (
    args: { coin: string; side: string; usd: number; leverage?: number; user?: string },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const side = sideOf(args.side);
    if (!side) return { ok: false, status: 400, data: `Unknown side "${args.side}": use long (buy) or short (sell).` };
    if (!(args.usd > 0)) return { ok: false, status: 400, data: "usd must be a positive dollar amount." };
    const resolved = await resolveCoin(args.coin, opts);
    if (!resolved) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    if (resolved.kind !== "perp") {
      return { ok: false, status: 400, data: `${resolved.display} is not a perp. order_preview covers perps (margin, leverage, liquidation); for a spot pair read the orderbook.` };
    }
    const dex = resolved.dex ?? MAIN_DEX;
    const ctxRead = await perpDexCtxs(dex, opts);
    if (isErr(ctxRead)) return ctxRead;
    const m = ctxRead as PerpMetaCache;
    const idx = m.universe.findIndex((a) => a.name === resolved.coin);
    if (idx < 0) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    const asset = m.universe[idx]!;
    const ctx = m.ctxs[idx];

    const readBook = async (nSigFigs?: number) => {
      const r = await infoRequest({ type: "l2Book", coin: resolved.coin, ...(nSigFigs ? { nSigFigs } : {}) }, opts);
      const levels = r.ok ? ((r.data as { levels?: [BookLevel[], BookLevel[]] } | null)?.levels ?? null) : null;
      return levels;
    };
    const [fullBook, capRead, active, fees] = await Promise.all([
      readBook(),
      infoRequest({ type: "perpsAtOpenInterestCap", ...(dex === MAIN_DEX ? {} : { dex }) }, opts).catch(() => null),
      args.user
        ? infoRequest({ type: "activeAssetData", user: args.user, coin: resolved.coin }, opts).catch(() => null)
        : Promise.resolve(null),
      args.user ? infoRequest({ type: "userFees", user: args.user }, opts).catch(() => null) : Promise.resolve(null),
    ]);
    if (!fullBook) return { ok: false, status: 502, data: `The order book for ${resolved.coin} could not be read.` };
    const bestBid = n(fullBook[0][0]?.px);
    const bestAsk = n(fullBook[1][0]?.px);
    const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;

    // Walk the side this order takes from. The full-precision book shows 20
    // levels a side; a size that outruns them is re-walked on coarser books
    // (4, then 3 significant figures), which reach further from the mid.
    const pick = (levels: [BookLevel[], BookLevel[]]) => (side === "long" ? levels[1] : levels[0]);
    let walk = walkBook(pick(fullBook), args.usd);
    let precision = "full";
    for (const sig of [4, 3]) {
      if (!walk.exceedsDepth) break;
      const coarse = await readBook(sig).catch(() => null);
      if (!coarse) break;
      const w = walkBook(pick(coarse), args.usd);
      if (w.visibleUsd > walk.visibleUsd) {
        walk = w;
        precision = `${sig} significant figures`;
      }
    }

    const unread: string[] = [];
    const activeData = active && active.ok && active.data ? (active.data as { leverage?: { type?: string; value?: number }; availableToTrade?: string[]; maxTradeSzs?: string[] }) : null;
    if (args.user && !activeData) unread.push("the account's leverage and available margin for this coin");
    const assumptions: string[] = [];
    let leverage = args.leverage ?? null;
    if (leverage === null && activeData?.leverage?.value) {
      leverage = activeData.leverage.value;
      assumptions.push(`Leverage ${leverage}x is what this account has set for ${resolved.coin}.`);
    }
    if (leverage === null) {
      leverage = 1;
      assumptions.push("No leverage given: 1x assumed (margin equals the full order value).");
    }
    const tiers = asset.marginTableId !== undefined ? m.marginTables.get(asset.marginTableId) : undefined;
    const maxLev = tierMaxLeverage(tiers, args.usd, asset.maxLeverage);
    const entry = walk.avgPx;
    const size = entry ? floorSize(walk.filledUsd / entry, asset.szDecimals) : 0;
    const notional = entry ? size * entry : 0;
    const slippage = entry !== null && mid ? ((side === "long" ? entry - mid : mid - entry) / mid) * 100 : null;
    const userRate = fees && fees.ok && fees.data ? n((fees.data as { userCrossRate?: string }).userCrossRate) : null;
    if (args.user && userRate === null) unread.push("the account's fee rate");
    const feeRate = userRate ?? BASE_PERP_TAKER_RATE;
    const liq = entry ? estimateLiquidationPx({ entryPx: entry, side, leverage, maxLeverage: maxLev }) : null;
    const atCap = capRead && capRead.ok && Array.isArray(capRead.data) ? (capRead.data as string[]).includes(resolved.coin) : null;
    if (atCap === null) unread.push("the open-interest cap list");
    const marginNeeded = notional / leverage;

    const flags: PreviewFlag[] = [];
    if (args.usd < MIN_ORDER_USD) flags.push({ flag: "below_minimum", detail: `The venue's minimum order is $${MIN_ORDER_USD}; this is $${args.usd}.` });
    if (leverage > maxLev) flags.push({ flag: "above_max_leverage", detail: `${resolved.coin} allows at most ${maxLev}x at this size; ${leverage}x was asked.` });
    if (walk.exceedsDepth) {
      flags.push({
        flag: "exceeds_visible_depth",
        detail: `Only about $${Math.round(walk.visibleUsd).toLocaleString("en-US")} rests on the ${side === "long" ? "ask" : "bid"} side of the book that could be read; the fill estimate covers that part only.`,
      });
    }
    if (atCap) flags.push({ flag: "at_open_interest_cap", detail: `${resolved.coin} is at its open-interest cap: orders that grow a position are refused.` });
    if (asset.isDelisted) flags.push({ flag: "delisted", detail: `${resolved.coin} is delisted: it cannot be opened.` });
    if (asset.onlyIsolated) flags.push({ flag: "isolated_only", detail: `${resolved.coin} takes isolated margin only: the margin below is locked to this position.` });
    if (entry && size === 0) flags.push({ flag: "size_rounds_to_zero", detail: `$${args.usd} buys less than the smallest size step (${10 ** -asset.szDecimals} ${resolved.coin}).` });
    if (slippage !== null && slippage > 1) flags.push({ flag: "high_slippage", detail: `The estimated fill is ${round(slippage, 2)}% away from the mid.` });
    const availableSide = activeData?.availableToTrade ? n(activeData.availableToTrade[side === "long" ? 0 : 1]) : null;
    if (availableSide !== null && marginNeeded > availableSide) {
      flags.push({ flag: "insufficient_collateral", detail: `About $${round(marginNeeded, 2)} of margin is needed; the account has $${round(availableSide, 2)} available for this.` });
    }

    const funding = n(ctx?.funding);
    return {
      ok: true,
      status: 200,
      data: {
        placesNothing: "This is a read-only estimate. No order was built, signed or sent.",
        coin: resolved.coin,
        dex,
        side,
        usd: args.usd,
        leverage,
        mid: px(mid),
        markPx: px(n(ctx?.markPx)),
        oraclePx: px(n(ctx?.oraclePx)),
        estimatedFillPx: px(entry),
        worstFillPx: px(walk.worstPx),
        slippagePct: slippage === null ? null : round(slippage, 4),
        size: entry ? String(size) : null,
        notionalUsd: round(notional, 2),
        marginNeededUsd: round(marginNeeded, 2),
        estimatedLiquidationPx: px(liq),
        liquidationDistancePct: liq !== null && entry ? round((Math.abs(entry - liq) / entry) * 100, 2) : null,
        estimatedFeeUsd: round(notional * feeRate, 4),
        feeRate,
        feeBasis: userRate !== null ? "this account's perp taker rate" : "the venue's base perp taker rate",
        fundingHourly: ctx?.funding ?? null,
        // What holding this size costs (positive) or earns (negative) per day at the current rate.
        fundingPerDayUsd: funding !== null ? round(notional * funding * 24 * (side === "long" ? 1 : -1), 4) : null,
        maxLeverage: maxLev,
        szDecimals: asset.szDecimals,
        book: { precision, levelsUsed: walk.levelsUsed, visibleUsd: round(walk.visibleUsd, 2), bestBid: fullBook[0][0]?.px ?? null, bestAsk: fullBook[1][0]?.px ?? null },
        ...(activeData
          ? { account: { availableToTradeUsd: availableSide, maxTradeSize: activeData.maxTradeSzs?.[side === "long" ? 0 : 1] ?? null, currentLeverage: activeData.leverage?.value ?? null, marginType: activeData.leverage?.type ?? null } }
          : {}),
        flags,
        assumptions: [
          ...assumptions,
          "The fill is a market order walking the book as it stood at this read; the book moves.",
          "The liquidation price is for this position alone on its own margin (isolated). A cross position leans on the rest of the account and liquidates later.",
          ...(dex !== MAIN_DEX ? ["Builder-dex markets can carry a deployer fee on top of the rate shown. That part was not measured here."] : []),
        ],
        ...(resolved.note ? { note: resolved.note } : {}),
        ...(unread.length > 0 ? { unread } : {}),
      },
    };
  },

  /** The highest and lowest funding across perps, with the cross-venue prediction beside each. */
  fundingScan: async (
    args: { first?: number; dex?: string; minVolumeUsd?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const [got, predicted] = await Promise.all([
      marketRowsFor(args.dex ?? MAIN_DEX, opts),
      infoRequest({ type: "predictedFundings" }, opts).catch((): HlResult => ({ ok: false, status: 502, data: null })),
    ]);
    if (!("rows" in got)) return got;
    const minVolume = args.minVolumeUsd ?? 1_000_000;
    const first = Math.min(Math.max(args.first ?? 10, 1), 50);
    type Venue = [string, { fundingRate?: string; nextFundingTime?: number; fundingIntervalHours?: number } | null];
    const predictedBy = new Map<string, Venue[]>();
    if (predicted.ok && Array.isArray(predicted.data)) {
      for (const [coin, venues] of predicted.data as [string, Venue[]][]) predictedBy.set(coin, venues);
    }
    const VENUES: Record<string, string> = { HlPerp: "hyperliquid", BinPerp: "binance", BybitPerp: "bybit" };
    const shape = (row: MarketRow) => {
      const rate = n(row.fundingHourly);
      const venues = predictedBy.get(row.coin);
      return {
        coin: row.coin,
        dex: row.dex,
        fundingHourly: row.fundingHourly,
        // The same rate as a percent per hour (0.0000125 is 0.00125%), so a
        // reader never has to move the decimal point.
        hourlyPct: rate === null ? null : Number((rate * 100).toPrecision(6)),
        annualizedPct: row.fundingAnnualizedPct,
        // Who pays: positive funding is paid by longs to shorts.
        paidBy: rate === null || rate === 0 ? null : rate > 0 ? "longs" : "shorts",
        markPx: row.markPx,
        volume24hUsd: row.volume24hUsd,
        openInterestUsd: row.openInterestUsd,
        predicted: venues
          ? venues
              .filter(([, v]) => v && n(v.fundingRate) !== null)
              .map(([venue, v]) => {
                const hours = v!.fundingIntervalHours ?? 1;
                const hourly = n(v!.fundingRate)! / hours;
                return {
                  venue: VENUES[venue] ?? venue,
                  rate: v!.fundingRate,
                  intervalHours: hours,
                  hourly: Number(hourly.toPrecision(6)),
                  annualizedPct: round(hourly * 24 * 365 * 100, 2),
                  nextFundingTime: v!.nextFundingTime ?? null,
                };
              })
          : null,
      };
    };
    const eligible = got.rows.filter((r) => n(r.fundingHourly) !== null && (r.volume24hUsd ?? 0) >= minVolume);
    // Equal rates are ordered by today's volume, busiest first.
    const byRate = [...eligible].sort((a, b) => n(b.fundingHourly)! - n(a.fundingHourly)! || (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
    // Many balanced markets sit on the same rate at once (the venue's
    // baseline). When more of them share the top rate than the list shows,
    // say so: "highest" is then a tie, not a ranking.
    const topRate = byRate.length > 0 ? n(byRate[0].fundingHourly)! : null;
    const tiedAtTop = topRate === null ? 0 : byRate.filter((r) => n(r.fundingHourly) === topRate).length;
    return {
      ok: true,
      status: 200,
      data: {
        dexes: got.dexes,
        marketsScanned: eligible.length,
        minVolumeUsd: minVolume,
        highest: byRate.slice(0, first).map(shape),
        ...(topRate !== null && tiedAtTop > first
          ? {
              highestTie: {
                markets: tiedAtTop,
                hourlyPct: Number((topRate * 100).toPrecision(6)),
                annualizedPct: round(topRate * 24 * 365 * 100, 2),
                note: `${tiedAtTop} markets share the top rate, so "highest" is a tie: the list shows the busiest ${first} of them. Rates differ at the low end.`,
              },
            }
          : {}),
        lowest: byRate.slice(-first).reverse().map(shape),
        note: "fundingHourly is a fraction per hour; hourlyPct is the same rate as a percent (0.0000125 = 0.00125% an hour). Rates are per hour on Hyperliquid (annualized = x24x365). `predicted` is the venue's forecast of the next rate here and on Binance and Bybit, put on an hourly footing; it exists for main-book coins only.",
        ...(predicted.ok ? {} : { unread: ["predicted funding"] }),
        ...(got.unread.length > 0 ? { unreadDexes: got.unread } : {}),
      },
    };
  },

  /** The recent public tape for one coin. */
  trades: async (args: { coin: string; first?: number; includeUsers?: boolean }, opts?: HlOpts): Promise<HlResult> => {
    const resolved = await resolveCoin(args.coin, opts);
    if (!resolved) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    const r = await infoRequest({ type: "recentTrades", coin: resolved.coin }, opts);
    if (!r.ok) return r;
    type Trade = { coin?: string; side?: string; px?: string; sz?: string; time?: number; hash?: string; tid?: number; users?: string[] };
    const all = Array.isArray(r.data) ? (r.data as Trade[]) : [];
    const first = Math.min(Math.max(args.first ?? 20, 1), 100);
    let buyUsd = 0;
    let sellUsd = 0;
    let size = 0;
    for (const t of all) {
      const usd = (n(t.px) ?? 0) * (n(t.sz) ?? 0);
      size += n(t.sz) ?? 0;
      if (t.side === "B") buyUsd += usd;
      else sellUsd += usd;
    }
    return {
      ok: true,
      status: 200,
      data: {
        coin: resolved.display,
        kind: resolved.kind,
        ...(resolved.dex ? { dex: resolved.dex } : {}),
        tradesRead: all.length,
        fromTime: all.at(-1)?.time ?? null,
        toTime: all[0]?.time ?? null,
        // The side is the TAKER's: a buy lifted the ask, a sell hit the bid.
        buyVolumeUsd: round(buyUsd, 2),
        sellVolumeUsd: round(sellUsd, 2),
        vwap: size > 0 ? px((buyUsd + sellUsd) / size) : null,
        trades: all.slice(0, first).map((t) => ({
          time: t.time ?? null,
          side: t.side === "B" ? "buy" : t.side === "A" ? "sell" : (t.side ?? null),
          px: t.px ?? null,
          size: t.sz ?? null,
          notionalUsd: round((n(t.px) ?? 0) * (n(t.sz) ?? 0), 2),
          tid: t.tid ?? null,
          ...(args.includeUsers ? { buyer: t.users?.[0] ?? null, seller: t.users?.[1] ?? null } : {}),
        })),
        ...(resolved.note ? { note: resolved.note } : {}),
      },
    };
  },

  /** Outcome (prediction) markets: what is asked, each side and its price. */
  outcomes: async (args: { query?: string; first?: number; template?: string }, opts?: HlOpts): Promise<HlResult> => {
    if (!outcomeCache || Date.now() - outcomeCache.at > SCAN_TTL_MS) {
      const r = await infoRequest({ type: "outcomeMeta" }, opts);
      if (!r.ok) return r;
      if (!r.data || typeof r.data !== "object" || !Array.isArray((r.data as { outcomes?: unknown }).outcomes)) {
        return { ok: false, status: 502, data: "unexpected outcomeMeta shape" };
      }
      outcomeCache = { at: Date.now(), meta: r.data as { outcomes?: RawOutcome[]; questions?: RawQuestion[] } };
    }
    const midsRead = await infoRequest({ type: "allMids" }, opts).catch((): HlResult => ({ ok: false, status: 502, data: null }));
    const mids = midsRead.ok && midsRead.data ? (midsRead.data as Record<string, string>) : null;
    const all = shapeOutcomes(outcomeCache.meta, mids);
    const words = (args.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const template = args.template?.trim().toLowerCase();
    const matched = all.filter(
      (o) => words.every((w) => o.search.includes(w)) && (!template || o.template.toLowerCase() === template),
    );
    const first = Math.min(Math.max(args.first ?? 20, 1), 100);
    const markets = groupOutcomes(matched);
    const unfiltered = words.length === 0 && !template;
    const templates: Record<string, number> = {};
    for (const o of all) templates[o.template] = (templates[o.template] ?? 0) + 1;
    return {
      ok: true,
      status: 200,
      data: {
        totalOutcomes: all.length,
        totalQuestions: outcomeCache.meta.questions?.length ?? 0,
        matchedOutcomes: matched.length,
        matchedMarkets: markets.length,
        markets: markets.slice(0, first),
        ...(unfiltered ? { templates } : {}),
        note:
          'A market is either one question with its outcomes (kind "question": for example a match, with one outcome per result) or a standalone outcome (kind "outcome": for example a price level). Each side of an outcome trades as its own coin ("#" + outcome x 10 + side index): pass a side\'s `coin` to orderbook, candles or trades. A price is the mid, between 0 and 1, in the quote token. `fields` are the venue\'s own template fields, unedited (times read YYYYMMDD-HHMM).',
        ...(mids ? {} : { unread: ["prices"] }),
      },
    };
  },
};
