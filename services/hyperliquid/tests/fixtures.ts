// Canned venue payloads for the builder-dex and account tests. Shapes mirror
// the live API as measured on 2026-12-14; every address and number is invented.

export const USER = "0x" + "ab".repeat(20);

export const MAIN_META = {
  universe: [
    { name: "BTC", szDecimals: 5, maxLeverage: 40, marginTableId: 56 },
    { name: "ETH", szDecimals: 4, maxLeverage: 25, marginTableId: 55 },
    { name: "kPEPE", szDecimals: 0, maxLeverage: 10, marginTableId: 10 },
    { name: "MATIC", szDecimals: 1, maxLeverage: 20, isDelisted: true },
  ],
  marginTables: [
    [56, { description: "tiered 40x", marginTiers: [{ lowerBound: "0.0", maxLeverage: 40 }, { lowerBound: "150000000.0", maxLeverage: 20 }] }],
    [55, { description: "tiered 25x", marginTiers: [{ lowerBound: "0.0", maxLeverage: 25 }, { lowerBound: "100000.0", maxLeverage: 10 }] }],
  ],
  collateralToken: 0,
};
const ctx = (o: Partial<Record<string, string | null>>) => ({
  funding: "0.0000125",
  openInterest: "1000",
  prevDayPx: "100",
  dayNtlVlm: "1000000",
  premium: "0",
  oraclePx: "100",
  markPx: "100",
  midPx: "100",
  impactPxs: null,
  ...o,
});
export const MAIN_CTXS = [
  ctx({ markPx: "50000", midPx: "50010", oraclePx: "50020", prevDayPx: "48000", dayNtlVlm: "2000000000", openInterest: "40000", funding: "0.0000125" }),
  ctx({ markPx: "2000", midPx: "2000.5", oraclePx: "2001", prevDayPx: "2100", dayNtlVlm: "900000000", openInterest: "500000", funding: "-0.00002" }),
  ctx({ markPx: "0.004", midPx: "0.004", oraclePx: "0.004", prevDayPx: "0.0039", dayNtlVlm: "5000000", openInterest: "1000000000", funding: "0.0001" }),
  ctx({ markPx: "0.5", midPx: null, prevDayPx: "0.5", dayNtlVlm: "0", openInterest: "0", funding: "0" }),
];

export const XYZ_META = {
  universe: [
    { name: "xyz:TSLA", szDecimals: 3, maxLeverage: 20, marginTableId: 20 },
    { name: "xyz:NVDA", szDecimals: 3, maxLeverage: 20, marginTableId: 20 },
    { name: "xyz:GOLD", szDecimals: 4, maxLeverage: 25, marginTableId: 25, onlyIsolated: true },
    { name: "xyz:OLD", szDecimals: 2, maxLeverage: 5, isDelisted: true },
  ],
  marginTables: [[20, { description: "", marginTiers: [{ lowerBound: "0.0", maxLeverage: 20 }] }]],
  collateralToken: 0,
};
export const XYZ_CTXS = [
  ctx({ markPx: "360", midPx: "360.1", oraclePx: "360.2", prevDayPx: "350", dayNtlVlm: "24000000", openInterest: "90000", funding: "-0.000004" }),
  ctx({ markPx: "125", midPx: "125.05", oraclePx: "125.1", prevDayPx: "130", dayNtlVlm: "150000000", openInterest: "400000", funding: "0.00003" }),
  ctx({ markPx: "3660", midPx: "3660.5", oraclePx: "3661", prevDayPx: "3700", dayNtlVlm: "33000000", openInterest: "55000", funding: "0.00000625" }),
  ctx({ dayNtlVlm: "0" }),
];
export const IO_META = {
  universe: [{ name: "io:NVDA", szDecimals: 3, maxLeverage: 10, marginTableId: 10 }],
  marginTables: [],
  collateralToken: 0,
};
export const IO_CTXS = [ctx({ markPx: "125.2", midPx: "125.2", prevDayPx: "130", dayNtlVlm: "13000000", openInterest: "9000" })];

export const PERP_DEXS = [
  null,
  { name: "xyz", fullName: "XYZ", deployer: "0x" + "11".repeat(20) },
  { name: "io", fullName: "EntropyIO", deployer: "0x" + "22".repeat(20) },
];

export const SPOT_META = {
  tokens: [
    { name: "USDC", index: 0 },
    { name: "HYPE", index: 1 },
    { name: "TSLA", index: 2 },
    { name: "USDH", index: 3 },
  ],
  universe: [
    { name: "@1", tokens: [1, 0] as [number, number], index: 1, isCanonical: false },
    { name: "@2", tokens: [2, 0] as [number, number], index: 2, isCanonical: false },
  ],
};
export const SPOT_CTXS = [
  { coin: "@1", markPx: "60", midPx: "60.1", prevDayPx: "58", dayNtlVlm: "50000000" },
  { coin: "@2", markPx: "361", midPx: "361", prevDayPx: "361", dayNtlVlm: "12" },
];

export const ALL_MIDS_MAIN = { BTC: "50010", ETH: "2000.5", kPEPE: "0.004", "PURR/USDC": "0.0555", "@1": "60.1", "@2": "361", "#538920": "0.135", "#538921": "0.865" };
export const ALL_MIDS_WIDE = { ...ALL_MIDS_MAIN, "xyz:TSLA": "360.1", "xyz:NVDA": "125.05", "xyz:GOLD": "3660.5", "io:NVDA": "125.2" };

const summary = (v: string, ntl: string, used: string) => ({ accountValue: v, totalNtlPos: ntl, totalRawUsd: v, totalMarginUsed: used });

export const CHS_MAIN = {
  marginSummary: summary("10000", "30000", "2500"),
  crossMarginSummary: summary("10000", "30000", "2500"),
  crossMaintenanceMarginUsed: "600",
  withdrawable: "7000",
  assetPositions: [
    {
      type: "oneWay",
      position: {
        coin: "BTC",
        szi: "-0.4",
        leverage: { type: "cross", value: 10 },
        entryPx: "52000",
        positionValue: "20000",
        unrealizedPnl: "800",
        returnOnEquity: "0.3846",
        liquidationPx: "70000",
        marginUsed: "2000",
        maxLeverage: 40,
        cumFunding: { allTime: "-30", sinceOpen: "-12.5", sinceChange: "0" },
      },
    },
    {
      type: "oneWay",
      position: {
        coin: "ETH",
        szi: "5",
        leverage: { type: "cross", value: 20 },
        entryPx: "2100",
        positionValue: "10000",
        unrealizedPnl: "-500",
        returnOnEquity: "-0.952",
        liquidationPx: null,
        marginUsed: "500",
        maxLeverage: 25,
        cumFunding: { allTime: "4", sinceOpen: "3.25", sinceChange: "1" },
      },
    },
  ],
  time: 1797272000000,
};
export const CHS_XYZ = {
  marginSummary: summary("3000", "7200", "720"),
  crossMarginSummary: summary("3000", "7200", "720"),
  crossMaintenanceMarginUsed: "180",
  withdrawable: "2000",
  assetPositions: [
    {
      type: "oneWay",
      position: {
        coin: "xyz:TSLA",
        szi: "20",
        leverage: { type: "isolated", value: 10, rawUsd: "-6300" },
        entryPx: "350",
        positionValue: "7200",
        unrealizedPnl: "200",
        returnOnEquity: "0.2857",
        liquidationPx: "324",
        marginUsed: "720",
        maxLeverage: 20,
        cumFunding: { allTime: "1.5", sinceOpen: "1.5", sinceChange: "1.5" },
      },
    },
  ],
  time: 1797272000000,
};
export const CHS_EMPTY = {
  marginSummary: summary("0.0", "0.0", "0.0"),
  crossMarginSummary: summary("0.0", "0.0", "0.0"),
  crossMaintenanceMarginUsed: "0.0",
  withdrawable: "0.0",
  assetPositions: [],
  time: 1797272000000,
};

export const SPOT_STATE = {
  balances: [
    { coin: "USDC", token: 0, total: "1500", hold: "500", entryNtl: "0.0" },
    { coin: "HYPE", token: 1, total: "10", hold: "0", entryNtl: "550" },
    { coin: "USDH", token: 3, total: "5", hold: "0", entryNtl: "5" },
  ],
};

const order = (o: Record<string, unknown>) => ({
  triggerCondition: "N/A",
  isTrigger: false,
  triggerPx: "0.0",
  children: [],
  isPositionTpsl: false,
  reduceOnly: false,
  orderType: "Limit",
  tif: "Gtc",
  cloid: null,
  ...o,
});
export const OPEN_ORDERS_MAIN = [
  order({ coin: "BTC", side: "B", limitPx: "46000", sz: "0.1", origSz: "0.1", oid: 101, timestamp: 1797270000000 }),
  order({ coin: "ETH", side: "A", limitPx: "1900", sz: "5", origSz: "5", oid: 102, timestamp: 1797260000000, isTrigger: true, triggerPx: "1900", triggerCondition: "Price below 1900", orderType: "Stop Market", reduceOnly: true, isPositionTpsl: true, tif: null }),
];
export const OPEN_ORDERS_ALL = [
  ...OPEN_ORDERS_MAIN,
  order({ coin: "xyz:TSLA", side: "A", limitPx: "400", sz: "20", origSz: "20", oid: 103, timestamp: 1797250000000, reduceOnly: true }),
];

const fill = (o: Record<string, unknown>) => ({
  hash: "0x" + "00".repeat(32),
  crossed: true,
  feeToken: "USDC",
  twapId: null,
  ...o,
});
export const FILLS = [
  fill({ coin: "xyz:TSLA", px: "350", sz: "20", side: "B", time: 1797271000000, startPosition: "0", dir: "Open Long", closedPnl: "0.0", oid: 900, fee: "3.15", tid: 1 }),
  fill({ coin: "ETH", px: "2150", sz: "1", side: "A", time: 1797270000000, startPosition: "6", dir: "Close Long", closedPnl: "50", oid: 899, fee: "0.96", tid: 2 }),
  fill({ coin: "BTC", px: "52000", sz: "0.4", side: "A", time: 1797260000000, startPosition: "0", dir: "Open Short", closedPnl: "0.0", oid: 898, fee: "9.36", tid: 3 }),
];

const fundingRow = (time: number, coin: string, usdc: string, szi: string) => ({
  time,
  hash: "0x" + "00".repeat(32),
  delta: { type: "funding", coin, usdc, szi, fundingRate: "0.0000125", nSamples: null },
});
export const FUNDING = [
  fundingRow(1797180000000, "BTC", "0.25", "-0.4"),
  fundingRow(1797180000000, "ETH", "-0.125", "5"),
  fundingRow(1797183600000, "BTC", "0.25", "-0.4"),
  fundingRow(1797183600000, "xyz:TSLA", "-0.5", "20"),
];

const hist = (pairs: [number, string][]) => pairs;
export const PORTFOLIO_SERIES = [
  ["day", { accountValueHistory: hist([[1, "12800"], [2, "13100"], [3, "13000"]]), pnlHistory: hist([[1, "0"], [2, "300"], [3, "200"]]), vlm: "27000" }],
  ["week", { accountValueHistory: hist([[1, "12000"], [2, "14000"], [3, "11000"], [4, "13000"]]), pnlHistory: hist([[1, "0"], [2, "2000"], [3, "-1000"], [4, "1000"]]), vlm: "150000" }],
  ["month", { accountValueHistory: hist([[1, "9000"], [4, "13000"]]), pnlHistory: hist([[1, "0"], [4, "-400"]]), vlm: "900000" }],
  ["allTime", { accountValueHistory: hist([[1, "0"], [4, "13000"]]), pnlHistory: hist([[1, "0"], [4, "2500"]]), vlm: "5000000" }],
  ["perpDay", { accountValueHistory: hist([[1, "12800"], [3, "13000"]]), pnlHistory: hist([[1, "0"], [3, "180"]]), vlm: "27000" }],
  ["perpWeek", { accountValueHistory: hist([[1, "12000"], [4, "13000"]]), pnlHistory: hist([[1, "0"], [4, "900"]]), vlm: "150000" }],
];

export const USER_FEES = {
  dailyUserVlm: Array.from({ length: 15 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, "0")}`,
    userCross: "1000",
    userAdd: "500",
    exchange: "5000000000",
  })),
  feeSchedule: {
    cross: "0.00045",
    add: "0.00015",
    spotCross: "0.0007",
    spotAdd: "0.0004",
    tiers: {
      vip: [
        { ntlCutoff: "5000000.0", cross: "0.0004", add: "0.00012", spotCross: "0.0006", spotAdd: "0.0003" },
        { ntlCutoff: "25000000.0", cross: "0.00035", add: "0.00008", spotCross: "0.0005", spotAdd: "0.0002" },
      ],
      mm: [],
    },
    referralDiscount: "0.04",
    stakingDiscountTiers: [
      { bpsOfMaxSupply: "0.0", discount: "0.0" },
      { bpsOfMaxSupply: "0.0001", discount: "0.05" },
    ],
  },
  userCrossRate: "0.000432",
  userAddRate: "0.000144",
  userSpotCrossRate: "0.000672",
  userSpotAddRate: "0.000384",
  activeReferralDiscount: "0.04",
  trial: null,
  feeTrialEscrow: "0.0",
  nextTrialAvailableTimestamp: null,
  stakingLink: null,
  activeStakingDiscount: { bpsOfMaxSupply: "0.0", discount: "0.0" },
};

/** A book: `mid` with `step` between levels and `sz` at each of 20 levels. */
export const book = (coin: string, mid: number, step: number, sz: number) => ({
  coin,
  time: 1797272000000,
  levels: [
    Array.from({ length: 20 }, (_, i) => ({ px: String(mid - step * (i + 0.5)), sz: String(sz), n: 1 })),
    Array.from({ length: 20 }, (_, i) => ({ px: String(mid + step * (i + 0.5)), sz: String(sz), n: 1 })),
  ],
});

export type Body = Record<string, unknown>;
export type Fixtures = Record<string, unknown>;

/** The venue as a function of the request body. A missing key answers 500 null, as the venue does. */
export function baseFixtures(): Fixtures {
  return {
    perpDexs: PERP_DEXS,
    allPerpMetas: [MAIN_META, XYZ_META, IO_META],
    metaAndAssetCtxs: (b: Body) =>
      b.dex === undefined ? [MAIN_META, MAIN_CTXS] : b.dex === "xyz" ? [XYZ_META, XYZ_CTXS] : b.dex === "io" ? [IO_META, IO_CTXS] : undefined,
    spotMetaAndAssetCtxs: [SPOT_META, SPOT_CTXS],
    allMids: (b: Body) => (b.dex === "ALL_DEXS" ? ALL_MIDS_WIDE : b.dex === undefined ? ALL_MIDS_MAIN : undefined),
    clearinghouseState: (b: Body) => (b.dex === undefined ? CHS_MAIN : b.dex === "xyz" ? CHS_XYZ : CHS_EMPTY),
    spotClearinghouseState: SPOT_STATE,
    userAbstraction: "default",
    portfolio: PORTFOLIO_SERIES,
    frontendOpenOrders: (b: Body) => (b.dex === "ALL_DEXS" ? OPEN_ORDERS_ALL : b.dex === undefined ? OPEN_ORDERS_MAIN : []),
    userFills: FILLS,
    userFunding: FUNDING,
    userFees: USER_FEES,
    fundingHistory: (b: Body) =>
      ["ETH", "kPEPE", "xyz:TSLA"].includes(String(b.coin)) ? [{ coin: b.coin, fundingRate: "0.00002", premium: "0", time: 5 }] : undefined,
    predictedFundings: [
      ["ETH", [["HlPerp", { fundingRate: "-0.00002", nextFundingTime: 99, fundingIntervalHours: 1 }], ["BinPerp", { fundingRate: "0.00008", nextFundingTime: 99, fundingIntervalHours: 8 }]]],
      ["kPEPE", [["HlPerp", { fundingRate: "0.0001", nextFundingTime: 99, fundingIntervalHours: 1 }], ["BybitPerp", null]]],
    ],
    l2Book: (b: Body) => (b.coin === "xyz:TSLA" ? book("xyz:TSLA", 360, 0.1, 10) : b.coin === "ETH" ? book("ETH", 2000, 1, 2) : b.coin === "MATIC" ? { coin: "MATIC", time: 1, levels: [[], []] } : undefined),
    candleSnapshot: (b: Body) => [{ t: 1, T: 2, s: (b.req as { coin: string }).coin, i: "1h", o: "1", h: "2", l: "0.5", c: "1.5", v: "10", n: 3 }],
    perpsAtOpenInterestCap: (b: Body) => (b.dex === "xyz" ? ["xyz:GOLD"] : ["kPEPE"]),
  };
}

export function mockVenue(fixtures: Fixtures) {
  const requests: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push(body);
    const entry = fixtures[String(body.type)];
    const value = typeof entry === "function" ? (entry as (b: Record<string, unknown>) => unknown)(body) : entry;
    if (value === undefined) return new Response("null", { status: 500 });
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { requests, opts: { fetchImpl } };
}
