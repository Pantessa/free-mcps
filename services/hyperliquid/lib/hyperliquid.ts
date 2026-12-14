// Hyperliquid public API client. app.hyperliquid.xyz is the app;
// api.hyperliquid.xyz is the API — a single free, public POST endpoint
// (`/info`, body `{"type": ...}`), NO auth required. Rate limits are per-IP
// and weight-based (1200/min; l2Book/allMids/clearinghouseState weigh 2, the
// meta + history types weigh 20 — hence the meta caches below).
//
// We call the HTTP API directly (same ethos as the snapshot sibling — raw
// fetch, zero SDK deps); the tool surface and request-type coverage are
// modeled on @nktkas/hyperliquid, the best-maintained TS SDK.

const API_URL = () => process.env.HYPERLIQUID_API_URL ?? "https://api.hyperliquid.xyz";
export const WS_URL = () => process.env.HYPERLIQUID_WS_URL ?? "wss://api.hyperliquid.xyz/ws";

// Cap payloads returned through MCP so a huge response can't blow up the
// agent's context. Clipping happens at the TOOL layer (after shaping) — the
// raw meta responses legitimately exceed this and are consumed internally.
const MAX_RESPONSE_CHARS = 24_000;

// Injectable seam for tests — production passes nothing (global fetch).
export interface HlOpts {
  fetchImpl?: typeof fetch;
}

export interface HlResult {
  ok: boolean;
  status: number;
  data: unknown;
}

/** Clip an already-shaped payload to the MCP size budget. */
export function clip(data: unknown): unknown {
  if (typeof data === "string") return data;
  const serialized = JSON.stringify(data);
  if (serialized.length <= MAX_RESPONSE_CHARS) return data;
  return {
    note: `Response truncated to ~${MAX_RESPONSE_CHARS} chars — narrow your filters (fewer coins, lower first/depth, shorter time window). \`preview\` is a raw (clipped) JSON string.`,
    preview: serialized.slice(0, MAX_RESPONSE_CHARS),
  };
}

/**
 * Room left under the response clip, in characters, for rows this version
 * ADDS to an answer that 0.1.0 already gave. An answer that fit in 0.1.0 must
 * not turn into a clipped `preview` string because builder-dex rows were
 * added to it: the added rows are cut to this room instead, and the answer
 * says how many were left out.
 */
const ADDED_ROWS_MARGIN = 600;
export function roomFor(base: unknown): number {
  return MAX_RESPONSE_CHARS - ADDED_ROWS_MARGIN - JSON.stringify(base).length;
}

/** The leading rows that fit in `room` characters of JSON (each row costs its length plus a comma). */
export function rowsThatFit<T>(rows: T[], room: number): T[] {
  let used = 0;
  let i = 0;
  for (; i < rows.length; i++) {
    used += JSON.stringify(rows[i]).length + 1;
    if (used > room) break;
  }
  return rows.slice(0, i);
}

/** POST a request to the Hyperliquid `/info` endpoint. No auth, no key. */
export async function infoRequest(
  body: Record<string, unknown>,
  opts?: HlOpts,
): Promise<HlResult> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const res = await doFetch(`${API_URL()}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  if (res.status === 429) lastRateLimitedAt = Date.now();
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { ok: res.ok, status: res.status, data: parsed };
}

// When the venue last answered 429 (past 1,200 weight a minute per IP it
// answers 429 with body `null`; measured 2026-12-14). A tool that failed just
// after one says so, whatever words its own error carries: a rate-limited
// read otherwise looks like "could not be read" or "unknown".
let lastRateLimitedAt = 0;
export const rateLimitedWithin = (ms: number): boolean => lastRateLimitedAt > 0 && Date.now() - lastRateLimitedAt <= ms;
export const RATE_LIMIT_HELP =
  "The venue's rate limit for this server was reached moments ago, which is the likely cause. Wait about a minute and call again; nothing is wrong with the request.";

// ── API shapes (fields verified against the live API, 2026-07-06) ───────────

export interface PerpAsset {
  name: string; // "BTC" on the main book, "xyz:TSLA" on a builder dex
  szDecimals: number;
  maxLeverage: number;
  isDelisted?: boolean;
  onlyIsolated?: boolean;
  marginTableId?: number;
  marginMode?: string;
  growthMode?: string;
  deployerFeeScale?: string;
}
export interface MarginTier {
  lowerBound: string;
  maxLeverage: number;
}
export interface PerpCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium: string | null;
  oraclePx: string;
  markPx: string;
  midPx: string | null;
  impactPxs: string[] | null;
}
export interface SpotToken {
  name: string;
  index: number;
  szDecimals?: number;
  tokenId?: string;
  isCanonical?: boolean;
}
export interface SpotPair {
  name: string; // "PURR/USDC" (canonical) or "@12"
  tokens: [number, number];
  index: number;
  isCanonical?: boolean;
}
export interface SpotCtx {
  coin: string; // native pair name, "@12" style
  markPx: string;
  midPx: string | null;
  prevDayPx: string;
  dayNtlVlm: string;
  circulatingSupply?: string;
}

const num = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const pctChange24h = (now: string | null | undefined, prev: string | null | undefined): number | null => {
  const a = num(now);
  const b = num(prev);
  if (a === null || b === null || b === 0) return null;
  return Math.round(((a - b) / b) * 10_000) / 100;
};

export const isEvmAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

// ── Meta caches ──────────────────────────────────────────────────────────────
// metaAndAssetCtxs / spotMetaAndAssetCtxs weigh 20 of the 1200/min budget.
// The META half (which assets exist) changes only when assets (de)list, so it
// is good for minutes. The CTX half is prices, funding and volume: before
// 2026-12-14 it sat in the same 5-minute cache, so `markets` could answer with
// a mark price five minutes old. Contexts now have their own short lifetime.

const META_TTL_MS = 5 * 60_000;
/** Lifetime of the price half (mark, funding, volume) of a context read. */
export const CTX_TTL_MS = 15_000;
/** Lifetime tolerated by the wide scans (every dex at once: 11 reads x weight 20). */
export const SCAN_TTL_MS = 60_000;
/** Spot meta + contexts are one large read (1,200 pairs): a little longer. */
const SPOT_TTL_MS = 30_000;

/** The main order book's name wherever a tool reports or accepts a `dex`. */
export const MAIN_DEX = "main";

/** Test seam: drop the per-instance meta caches. */
export function clearMetaCaches(): void {
  lastRateLimitedAt = 0;
  ctxCache.clear();
  spotCache = null;
  registryCache = null;
}

export interface PerpMetaCache {
  at: number;
  dex: string;
  universe: PerpAsset[];
  ctxs: PerpCtx[];
  marginTables: Map<number, MarginTier[]>;
}
const ctxCache = new Map<string, PerpMetaCache>();

const marginTableMap = (raw: unknown): Map<number, MarginTier[]> => {
  const out = new Map<number, MarginTier[]>();
  if (!Array.isArray(raw)) return out;
  for (const row of raw as [number, { marginTiers?: MarginTier[] }][]) {
    if (Array.isArray(row) && typeof row[0] === "number") out.set(row[0], row[1]?.marginTiers ?? []);
  }
  return out;
};

/**
 * Universe + live contexts of ONE perp dex. `dex` is "main" or a builder-dex
 * name ("xyz"). Measured 2026-12-14: `metaAndAssetCtxs` takes a `dex` field and
 * answers `[{universe, marginTables, collateralToken}, ctxs[]]`; an unknown dex
 * answers HTTP 500 with body `null`.
 */
export async function perpDexCtxs(
  dex: string,
  opts?: HlOpts,
  maxAgeMs: number = CTX_TTL_MS,
): Promise<PerpMetaCache | HlResult> {
  const hit = ctxCache.get(dex);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit;
  const r = await infoRequest(
    dex === MAIN_DEX ? { type: "metaAndAssetCtxs" } : { type: "metaAndAssetCtxs", dex },
    opts,
  );
  if (!r.ok) return r;
  const [meta, ctxs] = (r.data ?? []) as [{ universe: PerpAsset[]; marginTables?: unknown }, PerpCtx[]];
  if (!meta?.universe || !Array.isArray(ctxs)) {
    return { ok: false, status: 502, data: "unexpected metaAndAssetCtxs shape" };
  }
  const fresh: PerpMetaCache = {
    at: Date.now(),
    dex,
    universe: meta.universe,
    ctxs,
    marginTables: marginTableMap(meta.marginTables),
  };
  ctxCache.set(dex, fresh);
  return fresh;
}

const perpMetaAndCtxs = (opts?: HlOpts) => perpDexCtxs(MAIN_DEX, opts);

// ── Builder dexes (HIP-3) ────────────────────────────────────────────────────
// Measured 2026-12-14: `perpDexs` answers `[null, {name, fullName, deployer,
// ...}, ...]` (the leading null is the main book) and `allPerpMetas` answers
// one `{universe, marginTables, collateralToken}` per dex in the SAME order,
// 11 in all (main + xyz, flx, vntl, hyna, km, abcd, cash, para, mkts, io).
// Builder-dex coins are named `dex:TICKER` ("xyz:TSLA"); the dex part is lower
// case and the API is case sensitive (`XYZ:TSLA` answers 500 null).

export interface DexEntry {
  name: string;
  fullName: string;
  /** Spot token index the dex margins in (0 = USDC; 360 USDH, 235 USDE, 268 USDT0 seen). */
  collateralToken: number | null;
  universe: PerpAsset[];
}
interface RegistryCache {
  at: number;
  dexes: DexEntry[];
}
let registryCache: RegistryCache | null = null;

/**
 * The builder dexes and what each lists. Fail-soft: `ok:false` with no dexes
 * when the venue could not be read, so the main-book tools keep working and a
 * caller can say the builder dexes went unread instead of pretending none exist.
 */
export async function dexRegistry(opts?: HlOpts): Promise<{ ok: boolean; dexes: DexEntry[] }> {
  if (registryCache && Date.now() - registryCache.at < META_TTL_MS) return { ok: true, dexes: registryCache.dexes };
  let list: HlResult;
  let metas: HlResult;
  try {
    [list, metas] = await Promise.all([
      infoRequest({ type: "perpDexs" }, opts),
      infoRequest({ type: "allPerpMetas" }, opts),
    ]);
  } catch {
    return { ok: false, dexes: [] };
  }
  if (!list.ok || !metas.ok || !Array.isArray(list.data) || !Array.isArray(metas.data)) {
    return { ok: false, dexes: [] };
  }
  const names = list.data as ({ name?: string; fullName?: string } | null)[];
  const universes = metas.data as { universe?: PerpAsset[]; collateralToken?: number }[];
  const dexes: DexEntry[] = [];
  names.forEach((d, i) => {
    if (!d || typeof d.name !== "string") return; // index 0 is the main book
    dexes.push({
      name: d.name,
      fullName: d.fullName ?? d.name,
      collateralToken: typeof universes[i]?.collateralToken === "number" ? universes[i]!.collateralToken! : null,
      universe: (universes[i]?.universe ?? []).filter((a) => a.name.startsWith(`${d.name}:`)),
    });
  });
  registryCache = { at: Date.now(), dexes };
  return { ok: true, dexes };
}

/** Does the dex list at least one market that is not delisted? */
export const dexIsLive = (d: DexEntry): boolean => d.universe.some((a) => !a.isDelisted);

/** "xyz:TSLA" -> "xyz"; "BTC" -> "main". */
export const dexOfCoin = (coin: string): string => (coin.includes(":") ? coin.split(":")[0]! : MAIN_DEX);
/** "xyz:TSLA" -> "TSLA"; "BTC" -> "BTC". */
export const tickerOfCoin = (coin: string): string => (coin.includes(":") ? coin.slice(coin.indexOf(":") + 1) : coin);

export interface SpotMaps {
  /** native pair name ("@N" or "PURR/USDC") → display name "TOKEN/USDC" */
  displayByPair: Map<string, string>;
  /** UPPERCASED display name AND bare token name → native pair name */
  pairByAlias: Map<string, string>;
}

interface SpotMetaCache {
  at: number;
  universe: SpotPair[];
  tokens: SpotToken[];
  ctxs: SpotCtx[];
  maps: SpotMaps;
}
let spotCache: SpotMetaCache | null = null;

/** Spot meta + contexts (cached), for the tools that price spot balances. */
export async function spotSnapshot(opts?: HlOpts): Promise<SpotMetaCache | null> {
  const r = await spotMetaAndCtxs(opts);
  return isErr(r) ? null : (r as SpotMetaCache);
}
export type { SpotMetaCache };

export function buildSpotMaps(universe: SpotPair[], tokens: SpotToken[]): SpotMaps {
  const displayByPair = new Map<string, string>();
  const pairByAlias = new Map<string, string>();
  for (const pair of universe) {
    const base = tokens[pair.tokens[0]]?.name ?? pair.name;
    const quote = tokens[pair.tokens[1]]?.name ?? "USDC";
    const display = pair.name.includes("/") ? pair.name : `${base}/${quote}`;
    displayByPair.set(pair.name, display);
    pairByAlias.set(display.toUpperCase(), pair.name);
    // Bare token alias ("PURR" → its USDC pair) — first pair wins.
    const bare = base.toUpperCase();
    if (!pairByAlias.has(bare)) pairByAlias.set(bare, pair.name);
  }
  return { displayByPair, pairByAlias };
}

async function spotMetaAndCtxs(opts?: HlOpts): Promise<SpotMetaCache | HlResult> {
  if (spotCache && Date.now() - spotCache.at < SPOT_TTL_MS) return spotCache;
  const r = await infoRequest({ type: "spotMetaAndAssetCtxs" }, opts);
  if (!r.ok) return r;
  const [meta, ctxs] = r.data as [{ universe: SpotPair[]; tokens: SpotToken[] }, SpotCtx[]];
  if (!meta?.universe || !meta?.tokens || !Array.isArray(ctxs)) {
    return { ok: false, status: 502, data: "unexpected spotMetaAndAssetCtxs shape" };
  }
  spotCache = {
    at: Date.now(),
    universe: meta.universe,
    tokens: meta.tokens,
    ctxs,
    maps: buildSpotMaps(meta.universe, meta.tokens),
  };
  return spotCache;
}

const isErr = (v: unknown): v is HlResult =>
  typeof v === "object" && v !== null && "ok" in v && (v as HlResult).ok === false;

export interface ResolvedCoin {
  /** The exact name the API expects ("ETH", "xyz:TSLA", "@107", "#538920"). */
  coin: string;
  display: string;
  kind: "perp" | "spot" | "outcome";
  /** Perps only: "main" or the builder dex the market trades on. */
  dex?: string;
  /** Set when a bare name had to be matched to a builder dex or a spot pair. */
  note?: string;
}

const usdShort = (n: number): string =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`;

/**
 * Resolve a human coin name to what the API expects:
 * - main-book perps pass through, case-normalized ("eth" -> "ETH", "kpepe" -> "kPEPE")
 * - builder-dex perps resolve in any case ("XYZ:tsla" -> "xyz:TSLA")
 * - spot pairs/tokens resolve to the native "@N" name ("HYPE/USDC")
 * - outcome keys ("#538920") pass through
 * - a BARE name that is not a main-book perp ("TSLA") goes to wherever it
 *   trades the most today, a builder dex or a spot pair, and `note` says which
 *   and what else carries the name.
 * Returns null if nothing on the venue carries the name.
 */
export async function resolveCoin(coin: string, opts?: HlOpts): Promise<ResolvedCoin | null> {
  const raw = coin.trim();
  const upper = raw.toUpperCase();
  if (/^#\d+$/.test(raw)) return { coin: raw, display: raw, kind: "outcome" };

  // "dex:TICKER": a builder-dex perp, named outright.
  if (raw.includes(":") && !raw.includes("/")) {
    const dexName = raw.slice(0, raw.indexOf(":")).toLowerCase();
    const ticker = raw.slice(raw.indexOf(":") + 1).toUpperCase();
    const reg = await dexRegistry(opts);
    const entry = reg.dexes.find((d) => d.name.toLowerCase() === dexName);
    let asset = entry?.universe.find((a) => tickerOfCoin(a.name).toUpperCase() === ticker);
    if (!asset && (!reg.ok || (entry && entry.universe.length === 0))) {
      // The registry went unread: ask the dex itself before giving up.
      const direct = await perpDexCtxs(dexName, opts);
      if (!isErr(direct)) asset = (direct as PerpMetaCache).universe.find((a) => tickerOfCoin(a.name).toUpperCase() === ticker);
    }
    return asset ? { coin: asset.name, display: asset.name, kind: "perp", dex: dexOfCoin(asset.name) } : null;
  }

  const looksSpot = upper.includes("/") || upper.startsWith("@");
  if (!looksSpot) {
    const perps = await perpMetaAndCtxs(opts);
    if (!isErr(perps)) {
      const exact = (perps as PerpMetaCache).universe.find((a) => a.name.toUpperCase() === upper);
      if (exact) return { coin: exact.name, display: exact.name, kind: "perp", dex: MAIN_DEX };
    }
  }
  const spot = await spotMetaAndCtxs(opts);
  const s = isErr(spot) ? null : (spot as SpotMetaCache);
  // Native names ("@12", "PURR/USDC") pass through; aliases resolve.
  const native = s ? (s.maps.displayByPair.has(upper) ? upper : (s.maps.pairByAlias.get(upper) ?? null)) : null;
  const spotHit: ResolvedCoin | null =
    s && native ? { coin: native, display: s.maps.displayByPair.get(native) ?? native, kind: "spot" } : null;
  if (looksSpot) return spotHit;

  // A bare name that is not a main-book perp: builder dexes list stocks,
  // commodities and FX under tickers a spot token can share (measured
  // 2026-12-14: TSLA, NVDA, AAPL and 20 more are both), and one ticker can
  // trade on two dexes (NVDA on xyz and io). Volume today decides.
  const reg = await dexRegistry(opts);
  const listed = reg.dexes.flatMap((d) =>
    d.universe.filter((a) => tickerOfCoin(a.name).toUpperCase() === upper).map((a) => ({ dex: d.name, asset: a })),
  );
  const live = listed.filter((c) => !c.asset.isDelisted);
  const pool = live.length > 0 ? live : listed;
  if (pool.length === 0) {
    if (spotHit) return spotHit;
    // Old behaviour kept: with spot meta unreadable, pass the name through as a perp.
    return s ? null : { coin: raw, display: raw, kind: "perp", dex: MAIN_DEX };
  }
  if (pool.length === 1 && !spotHit) {
    const only = pool[0]!;
    return {
      coin: only.asset.name,
      display: only.asset.name,
      kind: "perp",
      dex: only.dex,
      note: `"${raw}" is not on the main book; it trades on the builder dex "${only.dex}" as ${only.asset.name}.`,
    };
  }
  const scored: { label: string; hit: ResolvedCoin; volume: number }[] = [];
  for (const c of pool) {
    const ctxs = await perpDexCtxs(c.dex, opts, SCAN_TTL_MS);
    let volume = 0;
    if (!isErr(ctxs)) {
      const i = (ctxs as PerpMetaCache).universe.findIndex((a) => a.name === c.asset.name);
      volume = num((ctxs as PerpMetaCache).ctxs[i]?.dayNtlVlm) ?? 0;
    }
    scored.push({ label: c.asset.name, hit: { coin: c.asset.name, display: c.asset.name, kind: "perp", dex: c.dex }, volume });
  }
  if (spotHit && s) {
    const volume = num(s.ctxs.find((c) => c.coin === spotHit.coin)?.dayNtlVlm) ?? 0;
    scored.push({ label: `spot ${spotHit.display}`, hit: spotHit, volume });
  }
  scored.sort((a, b) => b.volume - a.volume);
  const best = scored[0]!;
  const others = scored.slice(1).map((o) => `${o.label} (${usdShort(o.volume)})`);
  return {
    ...best.hit,
    note:
      `"${raw}" is not on the main book. Picked ${best.label} (${usdShort(best.volume)} traded today, the most).` +
      (others.length > 0 ? ` Also listed: ${others.join(", ")}. Name one outright ("dex:TICKER" or "TOKEN/USDC") to choose it.` : ""),
  };
}

// ── Account collateral ──────────────────────────────────────────────────────
//
// `clearinghouseState.withdrawable` is NOT an account's tradable collateral.
// On a unified account (`userAbstraction` = "unifiedAccount"; portfolio margin
// behaves the same) the venue keeps collateral in SPOT USDC and sweeps the perp
// ledger down to the margin in use, so that field reads ~$0 — or a stale figure
// between sweeps — for a fully funded account. Measured 2026-09-21 on a live
// unified wallet: withdrawable "0.0" while $122 of free spot USDC backed an
// open $385 position. Classic accounts return "default" and are unaffected.

/** Free spot USDC (total − hold) from a `spotClearinghouseState` payload. */
export function freeSpotUsdc(spotState: unknown): number | null {
  const balances = (spotState as { balances?: { coin?: string; total?: string; hold?: string }[] } | null)?.balances;
  const usdc = (balances ?? []).find((b) => b?.coin === "USDC");
  if (!usdc) return null;
  const free = Number(usdc.total) - Number(usdc.hold ?? 0);
  return Number.isFinite(free) ? free : null;
}

/** Account modes in which spot USDC backs perp margin. */
export function spotBacksPerps(accountMode: string | null | undefined): boolean {
  return accountMode === "unifiedAccount" || accountMode === "portfolioMargin";
}

/** The collateral a trade can actually draw on: the best finite figure of the
 *  perp ledger's `withdrawable` and — only when the mode lets spot back perps
 *  — free spot USDC. Never less than `withdrawable`. */
export function availableToTradeUsd(input: {
  perpWithdrawable?: string | number | null;
  accountMode?: string | null;
  spotUsdcFree?: number | null;
}): number {
  const candidates = [Number(input.perpWithdrawable)];
  if (spotBacksPerps(input.accountMode)) candidates.push(Number(input.spotUsdcFree));
  return Math.max(0, ...candidates.filter((n) => Number.isFinite(n)));
}

/** Money as the venue writes it: up to 6 decimals, no trailing zeros. */
function fmtUsd(n: number): string {
  return String(Number(n.toFixed(6)));
}

// ── Per-dex account state ────────────────────────────────────────────────────

export interface RawPosition {
  coin: string;
  szi: string;
  entryPx?: string | null;
  positionValue?: string;
  unrealizedPnl?: string;
  returnOnEquity?: string;
  liquidationPx?: string | null;
  marginUsed?: string;
  maxLeverage?: number;
  leverage?: { type?: string; value?: number; rawUsd?: string };
  cumFunding?: { allTime?: string; sinceOpen?: string; sinceChange?: string };
  [k: string]: unknown;
}
export interface ClearinghouseState {
  marginSummary?: Record<string, string>;
  crossMarginSummary?: Record<string, string>;
  crossMaintenanceMarginUsed?: string;
  withdrawable?: string;
  assetPositions?: { position: RawPosition; type: string }[];
  time?: number;
}
export interface DexState {
  dex: string;
  state: ClearinghouseState;
}

/**
 * `clearinghouseState` on every builder dex (weight 2 each). Fail-soft: a dex
 * that could not be read is named in `unread`, and so is the whole set when
 * the dex list itself went unread.
 */
export async function builderDexStates(
  user: string,
  opts?: HlOpts,
): Promise<{ states: DexState[]; unread: string[] }> {
  const reg = await dexRegistry(opts);
  if (!reg.ok) return { states: [], unread: ["builder dexes (the dex list could not be read)"] };
  const reads = await Promise.all(
    reg.dexes.map((d) =>
      infoRequest({ type: "clearinghouseState", user, dex: d.name }, opts).catch((): HlResult => ({ ok: false, status: 502, data: null })),
    ),
  );
  const states: DexState[] = [];
  const unread: string[] = [];
  reads.forEach((r, i) => {
    const name = reg.dexes[i]!.name;
    if (r.ok && r.data && typeof r.data === "object") states.push({ dex: name, state: r.data as ClearinghouseState });
    else unread.push(name);
  });
  return { states, unread };
}

// ── Market rows ──────────────────────────────────────────────────────────────

export type MarketSort = "volume" | "gainers" | "losers" | "funding_high" | "funding_low" | "open_interest";
export const MARKET_SORTS = ["volume", "gainers", "losers", "funding_high", "funding_low", "open_interest"] as const;

export interface MarketRow {
  coin: string;
  dex: string;
  markPx: string | null;
  midPx: string | null;
  oraclePx: string | null;
  change24hPct: number | null;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
  fundingHourly: string | null;
  fundingAnnualizedPct: number | null;
  maxLeverage: number;
  szDecimals: number;
  onlyIsolated?: true;
}

export function marketRow(asset: PerpAsset, ctx: PerpCtx | undefined, dex: string): MarketRow {
  return {
    coin: asset.name,
    dex,
    markPx: ctx?.markPx ?? null,
    midPx: ctx?.midPx ?? null,
    oraclePx: ctx?.oraclePx ?? null,
    change24hPct: pctChange24h(ctx?.markPx, ctx?.prevDayPx),
    volume24hUsd: num(ctx?.dayNtlVlm),
    openInterestUsd:
      num(ctx?.openInterest) !== null && num(ctx?.markPx) !== null
        ? Math.round(num(ctx!.openInterest)! * num(ctx!.markPx)! * 100) / 100
        : null,
    fundingHourly: ctx?.funding ?? null,
    fundingAnnualizedPct:
      num(ctx?.funding) !== null ? Math.round(num(ctx!.funding)! * 24 * 365 * 10_000) / 100 : null,
    maxLeverage: asset.maxLeverage,
    szDecimals: asset.szDecimals,
    ...(asset.onlyIsolated ? { onlyIsolated: true as const } : {}),
  };
}

const SORTERS: Record<MarketSort, (a: MarketRow, b: MarketRow) => number> = {
  volume: (a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0),
  gainers: (a, b) => (b.change24hPct ?? -Infinity) - (a.change24hPct ?? -Infinity),
  losers: (a, b) => (a.change24hPct ?? Infinity) - (b.change24hPct ?? Infinity),
  funding_high: (a, b) => (num(b.fundingHourly) ?? -Infinity) - (num(a.fundingHourly) ?? -Infinity),
  funding_low: (a, b) => (num(a.fundingHourly) ?? Infinity) - (num(b.fundingHourly) ?? Infinity),
  open_interest: (a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0),
};

/**
 * Live rows for the dexes a caller asked for: "main", one builder dex, or
 * "all". Fail-soft per dex: a dex whose contexts could not be read is named in
 * `unread`. Delisted markets are left out.
 */
export async function marketRowsFor(
  dex: string,
  opts?: HlOpts,
): Promise<{ ok: true; rows: MarketRow[]; unread: string[]; dexes: string[] } | HlResult> {
  const want = dex.trim().toLowerCase() || MAIN_DEX;
  let names: string[];
  if (want === MAIN_DEX) names = [MAIN_DEX];
  else {
    const reg = await dexRegistry(opts);
    if (want === "all") {
      // A dex whose every market is delisted has nothing to list: not read
      // (each read weighs 20 of the venue's 1,200 a minute; 6 of 10 were empty on 2026-12-14).
      names = [MAIN_DEX, ...reg.dexes.filter(dexIsLive).map((d) => d.name)];
      if (!reg.ok) names = [MAIN_DEX];
    } else {
      const known = reg.dexes.find((d) => d.name.toLowerCase() === want);
      if (!known && reg.ok) {
        return {
          ok: false,
          status: 404,
          data: `Unknown dex "${dex}". Known: main, ${reg.dexes.map((d) => d.name).join(", ")}, or "all".`,
        };
      }
      names = [known?.name ?? want];
    }
    if (want === "all" && !reg.ok) {
      const main = await perpDexCtxs(MAIN_DEX, opts);
      if (isErr(main)) return main;
      const m = main as PerpMetaCache;
      return {
        ok: true,
        rows: m.universe.map((a, i) => ({ a, c: m.ctxs[i] })).filter(({ a }) => !a.isDelisted).map(({ a, c }) => marketRow(a, c, MAIN_DEX)),
        unread: ["builder dexes (the dex list could not be read)"],
        dexes: [MAIN_DEX],
      };
    }
  }
  const wide = names.length > 1;
  const reads = await Promise.all(
    names.map((n) => perpDexCtxs(n, opts, wide ? SCAN_TTL_MS : CTX_TTL_MS).catch((): HlResult => ({ ok: false, status: 502, data: "fetch failed" }))),
  );
  const rows: MarketRow[] = [];
  const unread: string[] = [];
  reads.forEach((r, i) => {
    if (isErr(r)) {
      unread.push(names[i]!);
      return;
    }
    const m = r as PerpMetaCache;
    m.universe.forEach((a, j) => {
      if (!a.isDelisted) rows.push(marketRow(a, m.ctxs[j], names[i]!));
    });
  });
  if (rows.length === 0 && unread.length > 0) {
    const first = reads.find((r) => isErr(r)) as HlResult;
    return names.length === 1 ? first : { ok: false, status: 502, data: `No dex could be read (${unread.join(", ")}).` };
  }
  return { ok: true, rows, unread, dexes: names };
}

// ── Typed query wrappers (the curated tool surface) ─────────────────────────

export const queries = {
  /**
   * Perp markets merged from universe + asset ctxs. `dex` picks the book
   * ("main" default, a builder dex, or "all"); `sort` picks the order.
   */
  perpMarkets: async (
    args: { coins?: string[]; first?: number; sort?: MarketSort; dex?: string; minVolumeUsd?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const sorter = SORTERS[args.sort ?? "volume"] ?? SORTERS.volume;
    if (args.coins && args.coins.length > 0) {
      // Named coins resolve wherever they trade, whatever `dex` says.
      const markets: MarketRow[] = [];
      const unknown: string[] = [];
      const notes: string[] = [];
      for (const c of args.coins) {
        const resolved = await resolveCoin(c, opts);
        if (!resolved || resolved.kind !== "perp") {
          unknown.push(c.toUpperCase());
          continue;
        }
        const r = await perpDexCtxs(resolved.dex ?? MAIN_DEX, opts);
        if (isErr(r)) {
          if ((resolved.dex ?? MAIN_DEX) === MAIN_DEX) return r;
          unknown.push(c.toUpperCase());
          continue;
        }
        const m = r as PerpMetaCache;
        const i = m.universe.findIndex((a) => a.name === resolved.coin);
        if (i < 0 || m.universe[i]!.isDelisted) {
          unknown.push(c.toUpperCase());
          continue;
        }
        if (resolved.note) notes.push(resolved.note);
        if (!markets.some((x) => x.coin === resolved.coin)) markets.push(marketRow(m.universe[i]!, m.ctxs[i], resolved.dex ?? MAIN_DEX));
      }
      markets.sort(sorter);
      const note = [
        ...(unknown.length > 0 ? [`Not found as perps: ${unknown.join(", ")} — spot pairs live in spot_markets.`] : []),
        ...notes,
      ].join(" ");
      return { ok: true, status: 200, data: { markets, ...(note ? { note } : {}) } };
    }
    const got = await marketRowsFor(args.dex ?? MAIN_DEX, opts);
    if (!("rows" in got)) return got;
    let markets = got.rows;
    if (args.minVolumeUsd && args.minVolumeUsd > 0) markets = markets.filter((m) => (m.volume24hUsd ?? 0) >= args.minVolumeUsd!);
    markets = [...markets].sort(sorter).slice(0, Math.min(args.first ?? 20, 100));
    return {
      ok: true,
      status: 200,
      data: {
        markets,
        ...(got.dexes.length > 1 || got.dexes[0] !== MAIN_DEX ? { dexes: got.dexes } : {}),
        ...(got.unread.length > 0 ? { unread: got.unread, note: `Could not read: ${got.unread.join(", ")}. Their markets are missing from this list.` } : {}),
      },
    };
  },

  /** Spot markets with "@N" pairs resolved to TOKEN/USDC names. */
  spotMarkets: async (
    args: { coins?: string[]; first?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const r = await spotMetaAndCtxs(opts);
    if (isErr(r)) return r;
    const s = r as SpotMetaCache;
    const ctxByPair = new Map(s.ctxs.map((c) => [c.coin, c]));
    const wanted = args.coins?.map((c) => {
      const upper = c.toUpperCase();
      return s.maps.pairByAlias.get(upper) ?? upper;
    });
    let markets = s.universe
      .filter((pair) => !wanted || wanted.includes(pair.name))
      .map((pair) => {
        const ctx = ctxByPair.get(pair.name);
        return {
          pair: s.maps.displayByPair.get(pair.name) ?? pair.name,
          nativeName: pair.name, // what l2Book/candles/watch expect for spot
          markPx: ctx?.markPx ?? null,
          midPx: ctx?.midPx ?? null,
          change24hPct: pctChange24h(ctx?.markPx, ctx?.prevDayPx),
          volume24hUsd: num(ctx?.dayNtlVlm),
          circulatingSupply: ctx?.circulatingSupply ?? null,
        };
      });
    markets.sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
    if (!wanted) markets = markets.slice(0, Math.min(args.first ?? 20, 100));
    return { ok: true, status: 200, data: { markets } };
  },

  /**
   * Mid prices. Measured 2026-12-14: plain `allMids` answers the main book,
   * spot ("@N") and outcome ("#N") keys and NO builder-dex key; `allMids` with
   * `dex: "ALL_DEXS"` answers all of those plus every `dex:TICKER` mid in one
   * weight-2 read. This reads the wide one and falls back to the plain one.
   */
  prices: async (args: { coins?: string[]; dex?: string }, opts?: HlOpts): Promise<HlResult> => {
    let r = await infoRequest({ type: "allMids", dex: "ALL_DEXS" }, opts);
    let wide = r.ok && r.data !== null && typeof r.data === "object";
    if (!wide) {
      r = await infoRequest({ type: "allMids" }, opts);
      if (!r.ok) return r;
    }
    const mids = (r.data ?? {}) as Record<string, string>;
    wide = wide && Object.keys(mids).some((k) => k.includes(":"));
    if (!args.coins || args.coins.length === 0) {
      // Spot "@N" and outcome "#N" keys are noise without names: left out. The
      // venue's one named spot key, "PURR/USDC", stays: 0.1.0 returned it here.
      const perps = Object.entries(mids).filter(([k]) => !k.startsWith("@") && !k.startsWith("#"));
      const main = perps.filter(([k]) => !k.includes(":"));
      const builder = perps.filter(([k]) => k.includes(":"));
      const want = (args.dex ?? MAIN_DEX).trim().toLowerCase() || MAIN_DEX;
      const builderDexes = [...new Set(builder.map(([k]) => dexOfCoin(k)))];
      if (want === MAIN_DEX) {
        return {
          ok: true,
          status: 200,
          data: {
            mids: Object.fromEntries(main),
            note:
              "Main-book perp mids (plus PURR/USDC, the one spot pair the venue names here). For other spot prices pass coins or use spot_markets." +
              (builder.length > 0
                ? ` Left out: ${builder.length} builder-dex mids (stocks, commodities, FX) on ${builderDexes.join(", ")}. Pass dex:"all" or a dex name for them, or name coins ("xyz:TSLA").`
                : wide
                  ? ""
                  : " Builder-dex mids could not be read in this call."),
          },
        };
      }
      const picked = want === "all" ? perps : builder.filter(([k]) => dexOfCoin(k).toLowerCase() === want);
      if (picked.length === 0) {
        return {
          ok: false,
          status: 404,
          data: `No mids for dex "${args.dex}". Known: main, ${builderDexes.join(", ")}, or "all".`,
        };
      }
      return {
        ok: true,
        status: 200,
        data: { dex: want, count: picked.length, mids: Object.fromEntries(picked), note: "Perp mids. For spot prices pass coins or use spot_markets." },
      };
    }
    const out: Record<string, string | null> = {};
    const notes: string[] = [];
    for (const c of args.coins) {
      const resolved = await resolveCoin(c, opts);
      if (!resolved) {
        out[c] = null;
        continue;
      }
      if (resolved.note) notes.push(resolved.note);
      let mid = mids[resolved.coin] ?? null;
      if (mid === null && resolved.kind === "perp" && resolved.dex && resolved.dex !== MAIN_DEX) {
        // The wide read failed: ask that dex alone.
        const one = await infoRequest({ type: "allMids", dex: resolved.dex }, opts);
        if (one.ok && one.data) mid = (one.data as Record<string, string>)[resolved.coin] ?? null;
      }
      out[resolved.display] = mid;
    }
    return { ok: true, status: 200, data: { mids: out, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) } };
  },

  /** L2 orderbook with best-bid/ask summary, depth-trimmed. */
  orderbook: async (
    args: { coin: string; depth?: number; nSigFigs?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const resolved = await resolveCoin(args.coin, opts);
    if (!resolved) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    const body: Record<string, unknown> = { type: "l2Book", coin: resolved.coin };
    if (args.nSigFigs) body.nSigFigs = args.nSigFigs;
    const r = await infoRequest(body, opts);
    if (!r.ok) return r;
    const book = (r.data ?? {}) as { coin?: string; time?: number; levels?: [{ px: string; sz: string; n: number }[], { px: string; sz: string; n: number }[]] };
    const depth = Math.min(Math.max(args.depth ?? 10, 1), 20);
    const [bids, asks] = book.levels ?? [[], []];
    const bestBid = num(bids[0]?.px);
    const bestAsk = num(asks[0]?.px);
    const empty = bids.length === 0 && asks.length === 0;
    const note = [resolved.note, empty ? "The book is empty: this market is delisted or halted." : null].filter(Boolean).join(" ");
    return {
      ok: true,
      status: 200,
      data: {
        coin: resolved.display,
        kind: resolved.kind,
        ...(resolved.dex ? { dex: resolved.dex } : {}),
        time: book.time ?? null,
        bestBid: bids[0]?.px ?? null,
        bestAsk: asks[0]?.px ?? null,
        mid: bestBid !== null && bestAsk !== null ? String((bestBid + bestAsk) / 2) : null,
        spreadPct:
          bestBid !== null && bestAsk !== null && bestBid > 0
            ? Math.round(((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 1_000_000) / 10_000
            : null,
        bids: bids.slice(0, depth),
        asks: asks.slice(0, depth),
        ...(note ? { note } : {}),
      },
    };
  },

  /** OHLCV candles. Note the API wants a nested `req` object. */
  candles: async (
    args: { coin: string; interval: string; hoursBack?: number; startTime?: number; endTime?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const resolved = await resolveCoin(args.coin, opts);
    if (!resolved) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    const endTime = args.endTime ?? Date.now();
    const startTime = args.startTime ?? endTime - (args.hoursBack ?? 24) * 3_600_000;
    const r = await infoRequest(
      { type: "candleSnapshot", req: { coin: resolved.coin, interval: args.interval, startTime, endTime } },
      opts,
    );
    if (!r.ok) return r;
    const raw = (r.data as { t: number; o: string; h: string; l: string; c: string; v: string; n: number }[]) ?? [];
    return {
      ok: true,
      status: 200,
      data: {
        coin: resolved.display,
        ...(resolved.dex ? { dex: resolved.dex } : {}),
        interval: args.interval,
        candles: raw.map((k) => ({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, trades: k.n })),
        ...(resolved.note ? { note: resolved.note } : {}),
      },
    };
  },

  /**
   * Funding for one perp: current + predicted (cross-venue) + recent history.
   * The coin name is case sensitive on the venue (measured 2026-12-14:
   * `fundingHistory` for "KPEPE", "eth" or "XYZ:TSLA" answers 500 null), so it
   * is resolved to its exact spelling first. `predictedFundings` lists
   * main-book coins only: a builder-dex perp has no cross-venue row.
   */
  funding: async (
    args: { coin: string; hoursBack?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const resolved = await resolveCoin(args.coin, opts);
    if (!resolved) return { ok: false, status: 404, data: `Unknown coin: ${args.coin}` };
    if (resolved.kind !== "perp") {
      return { ok: false, status: 404, data: `${resolved.display} is not a perp: funding is paid on perps only.` };
    }
    const exact = resolved.coin;
    const onMain = (resolved.dex ?? MAIN_DEX) === MAIN_DEX;
    const endTime = Date.now();
    const startTime = endTime - (args.hoursBack ?? 24) * 3_600_000;
    const [history, predicted] = await Promise.all([
      infoRequest({ type: "fundingHistory", coin: exact, startTime, endTime }, opts),
      onMain ? infoRequest({ type: "predictedFundings" }, opts) : Promise.resolve(null),
    ]);
    if (!history.ok) return history;
    const predictedForCoin =
      predicted && predicted.ok
        ? ((predicted.data as [string, [string, { fundingRate: string; nextFundingTime: number } | null][]][]) ?? []).find(
            ([coin]) => coin === exact,
          )?.[1] ?? null
        : null;
    const rows = Array.isArray(history.data) ? (history.data as { fundingRate?: string; time?: number }[]) : [];
    const last = rows.at(-1);
    const lastRate = num(last?.fundingRate);
    return {
      ok: true,
      status: 200,
      data: {
        coin: exact,
        dex: resolved.dex ?? MAIN_DEX,
        fundingIsHourly: true,
        latest:
          last && lastRate !== null
            ? { time: last.time ?? null, fundingHourly: last.fundingRate, annualizedPct: Math.round(lastRate * 24 * 365 * 10_000) / 100 }
            : null,
        history: history.data,
        predictedByVenue: predictedForCoin,
        ...(!onMain ? { predictedNote: "The venue publishes cross-venue predicted funding for main-book coins only." } : {}),
        ...(resolved.note ? { note: resolved.note } : {}),
      },
    };
  },

  /**
   * Full account view for an address: perp positions + margin, spot balances,
   * and per-period PnL. This is the "$USER_ADDRESS portfolio" tool.
   *
   * `perp.*` is the MAIN book, as it always was (the live site reads those
   * names). `clearinghouseState` is per dex (measured 2026-12-14: it takes a
   * `dex` field and there is no all-dex form), so the builder dexes are read
   * beside it and reported under `perp.dexes[]`.
   */
  portfolio: async (args: { user: string }, opts?: HlOpts): Promise<HlResult> => {
    const [perp, spot, series, abstraction, builder] = await Promise.all([
      infoRequest({ type: "clearinghouseState", user: args.user }, opts),
      infoRequest({ type: "spotClearinghouseState", user: args.user }, opts),
      infoRequest({ type: "portfolio", user: args.user }, opts),
      // Fail-soft: an unreadable mode just means we fall back to the perp
      // ledger's own `withdrawable`, which is what this tool always said.
      infoRequest({ type: "userAbstraction", user: args.user }, opts).catch(() => null),
      builderDexStates(args.user, opts).catch(() => ({ states: [] as DexState[], unread: ["builder dexes"] })),
    ]);
    if (!perp.ok) return perp;
    const perpState = perp.data as ClearinghouseState;
    // The portfolio series are huge [ms, value][] arrays — summarize to the
    // latest account value + PnL + volume per period.
    let pnl: Record<string, { accountValue: string | null; pnl: string | null; volume: string | null }> | null = null;
    if (series.ok && Array.isArray(series.data)) {
      pnl = {};
      for (const entry of series.data as [string, { accountValueHistory?: [number, string][]; pnlHistory?: [number, string][]; vlm?: string }][]) {
        const [period, d] = entry;
        pnl[period] = {
          accountValue: d?.accountValueHistory?.at(-1)?.[1] ?? null,
          pnl: d?.pnlHistory?.at(-1)?.[1] ?? null,
          volume: d?.vlm ?? null,
        };
      }
      // Keep the headline periods; perp* variants are near-duplicates.
      pnl = Object.fromEntries(Object.entries(pnl).filter(([k]) => !k.startsWith("perp")));
    }
    const accountMode = typeof abstraction?.data === "string" ? abstraction.data : null;
    const spotUsdcFree = spot.ok ? freeSpotUsdc(spot.data) : null;
    const available = availableToTradeUsd({
      perpWithdrawable: perpState.withdrawable,
      accountMode,
      spotUsdcFree,
    });
    const active = builder.states.filter(
      (d) => (d.state.assetPositions ?? []).length > 0 || Number(d.state.marginSummary?.accountValue ?? 0) !== 0,
    );
    // Builder-dex positions are new in 0.2.0. They are listed only as far as
    // the answer stays readable: what 0.1.0 returned is never pushed out.
    const mainPositions = (perpState.assetPositions ?? []).map((p) => p.position);
    const builderDexes = active.map((d) => ({
      dex: d.dex,
      accountValueUsd: d.state.marginSummary?.accountValue ?? null,
      totalMarginUsedUsd: d.state.marginSummary?.totalMarginUsed ?? null,
      totalNotionalUsd: d.state.marginSummary?.totalNtlPos ?? null,
      withdrawableUsd: d.state.withdrawable ?? null,
      positionCount: (d.state.assetPositions ?? []).length,
      positions: [] as RawPosition[],
    }));
    let builderLeftOut = 0;
    {
      const spotBalances = spot.ok ? (spot.data as { balances?: unknown[] })?.balances ?? [] : [];
      let room = roomFor({ mainPositions, spotBalances, builderDexes, pnl });
      active.forEach((d, i) => {
        const all = (d.state.assetPositions ?? []).map((p) => p.position);
        const kept = rowsThatFit(all, room);
        room -= JSON.stringify(kept).length;
        builderDexes[i]!.positions = kept;
        builderLeftOut += all.length - kept.length;
      });
    }

    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        accountMode,
        perp: {
          accountValueUsd: perpState.marginSummary?.accountValue ?? null,
          totalMarginUsedUsd: perpState.marginSummary?.totalMarginUsed ?? null,
          totalNotionalUsd: perpState.marginSummary?.totalNtlPos ?? null,
          withdrawableUsd: perpState.withdrawable ?? null,
          availableToTradeUsd: fmtUsd(available),
          ...(spotBacksPerps(accountMode) && available > Number(perpState.withdrawable ?? 0)
            ? {
                collateralNote:
                  "This account keeps its perp collateral in SPOT USDC, so `withdrawableUsd` reads ~0 while the account is funded. Size trades against `availableToTradeUsd`.",
              }
            : {}),
          positions: mainPositions,
          // Builder dexes (HIP-3: stocks, commodities, FX). Only the dexes
          // this account holds something on. `positions` above stays the main
          // book's list; these are the same raw venue objects, per dex.
          dexes: builderDexes,
          ...(builderLeftOut > 0
            ? {
                dexesNote: `${builderLeftOut} builder-dex positions are not listed here, to keep this answer inside its size limit. Each dex's totals and positionCount still count them. The positions tool lists every one.`,
              }
            : {}),
          ...(builder.unread.length > 0 ? { dexesUnread: builder.unread } : {}),
        },
        spot: {
          balances: spot.ok ? (spot.data as { balances?: unknown[] })?.balances ?? [] : [],
        },
        pnl,
      },
    };
  },

  /**
   * Open orders with frontend detail (trigger/TP-SL/reduce-only flags).
   * Measured 2026-12-14: plain `frontendOpenOrders` answers the MAIN book (and
   * spot) only; with `dex: "ALL_DEXS"` it answers every dex in one read. A
   * wallet with 26 main and 31 xyz orders showed 26 before this change.
   */
  openOrders: async (args: { user: string }, opts?: HlOpts): Promise<HlResult> => {
    let r = await infoRequest({ type: "frontendOpenOrders", user: args.user, dex: "ALL_DEXS" }, opts);
    let note: string | undefined;
    if (!r.ok || !Array.isArray(r.data)) {
      r = await infoRequest({ type: "frontendOpenOrders", user: args.user }, opts);
      if (!r.ok) return r;
      note = "Main book only: the all-dex read failed, so orders on builder dexes (xyz and others) are not in this list.";
    }
    const all = (r.data as Record<string, unknown>[]) ?? [];
    // Main-book and spot orders first, in the venue's order, exactly as 0.1.0
    // listed them; builder-dex orders after, as far as the answer stays readable.
    const isBuilder = (o: Record<string, unknown>) => String(o.coin ?? "").includes(":");
    const main = all.filter((o) => !isBuilder(o));
    const builder = all.filter(isBuilder);
    const kept = rowsThatFit(builder, roomFor({ user: args.user, count: all.length, orders: main }));
    const leftOut = builder.length - kept.length;
    if (leftOut > 0) {
      const byDex: Record<string, number> = {};
      for (const o of builder.slice(kept.length)) byDex[dexOfCoin(String(o.coin))] = (byDex[dexOfCoin(String(o.coin))] ?? 0) + 1;
      const where = Object.entries(byDex).map(([d, c]) => `${c} on ${d}`).join(", ");
      const more = `${leftOut} builder-dex orders are not listed here (${where}), to keep this answer inside its size limit. \`count\` is the full total. Read one dex with info_query {"type":"frontendOpenOrders","user":"…","dex":"xyz"}.`;
      note = note ? `${note} ${more}` : more;
    }
    return {
      ok: true,
      status: 200,
      data: { user: args.user, count: all.length, orders: [...main, ...kept], ...(leftOut > 0 ? { notListed: leftOut } : {}), ...(note ? { note } : {}) },
    };
  },

  /** Recent fills, optionally time-bounded. side B=buy/long, A=sell/short. */
  fills: async (
    args: { user: string; startTime?: number; endTime?: number; first?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const body: Record<string, unknown> = args.startTime
      ? { type: "userFillsByTime", user: args.user, startTime: args.startTime, ...(args.endTime ? { endTime: args.endTime } : {}) }
      : { type: "userFills", user: args.user };
    const r = await infoRequest(body, opts);
    if (!r.ok) return r;
    const all = (r.data as Record<string, unknown>[]) ?? [];
    const first = Math.min(args.first ?? 25, 200);
    return {
      ok: true,
      status: 200,
      data: {
        user: args.user,
        totalReturned: all.length,
        fills: all.slice(0, first),
        ...(all.length > first ? { note: `Showing ${first} of ${all.length} — raise \`first\` or narrow the time window.` } : {}),
      },
    };
  },

  /** Status of one order by oid (number) or cloid (0x… string). */
  orderStatus: async (
    args: { user: string; oid: number | string },
    opts?: HlOpts,
  ): Promise<HlResult> => infoRequest({ type: "orderStatus", user: args.user, oid: args.oid }, opts),

  /** USDC ledger: funding payments or deposits/withdrawals/transfers. */
  ledger: async (
    args: { user: string; kind: "funding" | "transfers"; startTime?: number; endTime?: number },
    opts?: HlOpts,
  ): Promise<HlResult> => {
    const endTime = args.endTime ?? Date.now();
    const startTime = args.startTime ?? endTime - 7 * 24 * 3_600_000;
    return infoRequest(
      {
        type: args.kind === "funding" ? "userFunding" : "userNonFundingLedgerUpdates",
        user: args.user,
        startTime,
        endTime,
      },
      opts,
    );
  },
};
