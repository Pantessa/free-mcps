// The account tools: everything about one address, worked out.
//
// READ-ONLY, like the rest of this service: every request here is a POST to
// the venue's public `/info` endpoint. Shapes were measured against the live
// API on 2026-12-14; where a field's meaning was settled by measurement, the
// comment says how.

import {
  infoRequest,
  builderDexStates,
  spotSnapshot,
  availableToTradeUsd,
  freeSpotUsdc,
  spotBacksPerps,
  dexOfCoin,
  roomFor,
  rowsThatFit,
  MAIN_DEX,
  type ClearinghouseState,
  type DexState,
  type HlOpts,
  type HlResult,
  type RawPosition,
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
const r2 = (x: number | null): number | null => (x === null ? null : round(x, 2));
/** Prices keep six significant figures: a mark of 0.004123 must not become 0. */
const px = (x: number | null): number | null => (x === null || x === 0 ? x : Number(x.toPrecision(6)));
const sum = (xs: (number | null)[]): number => xs.reduce<number>((a, b) => a + (b ?? 0), 0);

// ── Positions, enriched ──────────────────────────────────────────────────────

export interface EnrichedPosition {
  coin: string;
  dex: string;
  side: "long" | "short";
  /** Absolute size in the coin; `szi` is the venue's signed size. */
  size: string;
  szi: string;
  entryPx: number | null;
  /** The mark the venue valued the position at (`positionValue / |szi|`). */
  markPx: number | null;
  valueUsd: number | null;
  unrealizedPnlUsd: number | null;
  /** Unrealized P&L as a percent of the margin behind the position. */
  returnOnMarginPct: number | null;
  leverage: number | null;
  leverageType: string | null;
  maxLeverage: number | null;
  /** null when the venue gives none (a well-collateralized cross position). */
  liquidationPx: number | null;
  /** Percent the mark has to move against the position to reach liquidation. */
  liquidationDistancePct: number | null;
  marginUsedUsd: number | null;
  /** Funding since the position opened: positive = paid, negative = received. */
  fundingPaidSinceOpenUsd: number | null;
}

/**
 * One venue position object -> the numbers a trader checks.
 *
 * Measured 2026-12-14: `positionValue / |szi|` equals the dex's `markPx` to the
 * last digit on four xyz positions, so the mark needs no second read.
 * `cumFunding.sinceOpen` is positive when the position PAID funding: a short
 * held through positive funding showed -158 there while `userFunding` credited
 * it (the two use opposite signs).
 */
export function enrichPosition(p: RawPosition, dex: string = dexOfCoin(p.coin)): EnrichedPosition {
  const szi = n(p.szi) ?? 0;
  const value = n(p.positionValue);
  const mark = value !== null && szi !== 0 ? value / Math.abs(szi) : null;
  const liq = n(p.liquidationPx);
  const roe = n(p.returnOnEquity);
  const long = szi >= 0;
  const distance =
    liq !== null && mark !== null && mark > 0 ? ((long ? mark - liq : liq - mark) / mark) * 100 : null;
  return {
    coin: p.coin,
    dex,
    side: long ? "long" : "short",
    size: String(Math.abs(szi)),
    szi: String(p.szi),
    entryPx: px(n(p.entryPx)),
    markPx: px(mark),
    valueUsd: r2(value),
    unrealizedPnlUsd: r2(n(p.unrealizedPnl)),
    returnOnMarginPct: roe === null ? null : round(roe * 100, 2),
    leverage: n(p.leverage?.value),
    leverageType: p.leverage?.type ?? null,
    maxLeverage: n(p.maxLeverage),
    liquidationPx: px(liq),
    liquidationDistancePct: distance === null ? null : round(distance, 2),
    marginUsedUsd: r2(n(p.marginUsed)),
    fundingPaidSinceOpenUsd: r2(n(p.cumFunding?.sinceOpen)),
  };
}

/** Every position on every dex read, largest first. */
export function enrichStates(states: DexState[]): EnrichedPosition[] {
  return states
    .flatMap((s) => (s.state.assetPositions ?? []).map((ap) => enrichPosition(ap.position, s.dex)))
    .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
}

export interface DexSummary {
  dex: string;
  accountValueUsd: number | null;
  marginUsedUsd: number | null;
  notionalUsd: number | null;
  withdrawableUsd: number | null;
  positions: number;
}

export function summarizeDex(s: DexState): DexSummary {
  return {
    dex: s.dex,
    accountValueUsd: r2(n(s.state.marginSummary?.accountValue)),
    marginUsedUsd: r2(n(s.state.marginSummary?.totalMarginUsed)),
    notionalUsd: r2(n(s.state.marginSummary?.totalNtlPos)),
    withdrawableUsd: r2(n(s.state.withdrawable)),
    positions: (s.state.assetPositions ?? []).length,
  };
}

const holdsSomething = (s: DexState): boolean =>
  (s.state.assetPositions ?? []).length > 0 || Number(s.state.marginSummary?.accountValue ?? 0) !== 0;

/** The main book's state plus every builder dex's (12 reads of weight 2). */
async function allStates(
  user: string,
  opts?: HlOpts,
): Promise<{ main: HlResult; states: DexState[]; unread: string[] }> {
  const [main, builder] = await Promise.all([
    infoRequest({ type: "clearinghouseState", user }, opts).catch((): HlResult => ({ ok: false, status: 502, data: null })),
    builderDexStates(user, opts).catch(() => ({ states: [] as DexState[], unread: ["builder dexes"] })),
  ]);
  const states: DexState[] = [];
  if (main.ok && main.data) states.push({ dex: MAIN_DEX, state: main.data as ClearinghouseState });
  states.push(...builder.states);
  return { main, states, unread: builder.unread };
}

// ── Orders and fills, shaped ─────────────────────────────────────────────────

export interface RawOrder {
  coin?: string;
  side?: string;
  limitPx?: string;
  sz?: string;
  origSz?: string;
  oid?: number;
  cloid?: string | null;
  timestamp?: number;
  orderType?: string;
  tif?: string | null;
  reduceOnly?: boolean;
  isTrigger?: boolean;
  triggerPx?: string;
  triggerCondition?: string;
  isPositionTpsl?: boolean;
  [k: string]: unknown;
}

/** A venue order -> plain fields. Side "B" is a buy, "A" (ask) a sell. */
export function shapeOrder(o: RawOrder) {
  const trigger = o.isTrigger === true;
  return {
    coin: o.coin ?? null,
    dex: o.coin && !o.coin.startsWith("@") && !o.coin.startsWith("#") && !o.coin.includes("/") ? dexOfCoin(o.coin) : null,
    side: o.side === "B" ? "buy" : o.side === "A" ? "sell" : (o.side ?? null),
    type: o.orderType ?? null,
    limitPx: o.limitPx ?? null,
    size: o.sz ?? null,
    origSize: o.origSz ?? null,
    reduceOnly: o.reduceOnly === true,
    triggerPx: trigger ? (o.triggerPx ?? null) : null,
    triggerCondition: trigger ? (o.triggerCondition ?? null) : null,
    isPositionTpsl: o.isPositionTpsl === true,
    tif: o.tif ?? null,
    oid: o.oid ?? null,
    cloid: o.cloid ?? null,
    timestamp: o.timestamp ?? null,
  };
}

export interface RawFill {
  coin?: string;
  px?: string;
  sz?: string;
  side?: string;
  time?: number;
  dir?: string;
  closedPnl?: string;
  fee?: string;
  feeToken?: string;
  oid?: number;
  crossed?: boolean;
  hash?: string;
  [k: string]: unknown;
}

export function shapeFill(f: RawFill) {
  const price = n(f.px);
  const size = n(f.sz);
  return {
    time: f.time ?? null,
    coin: f.coin ?? null,
    direction: f.dir ?? null, // the venue's words: "Open Long", "Close Short", "Buy", "Sell"
    side: f.side === "B" ? "buy" : f.side === "A" ? "sell" : (f.side ?? null),
    px: f.px ?? null,
    size: f.sz ?? null,
    notionalUsd: price !== null && size !== null ? r2(price * size) : null,
    closedPnlUsd: r2(n(f.closedPnl)),
    fee: f.fee ?? null,
    feeToken: f.feeToken ?? null,
    taker: f.crossed ?? null,
    oid: f.oid ?? null,
  };
}

// ── Funding over a window ────────────────────────────────────────────────────

interface FundingRow {
  time: number;
  delta?: { type?: string; coin?: string; usdc?: string; szi?: string; fundingRate?: string };
}

export interface FundingSummary {
  /** Sum of the payments the account made (a positive number). */
  paidUsd: number;
  receivedUsd: number;
  /** received - paid: positive means funding earned the account money. */
  netUsd: number;
  payments: number;
  byCoin: { coin: string; netUsd: number; paidUsd: number; receivedUsd: number }[];
  fromTime: number;
  toTime: number;
  /** Hours the sums cover. 168 (7 days) unless the account pays too many rows for that. */
  windowHours: number;
  /** false when the page cap was hit: the window is covered only up to `toTime`. */
  complete: boolean;
  note?: string;
}

/** Sum funding rows. `usdc` is signed from the account's side: negative = paid (measured 2026-12-14). */
export function summarizeFunding(rows: FundingRow[], fromTime: number, toTime: number, complete: boolean): FundingSummary {
  const by = new Map<string, { paid: number; received: number }>();
  let paid = 0;
  let received = 0;
  for (const row of rows) {
    const usdc = n(row.delta?.usdc);
    if (usdc === null) continue;
    const coin = row.delta?.coin ?? "?";
    const slot = by.get(coin) ?? { paid: 0, received: 0 };
    if (usdc < 0) {
      paid += -usdc;
      slot.paid += -usdc;
    } else {
      received += usdc;
      slot.received += usdc;
    }
    by.set(coin, slot);
  }
  const byCoin = [...by.entries()]
    .map(([coin, v]) => ({ coin, netUsd: round(v.received - v.paid, 4), paidUsd: round(v.paid, 4), receivedUsd: round(v.received, 4) }))
    .sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd));
  return {
    paidUsd: round(paid, 4),
    receivedUsd: round(received, 4),
    netUsd: round(received - paid, 4),
    payments: rows.length,
    byCoin: byCoin.slice(0, 15),
    fromTime,
    toTime,
    windowHours: Math.round(((toTime - fromTime) / 3_600_000) * 10) / 10,
    complete,
    ...(complete
      ? {}
      : { note: "This account has more funding payments than one call reads. The sums cover fromTime to toTime only, the OLDEST part of the window; read the rest with ledger (kind=funding, startTime=toTime)." }),
  };
}

const FUNDING_PAGE = 500;
const FUNDING_MAX_PAGES = 2;
const WEEK_HOURS = 168;

/**
 * How many hours of funding fit in one call. Funding is paid hourly per open
 * position, so an account with N positions writes about N rows an hour, and
 * the venue charges rate-limit weight per 20 rows returned (docs, "Rate
 * limits"). Seven days when that is at most ~900 rows; fewer hours otherwise,
 * so that the window read is the NEWEST one and is read whole.
 */
export function fundingWindowHours(openPositions: number): number {
  if (openPositions <= 0) return WEEK_HOURS;
  return Math.max(1, Math.min(WEEK_HOURS, Math.floor(900 / openPositions)));
}

/**
 * `userFunding` answers at most 500 rows, OLDEST first (measured 2026-12-14:
 * an account with 40 positions got ten hours of a seven-day window). Page
 * forward from the last row's time, dropping the overlap, up to a cap.
 */
export async function readFunding(
  user: string,
  sinceMs: number,
  opts?: HlOpts,
): Promise<{ ok: true; summary: FundingSummary } | { ok: false }> {
  const end = Date.now();
  const seen = new Set<string>();
  const rows: FundingRow[] = [];
  let startTime = sinceMs;
  let complete = false;
  for (let page = 0; page < FUNDING_MAX_PAGES; page++) {
    const r = await infoRequest({ type: "userFunding", user, startTime, endTime: end }, opts);
    if (!r.ok || !Array.isArray(r.data)) {
      if (page === 0) return { ok: false };
      break;
    }
    const batch = r.data as FundingRow[];
    let added = 0;
    for (const row of batch) {
      const key = `${row.time}|${row.delta?.coin}|${row.delta?.usdc}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      added++;
    }
    if (batch.length < FUNDING_PAGE) {
      complete = true;
      break;
    }
    if (added === 0) break;
    startTime = batch[batch.length - 1]!.time; // inclusive: rows of one hour share a time
  }
  const toTime = complete ? end : (rows.at(-1)?.time ?? end);
  return { ok: true, summary: summarizeFunding(rows, sinceMs, toTime, complete) };
}

/** Is the venue's total more than perps + spot by over 1% (and over $1)? Measured 2026-12-14 on HLP: $138M total, $2M in perps, the rest in its child vaults. */
export function valueGap(total: number | null, perp: number | null, spot: number | null): boolean {
  if (total === null || perp === null || spot === null) return false;
  const gap = total - (perp + spot);
  return gap > 1 && gap > total * 0.01;
}

/**
 * The latest fills without paying for 2,000 rows. `userFills` answers the
 * newest 2,000 and the venue charges weight per 20 rows, so the last day is
 * read first (`userFillsByTime`); only a quiet day falls back to `userFills`.
 * Newest first either way. null = could not be read.
 */
export async function readRecentFills(user: string, opts?: HlOpts, want = 5): Promise<RawFill[] | null> {
  const newestFirst = (rows: RawFill[]) => [...rows].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  const day = await softRead({ type: "userFillsByTime", user, startTime: Date.now() - 24 * 3_600_000 }, opts);
  if (day.ok && Array.isArray(day.data) && (day.data as RawFill[]).length >= want) return newestFirst(day.data as RawFill[]);
  const all = await softRead({ type: "userFills", user }, opts);
  if (all.ok && Array.isArray(all.data)) return newestFirst(all.data as RawFill[]);
  return day.ok && Array.isArray(day.data) ? newestFirst(day.data as RawFill[]) : null;
}

// ── Fees ─────────────────────────────────────────────────────────────────────

interface RawUserFees {
  dailyUserVlm?: { date: string; userCross: string; userAdd: string; exchange?: string }[];
  feeSchedule?: {
    cross?: string;
    add?: string;
    spotCross?: string;
    spotAdd?: string;
    tiers?: { vip?: { ntlCutoff: string; cross: string; add: string }[] };
  };
  userCrossRate?: string;
  userAddRate?: string;
  userSpotCrossRate?: string;
  userSpotAddRate?: string;
  activeReferralDiscount?: string;
  activeStakingDiscount?: { bpsOfMaxSupply?: string; discount?: string } | null;
  stakingLink?: unknown;
  trial?: unknown;
}

const pct = (rate: number | null): number | null => (rate === null ? null : round(rate * 100, 4));

/** The four rates an account pays. Taker = crossing the book, maker = resting. */
export function shapeFeeRates(f: RawUserFees) {
  return {
    perpTakerRate: f.userCrossRate ?? null,
    perpMakerRate: f.userAddRate ?? null,
    spotTakerRate: f.userSpotCrossRate ?? null,
    spotMakerRate: f.userSpotAddRate ?? null,
    perpTakerPct: pct(n(f.userCrossRate)),
    perpMakerPct: pct(n(f.userAddRate)),
    stakingDiscountPct: pct(n(f.activeStakingDiscount?.discount)),
    referralDiscountPct: pct(n(f.activeReferralDiscount)),
  };
}

export function shapeFees(f: RawUserFees, referral: unknown) {
  const days = f.dailyUserVlm ?? [];
  const last14 = days.slice(-14);
  const taker = sum(last14.map((d) => n(d.userCross)));
  const maker = sum(last14.map((d) => n(d.userAdd)));
  const volume = taker + maker;
  const tiers = f.feeSchedule?.tiers?.vip ?? [];
  const next = tiers.find((t) => (n(t.ntlCutoff) ?? Infinity) > volume) ?? null;
  const ref = (referral ?? null) as {
    referredBy?: { referrer?: string; code?: string } | null;
    cumVlm?: string;
    unclaimedRewards?: string;
    claimedRewards?: string;
    referrerState?: { stage?: string; data?: { code?: string; nReferrals?: number } };
  } | null;
  return {
    rates: shapeFeeRates(f),
    baseRates: {
      perpTakerRate: f.feeSchedule?.cross ?? null,
      perpMakerRate: f.feeSchedule?.add ?? null,
      spotTakerRate: f.feeSchedule?.spotCross ?? null,
      spotMakerRate: f.feeSchedule?.spotAdd ?? null,
    },
    volume14dUsd: round(volume, 2),
    takerVolume14dUsd: round(taker, 2),
    makerVolume14dUsd: round(maker, 2),
    volumeNote: "Sum of the last 14 daily rows the venue returned (the current UTC day included).",
    nextVolumeTier: next
      ? { atVolumeUsd: n(next.ntlCutoff), perpTakerRate: next.cross, perpMakerRate: next.add, volumeToGoUsd: round((n(next.ntlCutoff) ?? 0) - volume, 2) }
      : null,
    stakingDiscount: f.activeStakingDiscount
      ? { discountPct: pct(n(f.activeStakingDiscount.discount)), bpsOfMaxSupplyStaked: f.activeStakingDiscount.bpsOfMaxSupply ?? null }
      : null,
    referralDiscountPct: pct(n(f.activeReferralDiscount)),
    referral: ref
      ? {
          referredByCode: ref.referredBy?.code ?? null,
          ownCode: ref.referrerState?.data?.code ?? null,
          referrals: ref.referrerState?.data?.nReferrals ?? null,
          unclaimedRewardsUsd: ref.unclaimedRewards ?? null,
          claimedRewardsUsd: ref.claimedRewards ?? null,
        }
      : null,
    daily: last14.map((d) => ({ date: d.date, takerUsd: n(d.userCross), makerUsd: n(d.userAdd) })),
  };
}

// ── P&L series ───────────────────────────────────────────────────────────────

type Series = [number, string][];

export interface PnlSummary {
  points: { t: number; accountValueUsd: number | null; pnlUsd: number | null }[];
  start: { t: number; accountValueUsd: number | null; pnlUsd: number | null } | null;
  end: { t: number; accountValueUsd: number | null; pnlUsd: number | null } | null;
  change: { accountValueUsd: number | null; pnlUsd: number | null };
  best: { t: number; pnlUsd: number } | null;
  worst: { t: number; pnlUsd: number } | null;
  maxDrawdown: { usd: number; fromT: number; toT: number; pctOfValueAtPeak: number | null } | null;
  sourcePoints: number;
}

/**
 * Shrink the venue's account-value and P&L series to at most `maxPoints`
 * (first and last always kept) and work out the figures on the FULL series.
 * The drawdown is measured on the P&L curve, not on account value: a
 * withdrawal lowers account value without being a loss.
 */
export function summarizeSeries(av: Series, pnl: Series, maxPoints = 60): PnlSummary {
  const len = Math.max(av.length, pnl.length);
  const at = (i: number) => {
    const t = pnl[i]?.[0] ?? av[i]?.[0] ?? 0;
    return { t, accountValueUsd: r2(n(av[i]?.[1])), pnlUsd: r2(n(pnl[i]?.[1])) };
  };
  const all = Array.from({ length: len }, (_, i) => at(i));
  let points = all;
  if (len > maxPoints) {
    const picked = new Set<number>();
    for (let k = 0; k < maxPoints; k++) picked.add(Math.round((k * (len - 1)) / (maxPoints - 1)));
    points = [...picked].sort((a, b) => a - b).map((i) => all[i]!);
  }
  const start = all[0] ?? null;
  const end = all.at(-1) ?? null;
  let best: PnlSummary["best"] = null;
  let worst: PnlSummary["worst"] = null;
  let peak: { t: number; pnl: number; value: number | null } | null = null;
  let dd: PnlSummary["maxDrawdown"] = null;
  for (const p of all) {
    if (p.pnlUsd === null) continue;
    if (!best || p.pnlUsd > best.pnlUsd) best = { t: p.t, pnlUsd: p.pnlUsd };
    if (!worst || p.pnlUsd < worst.pnlUsd) worst = { t: p.t, pnlUsd: p.pnlUsd };
    if (!peak || p.pnlUsd > peak.pnl) peak = { t: p.t, pnl: p.pnlUsd, value: p.accountValueUsd };
    const fall = peak.pnl - p.pnlUsd;
    if (fall > 0 && (!dd || fall > dd.usd)) {
      dd = {
        usd: round(fall, 2),
        fromT: peak.t,
        toT: p.t,
        pctOfValueAtPeak: peak.value !== null && peak.value > 0 ? round((fall / peak.value) * 100, 2) : null,
      };
    }
  }
  const diff = (a: number | null | undefined, b: number | null | undefined) =>
    a === null || a === undefined || b === null || b === undefined ? null : round(a - b, 2);
  return {
    points,
    start,
    end,
    change: { accountValueUsd: diff(end?.accountValueUsd, start?.accountValueUsd), pnlUsd: diff(end?.pnlUsd, start?.pnlUsd) },
    best,
    worst,
    maxDrawdown: dd,
    sourcePoints: len,
  };
}

type PortfolioSeries = [string, { accountValueHistory?: Series; pnlHistory?: Series; vlm?: string }][];
export const PNL_PERIODS = ["day", "week", "month", "allTime"] as const;
export type PnlPeriod = (typeof PNL_PERIODS)[number];

// ── Order history ────────────────────────────────────────────────────────────

/** Why an order ended, in plain words (statuses per the venue's docs, read 2026-12-14). */
const STATUS_WORDS: Record<string, string> = {
  open: "Resting on the book.",
  filled: "Filled in full.",
  canceled: "Canceled by the account.",
  triggered: "Its trigger price was hit and it became a live order.",
  rejected: "Rejected when placed.",
  marginCanceled: "Canceled: not enough margin left to fill it.",
  vaultWithdrawalCanceled: "Canceled by a vault withdrawal.",
  openInterestCapCanceled: "Canceled: the market was at its open-interest cap.",
  selfTradeCanceled: "Canceled: it would have traded against the account's own order.",
  reduceOnlyCanceled: "Canceled: it was reduce-only and there was no position left to reduce.",
  siblingFilledCanceled: "Canceled: the other leg of its stop/target pair filled.",
  delistedCanceled: "Canceled: the market was delisted.",
  liquidatedCanceled: "Canceled: the account was liquidated.",
  scheduledCancel: "Canceled by the account's scheduled cancel (dead man's switch).",
  tickRejected: "Rejected: the price was not on the market's tick size.",
  minTradeNtlRejected: "Rejected: the order was worth less than the $10 minimum.",
  perpMarginRejected: "Rejected: not enough margin for the order.",
  reduceOnlyRejected: "Rejected: reduce-only, but it would have grown the position.",
  badAloPxRejected: "Rejected: a post-only order priced where it would have filled at once.",
  iocCancelRejected: "Rejected: an immediate-or-cancel order found nothing to fill at its limit price.",
  badTriggerPxRejected: "Rejected: the trigger price was on the wrong side of the market.",
  marketOrderNoLiquidityRejected: "Rejected: no liquidity for a market order.",
  positionIncreaseAtOpenInterestCapRejected: "Rejected: the market is at its open-interest cap, so positions cannot grow.",
  positionFlipAtOpenInterestCapRejected: "Rejected: the market is at its open-interest cap, so a position cannot flip sides.",
  tooAggressiveAtOpenInterestCapRejected: "Rejected: priced too aggressively while the market is at its open-interest cap.",
  openInterestIncreaseRejected: "Rejected: it would have pushed open interest past the cap.",
  insufficientSpotBalanceRejected: "Rejected: not enough spot balance.",
  oracleRejected: "Rejected: the price was too far from the oracle price.",
  perpMaxPositionRejected: "Rejected: it would have exceeded the largest position this market allows.",
};

export function orderOutcome(status: string): "open" | "filled" | "canceled" | "rejected" | "triggered" {
  if (status === "open" || status === "filled" || status === "triggered") return status;
  if (/rejected$/i.test(status)) return "rejected";
  return "canceled";
}

interface HistoricalOrder {
  order?: RawOrder;
  status?: string;
  statusTimestamp?: number;
}

/**
 * `historicalOrders` answers one row PER STATUS CHANGE, newest first (measured
 * 2026-12-14: 2,000 rows held 1,001 orders, most as an "open" row plus a
 * "filled" row). Keep each order's final row: the latest, and never "open"
 * when a later status exists.
 */
export function finalOrderStates(rows: HistoricalOrder[]): HistoricalOrder[] {
  const by = new Map<number | string, HistoricalOrder>();
  for (const row of rows) {
    const key = row.order?.oid ?? `${row.order?.coin}|${row.order?.timestamp}`;
    const have = by.get(key);
    if (!have) {
      by.set(key, row);
      continue;
    }
    const newer = (row.statusTimestamp ?? 0) > (have.statusTimestamp ?? 0);
    const sameTime = (row.statusTimestamp ?? 0) === (have.statusTimestamp ?? 0);
    if (newer || (sameTime && have.status === "open" && row.status !== "open")) by.set(key, row);
  }
  return [...by.values()].sort((a, b) => (b.statusTimestamp ?? 0) - (a.statusTimestamp ?? 0));
}

export function shapeHistoricalOrder(row: HistoricalOrder) {
  const o = row.order ?? {};
  const status = row.status ?? "unknown";
  const orig = n(o.origSz);
  const left = n(o.sz);
  return {
    ...shapeOrder(o),
    filledSize: orig !== null && left !== null ? String(round(orig - left, 8)) : null,
    status,
    outcome: orderOutcome(status),
    why: STATUS_WORDS[status] ?? null,
    statusTimestamp: row.statusTimestamp ?? null,
  };
}

export interface Twap {
  time?: number;
  twapId?: number;
  state?: { coin?: string; side?: string; sz?: string; executedSz?: string; executedNtl?: string; minutes?: number; reduceOnly?: boolean; randomize?: boolean; timestamp?: number };
  status?: { status?: string; description?: string };
}

/** One row per TWAP: its latest, and never "activated" when an ending row exists. Newest first. */
export function finalTwapStates(rows: Twap[]): Twap[] {
  const by = new Map<number | string, Twap>();
  for (const row of rows) {
    const key = row.twapId ?? `${row.state?.coin}|${row.state?.timestamp}`;
    const have = by.get(key);
    if (!have) {
      by.set(key, row);
      continue;
    }
    const ended = (t: Twap) => t.status?.status !== "activated";
    if ((ended(row) && !ended(have)) || (ended(row) === ended(have) && (row.time ?? 0) > (have.time ?? 0))) by.set(key, row);
  }
  return [...by.values()].sort((a, b) => (b.state?.timestamp ?? 0) - (a.state?.timestamp ?? 0));
}

// ── The tools ────────────────────────────────────────────────────────────────

const softRead = (body: Record<string, unknown>, opts?: HlOpts): Promise<HlResult> =>
  infoRequest(body, opts).catch((): HlResult => ({ ok: false, status: 502, data: null }));

/**
 * The positions that fit one answer. An account with more positions than fit
 * (about 60) gets its largest by value, and a count of the rest, instead of a
 * clipped string nobody can parse.
 */
export function fitPositions(positions: EnrichedPosition[], rest: unknown): { listed: EnrichedPosition[]; notListed: number } {
  const room = roomFor(rest);
  if (rowsThatFit(positions, room).length === positions.length) return { listed: positions, notListed: 0 };
  const bySize = [...positions].sort((a, b) => Math.abs(b.valueUsd ?? 0) - Math.abs(a.valueUsd ?? 0));
  const listed = rowsThatFit(bySize, room);
  return { listed, notListed: positions.length - listed.length };
}
const notListedNote = (n: number) =>
  `${n} smaller positions are not listed, to keep this answer inside its size limit: the largest by value are. Totals and counts include all of them. Pass coin to the positions tool to read one.`;

export const accountQueries = {
  /** Only the enriched positions, every dex. 12 reads of weight 2. */
  positions: async (args: { user: string; coin?: string }, opts?: HlOpts): Promise<HlResult> => {
    const { main, states, unread } = await allStates(args.user, opts);
    if (!main.ok) return main;
    let positions = enrichStates(states);
    if (args.coin) {
      const want = args.coin.trim().toUpperCase();
      positions = positions.filter((p) => p.coin.toUpperCase() === want || p.coin.toUpperCase().endsWith(`:${want}`));
    }
    const rest = {
      totals: {
        notionalUsd: r2(sum(positions.map((p) => p.valueUsd))),
        unrealizedPnlUsd: r2(sum(positions.map((p) => p.unrealizedPnlUsd))),
        marginUsedUsd: r2(sum(positions.map((p) => p.marginUsedUsd))),
        fundingPaidSinceOpenUsd: r2(sum(positions.map((p) => p.fundingPaidSinceOpenUsd))),
      },
      dexes: states.filter((s) => s.dex === MAIN_DEX || holdsSomething(s)).map(summarizeDex),
      ...(unread.length > 0 ? { unread, note: `Could not read: ${unread.join(", ")}. Positions there, if any, are missing.` } : {}),
    };
    const fit = fitPositions(positions, { user: args.user, ...rest });
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        count: positions.length,
        positions: fit.listed,
        ...(fit.notListed > 0 ? { positionsNotListed: fit.notListed, positionsNote: notListedNote(fit.notListed) } : {}),
        ...rest,
      },
    };
  },

  /**
   * The whole account in one call. Fail-soft per part: a part that could not
   * be read is null (or empty) AND named in `unread[]`, never silently zero.
   * Cost against the venue's 1,200-weight-a-minute limit: about 130 for a
   * quiet account, up to about 300 for a very busy one (fills and funding are
   * charged per 20 rows returned, which is why both are read in bounded windows).
   */
  account: async (args: { user: string }, opts?: HlOpts): Promise<HlResult> => {
    const user = args.user;
    // Positions first: how many there are decides how much funding fits in one call.
    const stateSet = await allStates(user, opts);
    const openPositions = stateSet.states.reduce((a, st) => a + (st.state.assetPositions ?? []).length, 0);
    const fundingHours = fundingWindowHours(openPositions);
    const [spot, series, mode, orders, fills, funding, fees, mids, spotMeta] = await Promise.all([
      softRead({ type: "spotClearinghouseState", user }, opts),
      softRead({ type: "portfolio", user }, opts),
      softRead({ type: "userAbstraction", user }, opts),
      softRead({ type: "frontendOpenOrders", user, dex: "ALL_DEXS" }, opts),
      readRecentFills(user, opts),
      readFunding(user, Date.now() - fundingHours * 3_600_000, opts).catch(() => ({ ok: false as const })),
      softRead({ type: "userFees", user }, opts),
      softRead({ type: "allMids" }, opts),
      spotSnapshot(opts).catch(() => null),
    ]);
    const unread: string[] = [];
    const { main, states } = stateSet;
    if (!main.ok) unread.push("main-book positions and margin");
    unread.push(...stateSet.unread.map((d) => `positions on ${d}`));

    const positions = enrichStates(states);
    const dexes = states.filter((s) => s.dex === MAIN_DEX || holdsSomething(s)).map(summarizeDex);
    const perpValue = main.ok ? sum(dexes.map((d) => d.accountValueUsd)) : null;
    const marginUsed = main.ok ? sum(dexes.map((d) => d.marginUsedUsd)) : null;
    const notional = main.ok ? sum(dexes.map((d) => d.notionalUsd)) : null;
    const unrealized = main.ok ? sum(positions.map((p) => p.unrealizedPnlUsd)) : null;

    const accountMode = mode.ok && typeof mode.data === "string" ? mode.data : null;
    if (accountMode === null) unread.push("account mode");

    // Spot balances, priced. A token is priced through its USDC pair's mid.
    let spotOut: {
      balances: { coin: string; total: string; hold: string; px: number | null; usdValue: number | null }[];
      totalUsd: number | null;
      unpriced: string[];
    } | null = null;
    if (spot.ok && spot.data) {
      const midMap = mids.ok && mids.data ? (mids.data as Record<string, string>) : null;
      const pairByToken = new Map<number, string>();
      for (const pair of spotMeta?.universe ?? []) {
        if (pair.tokens[1] === 0 && !pairByToken.has(pair.tokens[0])) pairByToken.set(pair.tokens[0], pair.name);
      }
      const unpriced: string[] = [];
      const balances = ((spot.data as { balances?: { coin: string; token?: number; total: string; hold?: string }[] }).balances ?? [])
        .filter((b) => Number(b.total) !== 0)
        .map((b) => {
          let price: number | null = null;
          if (b.coin === "USDC") price = 1;
          else if (midMap && typeof b.token === "number") price = n(midMap[pairByToken.get(b.token) ?? ""]);
          const total = n(b.total);
          if (price === null) unpriced.push(b.coin);
          return {
            coin: b.coin,
            total: b.total,
            hold: b.hold ?? "0",
            px: px(price),
            usdValue: price !== null && total !== null ? r2(price * total) : null,
          };
        })
        .sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0));
      if (!midMap || !spotMeta) unread.push("spot prices");
      spotOut = { balances: balances.slice(0, 25), totalUsd: r2(sum(balances.map((b) => b.usdValue))), unpriced };
    } else unread.push("spot balances");

    // P&L and volume per period, and the venue's own figure for total value.
    let pnl: Record<string, { pnlUsd: number | null; volumeUsd: number | null }> | null = null;
    let totalValue: number | null = null;
    if (series.ok && Array.isArray(series.data)) {
      pnl = {};
      for (const [period, d] of series.data as PortfolioSeries) {
        if (!(PNL_PERIODS as readonly string[]).includes(period)) continue;
        pnl[period] = { pnlUsd: r2(n(d?.pnlHistory?.at(-1)?.[1])), volumeUsd: r2(n(d?.vlm)) };
        if (period === "day") totalValue = r2(n(d?.accountValueHistory?.at(-1)?.[1]));
      }
    } else unread.push("P&L by period");

    const mainState = main.ok ? (main.data as ClearinghouseState) : null;
    const spotFree = spot.ok ? freeSpotUsdc(spot.data) : null;
    const available = mainState
      ? availableToTradeUsd({ perpWithdrawable: mainState.withdrawable, accountMode, spotUsdcFree: spotFree })
      : null;
    const basis = totalValue !== null && totalValue > 0 ? totalValue : perpValue;

    let openOrders: { count: number; first: ReturnType<typeof shapeOrder>[] } | null = null;
    if (orders.ok && Array.isArray(orders.data)) {
      const list = orders.data as RawOrder[];
      openOrders = { count: list.length, first: list.slice(0, 5).map(shapeOrder) };
    } else unread.push("open orders");

    let recentFills: ReturnType<typeof shapeFill>[] | null = null;
    if (fills) recentFills = fills.slice(0, 5).map(shapeFill);
    else unread.push("fills");

    if (!funding.ok) unread.push("funding paid and received");
    if (!fees.ok || !fees.data) unread.push("fee rates");

    const data: Record<string, unknown> = {
        user,
        accountMode,
        value: {
          // The venue's own total (its portfolio series, latest point): perps on every dex plus spot.
          totalUsd: totalValue,
          perpUsd: r2(perpValue),
          spotUsd: spotOut?.totalUsd ?? null,
          ...(spotBacksPerps(accountMode)
            ? { note: "This account margins its perps from spot USDC, so perpUsd is money already counted in spotUsd: do not add them. totalUsd is the venue's figure." }
            : valueGap(totalValue, perpValue, spotOut?.totalUsd ?? null)
              ? { note: "totalUsd is the venue's figure and is more than perpUsd + spotUsd. The rest is not broken out here; it can be money held in vaults (see the vaults tool)." }
              : {}),
        },
        availableToTradeUsd: r2(available),
        withdrawableUsd: mainState ? r2(n(mainState.withdrawable)) : null,
        margin: {
          usedUsd: r2(marginUsed),
          usedPctOfValue: marginUsed !== null && basis !== null && basis > 0 ? round((marginUsed / basis) * 100, 2) : null,
          notionalUsd: r2(notional),
          // Total position value over account value: 2 means every $1 carries $2 of positions.
          accountLeverage: notional !== null && basis !== null && basis > 0 ? round(notional / basis, 2) : null,
        },
        unrealizedPnlUsd: r2(unrealized),
        pnl,
        positionCount: positions.length,
        positions: [] as EnrichedPosition[],
        dexes,
        openOrders,
        recentFills,
        // Funding over the last 7 days. For an account with many positions the
        // window is shorter (see `windowHours`): the newest hours that fit one call.
        funding: funding.ok
          ? {
              ...funding.summary,
              ...(fundingHours < WEEK_HOURS && !funding.summary.note
                ? { note: `With ${openPositions} open positions, 7 days of funding is too many rows for one call: this is the last ${fundingHours} hours. Each position's fundingPaidSinceOpenUsd covers its whole life.` }
                : {}),
            }
          : null,
        fees: fees.ok && fees.data ? shapeFeeRates(fees.data as RawUserFees) : null,
        spot: spotOut,
        unread,
        ...(unread.length > 0 ? { note: `Could not read: ${unread.join("; ")}. Those parts are null here, not zero.` } : {}),
        ...(unread.length === 0 && positions.length === 0 && !totalValue && !perpValue && (spotOut?.balances.length ?? 0) === 0 && (recentFills?.length ?? 0) === 0 && (openOrders?.count ?? 0) === 0
          ? { noAccount: true, noAccountNote: "This address holds nothing on Hyperliquid and has no fills or orders: the zeros above are what the venue returned for an address it has no account for." }
          : {}),
    };
    // Positions go in last, as many as fit: the rest of the answer is never pushed out.
    const fit = fitPositions(positions, data);
    data.positions = fit.listed;
    if (fit.notListed > 0) {
      data.positionsNotListed = fit.notListed;
      data.positionsNote = notListedNote(fit.notListed);
    }
    return { ok: true, status: 200, data };
  },

  /** Account value and P&L over a period, at most 60 points, with the summary figures. */
  pnl: async (
    args: { user: string; period?: PnlPeriod; scope?: "all" | "perp" },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const r = await infoRequest({ type: "portfolio", user: args.user }, opts);
    if (!r.ok) return r;
    if (!Array.isArray(r.data)) return { ok: false, status: 502, data: "unexpected portfolio shape" };
    const period = args.period ?? "week";
    const scope = args.scope ?? "all";
    const key = scope === "perp" ? `perp${period[0]!.toUpperCase()}${period.slice(1)}` : period;
    const entry = (r.data as PortfolioSeries).find(([p]) => p === key)?.[1];
    if (!entry) return { ok: false, status: 404, data: `The venue returned no "${key}" series for this address.` };
    const summary = summarizeSeries(entry.accountValueHistory ?? [], entry.pnlHistory ?? [], 60);
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        period,
        scope,
        volumeUsd: r2(n(entry.vlm)),
        ...summary,
        note: "pnlUsd is cumulative P&L inside the period (it starts near 0). accountValueUsd also moves with deposits and withdrawals, so the drawdown is measured on pnlUsd.",
      },
    };
  },

  /** Fee rates, discounts, 14-day volume. */
  fees: async (args: { user: string }, opts?: HlOpts): Promise<HlResult> => {
    const [fees, referral] = await Promise.all([
      infoRequest({ type: "userFees", user: args.user }, opts),
      softRead({ type: "referral", user: args.user }, opts),
    ]);
    if (!fees.ok) return fees;
    if (!fees.data || typeof fees.data !== "object") return { ok: false, status: 502, data: "unexpected userFees shape" };
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        ...shapeFees(fees.data as RawUserFees, referral.ok ? referral.data : null),
        ...(referral.ok ? {} : { unread: ["referral state"] }),
      },
    };
  },

  /** Recent orders with their FINAL status and the reason in words. */
  orderHistory: async (
    args: { user: string; first?: number; coin?: string; outcome?: "open" | "filled" | "canceled" | "rejected" | "triggered" },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const r = await infoRequest({ type: "historicalOrders", user: args.user }, opts);
    if (!r.ok) return r;
    const rows = Array.isArray(r.data) ? (r.data as HistoricalOrder[]) : [];
    let orders = finalOrderStates(rows).map(shapeHistoricalOrder);
    const counts: Record<string, number> = {};
    for (const o of orders) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1;
    if (args.coin) {
      const want = args.coin.trim().toUpperCase();
      orders = orders.filter((o) => (o.coin ?? "").toUpperCase() === want || (o.coin ?? "").toUpperCase().endsWith(`:${want}`));
    }
    if (args.outcome) orders = orders.filter((o) => o.outcome === args.outcome);
    const first = Math.min(args.first ?? 25, 100);
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        ordersRead: Object.values(counts).reduce((a, b) => a + b, 0),
        byOutcome: counts,
        matched: orders.length,
        orders: orders.slice(0, first),
        note: "The venue keeps the most recent 2,000 status rows: this is that window, one row per order, newest first.",
      },
    };
  },

  /** TWAP orders and their slice fills. */
  twap: async (args: { user: string; first?: number }, opts?: HlOpts): Promise<HlResult> => {
    const [history, slices] = await Promise.all([
      infoRequest({ type: "twapHistory", user: args.user }, opts),
      softRead({ type: "userTwapSliceFills", user: args.user }, opts),
    ]);
    if (!history.ok) return history;
    const first = Math.min(args.first ?? 10, 50);
    // Measured 2026-12-14: `twapHistory` answers one row PER STATUS CHANGE
    // (2,000 rows held 1,001 TWAPs: an "activated" row with executedSz 0, then
    // a "finished" / "terminated" / "error" row with the totals), and `time`
    // is in seconds. Keep each TWAP's last row.
    const rows = finalTwapStates(Array.isArray(history.data) ? (history.data as Twap[]) : []);
    const sliceRows = slices.ok && Array.isArray(slices.data) ? (slices.data as { fill?: RawFill; twapId?: number }[]) : [];
    const sliced = new Map<number, { count: number; size: number; notional: number }>();
    for (const s of sliceRows) {
      if (typeof s.twapId !== "number") continue;
      const slot = sliced.get(s.twapId) ?? { count: 0, size: 0, notional: 0 };
      const size = n(s.fill?.sz) ?? 0;
      slot.count++;
      slot.size += size;
      slot.notional += size * (n(s.fill?.px) ?? 0);
      sliced.set(s.twapId, slot);
    }
    const twaps = rows.slice(0, first).map((t) => {
      const running = t.status?.status === "activated";
      const fromSlices = typeof t.twapId === "number" ? sliced.get(t.twapId) : undefined;
      const size = n(t.state?.sz);
      // A running TWAP's row is its state at activation (executed 0): its
      // progress is the sum of the slice fills read for it.
      const done = running ? (fromSlices?.size ?? 0) : n(t.state?.executedSz);
      const ntl = running ? (fromSlices?.notional ?? 0) : n(t.state?.executedNtl);
      return {
        twapId: t.twapId ?? null,
        coin: t.state?.coin ?? null,
        side: t.state?.side === "B" ? "buy" : t.state?.side === "A" ? "sell" : null,
        size: t.state?.sz ?? null,
        executedSize: done === null ? null : String(round(done, 8)),
        executedPct: size && done !== null ? round((done / size) * 100, 2) : null,
        executedNotionalUsd: r2(ntl),
        avgPx: ntl !== null && done ? px(ntl / done) : null,
        ...(running ? { executedFrom: "slice fills read (the venue reports totals only when a TWAP ends)" } : {}),
        minutes: t.state?.minutes ?? null,
        reduceOnly: t.state?.reduceOnly ?? null,
        randomize: t.state?.randomize ?? null,
        startedAt: t.state?.timestamp ?? null,
        status: t.status?.status ?? null, // activated (running), finished, terminated (canceled), error
        statusDetail: t.status?.description ?? null,
        sliceFillsRead: fromSlices?.count ?? 0,
      };
    });
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        count: rows.length,
        running: rows.filter((t) => t.status?.status === "activated").length,
        twaps,
        recentSliceFills: sliceRows.slice(0, first).map((s) => ({ twapId: s.twapId ?? null, ...shapeFill(s.fill ?? {}) })),
        ...(slices.ok ? {} : { unread: ["slice fills"] }),
      },
    };
  },
};
