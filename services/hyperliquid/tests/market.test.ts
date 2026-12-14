import { describe, it, expect, beforeEach } from "vitest";
import { clearMetaCaches } from "@/lib/hyperliquid";
import {
  marketQueries,
  walkBook,
  estimateLiquidationPx,
  tierMaxLeverage,
  floorSize,
  parseOutcomeFields,
  sideName,
  outcomeCoin,
  shapeOutcomes,
  groupOutcomes,
  clearMarketCaches,
} from "@/lib/market";
import { baseFixtures, mockVenue, USER, book, type Fixtures, type Body } from "./fixtures";

let fx: Fixtures;
let venue: ReturnType<typeof mockVenue>;

beforeEach(() => {
  clearMetaCaches();
  clearMarketCaches();
  fx = baseFixtures();
  venue = mockVenue(fx);
});

describe("walkBook", () => {
  const asks = [
    { px: "100", sz: "1" },
    { px: "101", sz: "1" },
    { px: "102", sz: "10" },
  ];

  it("fills from the best level and averages by size", () => {
    const w = walkBook(asks, 100 + 101 + 204);
    expect(w.levelsUsed).toBe(3);
    expect(w.filledSize).toBeCloseTo(4, 9);
    expect(w.avgPx).toBeCloseTo(405 / 4, 9);
    expect(w.worstPx).toBe(102);
    expect(w.exceedsDepth).toBe(false);
    expect(w.visibleUsd).toBe(100 + 101 + 1020);
  });

  it("a size inside the first level fills at that level", () => {
    const w = walkBook(asks, 50);
    expect(w).toMatchObject({ avgPx: 100, worstPx: 100, levelsUsed: 1, exceedsDepth: false });
  });

  it("says when the book is too thin, and fills only what is there", () => {
    const w = walkBook(asks, 5000);
    expect(w.exceedsDepth).toBe(true);
    expect(w.filledUsd).toBe(1221);
  });

  it("an empty side fills nothing", () => {
    expect(walkBook([], 100)).toMatchObject({ avgPx: null, filledUsd: 0, exceedsDepth: true });
  });
});

describe("estimateLiquidationPx", () => {
  it("matches the venue on the live position it was checked against", () => {
    // xyz:NBIS on 2026-12-14: 230.38 at mark 84.02, margin 4554.61 (leverage 4.25 on that margin), max 10x -> venue said 67.6358.
    const leverage = (84.02 * 230.38) / 4554.61;
    expect(estimateLiquidationPx({ entryPx: 84.02, side: "long", leverage, maxLeverage: 10 })).toBeCloseTo(67.63, 1);
  });

  it("a long liquidates below entry, a short above, closer with more leverage", () => {
    const long5 = estimateLiquidationPx({ entryPx: 2000, side: "long", leverage: 5, maxLeverage: 25 })!;
    const long20 = estimateLiquidationPx({ entryPx: 2000, side: "long", leverage: 20, maxLeverage: 25 })!;
    const short5 = estimateLiquidationPx({ entryPx: 2000, side: "short", leverage: 5, maxLeverage: 25 })!;
    expect(long5).toBeCloseTo(2000 * (1 - (0.2 - 0.02) / 0.98), 6);
    expect(short5).toBeCloseTo(2000 * (1 + (0.2 - 0.02) / 1.02), 6);
    expect(long20).toBeGreaterThan(long5);
    expect(long20).toBeLessThan(2000);
  });

  it("gives no price where there is none: a 1x long, or leverage past the maintenance line", () => {
    expect(estimateLiquidationPx({ entryPx: 100, side: "long", leverage: 1, maxLeverage: 20 })).toBeNull();
    expect(estimateLiquidationPx({ entryPx: 100, side: "long", leverage: 60, maxLeverage: 20 })).toBeNull();
    expect(estimateLiquidationPx({ entryPx: 0, side: "long", leverage: 5, maxLeverage: 20 })).toBeNull();
  });
});

describe("tiers and sizes", () => {
  const tiers = [
    { lowerBound: "0.0", maxLeverage: 25 },
    { lowerBound: "100000.0", maxLeverage: 10 },
  ];
  it("picks the tier a notional falls in", () => {
    expect(tierMaxLeverage(tiers, 5_000, 25)).toBe(25);
    expect(tierMaxLeverage(tiers, 100_000, 25)).toBe(10);
    expect(tierMaxLeverage(undefined, 5_000, 7)).toBe(7);
  });
  it("rounds size down to the market's step", () => {
    expect(floorSize(3.46269, 4)).toBe(3.4626);
    expect(floorSize(0.0689, 3)).toBe(0.068);
    expect(floorSize(7955.49, 0)).toBe(7955);
  });
});

describe("order_preview", () => {
  type Preview = {
    placesNothing: string;
    coin: string;
    dex: string;
    side: string;
    leverage: number;
    estimatedFillPx: number;
    slippagePct: number;
    size: string;
    notionalUsd: number;
    marginNeededUsd: number;
    estimatedLiquidationPx: number | null;
    estimatedFeeUsd: number;
    feeBasis: string;
    maxLeverage: number;
    flags: { flag: string }[];
    assumptions: string[];
    book: { precision: string };
    account?: { availableToTradeUsd: number };
    unread?: string[];
  };
  const flagsOf = (p: Preview) => p.flags.map((f) => f.flag);

  it("prices a long off the asks and works out margin, fee and liquidation", async () => {
    const r = await marketQueries.orderPreview({ coin: "eth", side: "long", usd: 3000, leverage: 5 }, venue.opts);
    expect(r.ok).toBe(true);
    const p = r.data as Preview;
    // ETH book: asks at 2000.5 (x2 = $4001): the whole $3000 fills at the first level.
    expect(p).toMatchObject({ coin: "ETH", dex: "main", side: "long", leverage: 5, estimatedFillPx: 2000.5, size: "1.4996", maxLeverage: 25 });
    expect(p.notionalUsd).toBeCloseTo(1.4996 * 2000.5, 2);
    expect(p.marginNeededUsd).toBeCloseTo((1.4996 * 2000.5) / 5, 2);
    expect(p.estimatedFeeUsd).toBeCloseTo(1.4996 * 2000.5 * 0.00045, 4);
    expect(p.feeBasis).toContain("base");
    expect(p.estimatedLiquidationPx).toBeCloseTo(2000.5 * (1 - (0.2 - 0.02) / 0.98), 1);
    expect(p.slippagePct).toBeCloseTo(0.025, 3); // 0.5 over a 2000 mid
    expect(p.flags).toEqual([]);
    expect(p.placesNothing).toContain("No order was built");
  });

  it("only ever reads: every request it makes is a known read type", async () => {
    await marketQueries.orderPreview({ coin: "xyz:TSLA", side: "short", usd: 500, leverage: 3, user: USER }, venue.opts);
    const types = new Set(venue.requests.map((q) => q.type));
    expect([...types].sort()).toEqual(["activeAssetData", "allPerpMetas", "l2Book", "metaAndAssetCtxs", "perpDexs", "perpsAtOpenInterestCap", "userFees"]);
  });

  it("a short sells into the bids on a builder dex", async () => {
    const p = (await marketQueries.orderPreview({ coin: "tsla", side: "sell", usd: 720, leverage: 10 }, venue.opts)).data as Preview;
    expect(p).toMatchObject({ coin: "xyz:TSLA", dex: "xyz", side: "short", estimatedFillPx: 359.95 });
    expect(p.estimatedLiquidationPx).toBeGreaterThan(359.95);
    expect(p.assumptions.join(" ")).toContain("deployer fee");
  });

  it("flags an order under $10, leverage over the cap, and a market at its open-interest cap", async () => {
    fx.l2Book = () => book("kPEPE", 0.004, 0.00001, 1_000_000);
    const p = (await marketQueries.orderPreview({ coin: "kpepe", side: "long", usd: 5, leverage: 50 }, venue.opts)).data as Preview;
    expect(flagsOf(p)).toEqual(["below_minimum", "above_max_leverage", "at_open_interest_cap"]);
  });

  it("lowers the max leverage in a higher margin tier", async () => {
    fx.l2Book = () => book("ETH", 2000, 1, 5000);
    const p = (await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 250_000, leverage: 20 }, venue.opts)).data as Preview;
    expect(p.maxLeverage).toBe(10); // the 100k+ tier
    expect(flagsOf(p)).toContain("above_max_leverage");
  });

  it("re-walks a coarser book when the size outruns the 20 levels, and flags what still does not fit", async () => {
    fx.l2Book = (b: Body) => (b.nSigFigs ? book("ETH", 2000, 10, 40) : book("ETH", 2000, 1, 2));
    const fits = (await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 500_000, leverage: 2 }, venue.opts)).data as Preview;
    expect(fits.book.precision).toBe("4 significant figures");
    expect(flagsOf(fits)).not.toContain("exceeds_visible_depth");
    const tooBig = (await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 50_000_000, leverage: 2 }, venue.opts)).data as Preview;
    expect(flagsOf(tooBig)).toContain("exceeds_visible_depth");
    expect(tooBig.notionalUsd).toBeLessThan(50_000_000);
  });

  it("flags isolated-only markets and sizes that round to nothing", async () => {
    fx.l2Book = () => book("xyz:GOLD", 3660, 0.5, 5);
    const p = (await marketQueries.orderPreview({ coin: "xyz:GOLD", side: "long", usd: 0.2, leverage: 2 }, venue.opts)).data as Preview;
    expect(flagsOf(p)).toEqual(["below_minimum", "at_open_interest_cap", "isolated_only", "size_rounds_to_zero"]);
  });

  it("with a user: uses the account's leverage and fee rate, and flags too little collateral", async () => {
    fx.activeAssetData = { leverage: { type: "cross", value: 4 }, maxTradeSzs: ["0.1", "0.1"], availableToTrade: ["100", "100"], markPx: "2000" };
    const p = (await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 2000, user: USER }, venue.opts)).data as Preview;
    expect(p.leverage).toBe(4);
    expect(p.feeBasis).toContain("this account");
    expect(p.estimatedFeeUsd).toBeCloseTo(p.notionalUsd * 0.000432, 4);
    expect(flagsOf(p)).toContain("insufficient_collateral"); // ~$500 needed, $100 there
    expect(p.account!.availableToTradeUsd).toBe(100);
  });

  it("assumes 1x and says so when no leverage is known; names what it could not read", async () => {
    const p = (await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 100, user: USER }, venue.opts)).data as Preview;
    expect(p.leverage).toBe(1);
    expect(p.assumptions[0]).toContain("1x assumed");
    expect(p.estimatedLiquidationPx).toBeNull();
    expect(p.unread).toEqual(["the account's leverage and available margin for this coin"]);
  });

  it("refuses spot pairs, unknown coins, bad sides and an unreadable book by name", async () => {
    expect((await marketQueries.orderPreview({ coin: "HYPE/USDC", side: "long", usd: 100 }, venue.opts)).status).toBe(400);
    expect((await marketQueries.orderPreview({ coin: "NOPE", side: "long", usd: 100 }, venue.opts)).status).toBe(404);
    expect((await marketQueries.orderPreview({ coin: "ETH", side: "sideways", usd: 100 }, venue.opts)).status).toBe(400);
    expect((await marketQueries.orderPreview({ coin: "BTC", side: "long", usd: 100 }, venue.opts)).status).toBe(502); // no BTC book in the fixtures
  });
});

describe("dexes", () => {
  it("lists each builder dex with its live markets, volume and busiest markets", async () => {
    const d = (await marketQueries.dexes({ top: 1 }, venue.opts)).data as {
      count: number;
      dexes: { dex: string; fullName: string; collateral: string; markets: number; delistedMarkets: number; volume24hUsd: number; topMarkets: { coin: string }[] }[];
      main: { markets: number };
    };
    expect(d.count).toBe(2);
    expect(d.dexes[0]).toMatchObject({ dex: "xyz", fullName: "XYZ", collateral: "USDC", markets: 3, delistedMarkets: 1, volume24hUsd: 207_000_000 });
    expect(d.dexes[0]!.topMarkets).toEqual([expect.objectContaining({ coin: "xyz:NVDA" })]);
    expect(d.dexes[1]!.dex).toBe("io");
    expect(d.main.markets).toBe(3);
  });

  it("says a dex is all delisted without reading it", async () => {
    fx.perpDexs = [null, { name: "xyz", fullName: "XYZ" }, { name: "io", fullName: "EntropyIO" }, { name: "gone", fullName: "Gone" }];
    fx.allPerpMetas = [...(baseFixtures().allPerpMetas as unknown[]), { universe: [{ name: "gone:X", szDecimals: 1, maxLeverage: 3, isDelisted: true }], marginTables: [], collateralToken: 0 }];
    const d = (await marketQueries.dexes({}, venue.opts)).data as { dexes: { dex: string; markets: number; volume24hUsd: number | null; status?: string }[]; unread?: string[] };
    expect(d.dexes.find((x) => x.dex === "gone")).toMatchObject({ markets: 0, volume24hUsd: null, status: "Every market on this dex is delisted." });
    expect(d.unread).toBeUndefined();
    expect(venue.requests.some((q) => q.type === "metaAndAssetCtxs" && q.dex === "gone")).toBe(false);
  });

  it("names a dex it could not read rather than showing zeros", async () => {
    fx.metaAndAssetCtxs = (b: Body) => (b.dex === "io" ? undefined : (baseFixtures().metaAndAssetCtxs as (b: Body) => unknown)(b));
    const d = (await marketQueries.dexes({}, venue.opts)).data as { dexes: { dex: string; markets: number | null; volume24hUsd: number | null }[]; unread: string[] };
    expect(d.unread).toEqual(["io"]);
    expect(d.dexes.find((x) => x.dex === "io")).toMatchObject({ markets: null, volume24hUsd: null });
  });
});

describe("funding_scan", () => {
  type Scan = {
    marketsScanned: number;
    highest: { coin: string; paidBy: string; annualizedPct: number; predicted: { venue: string; hourly: number; intervalHours: number }[] | null }[];
    lowest: { coin: string; paidBy: string }[];
  };

  it("ranks both ends and puts other venues on an hourly footing", async () => {
    const d = (await marketQueries.fundingScan({ first: 1 }, venue.opts)).data as Scan;
    expect(d.marketsScanned).toBe(3);
    expect(d.highest[0]).toMatchObject({ coin: "kPEPE", paidBy: "longs" });
    expect(d.highest[0]!.predicted).toEqual([expect.objectContaining({ venue: "hyperliquid", hourly: 0.0001 })]); // the null Bybit row is dropped
    expect(d.lowest[0]).toMatchObject({ coin: "ETH", paidBy: "shorts" });
    // The rate is also given as a percent per hour, and a ranking with no tie carries no tie note.
    const top = d.highest[0] as unknown as { fundingHourly: string; hourlyPct: number };
    expect(top.hourlyPct).toBeCloseTo(Number(top.fundingHourly) * 100, 10);
    expect((d as unknown as { highestTie?: unknown }).highestTie).toBeUndefined();
    const eth = (await marketQueries.fundingScan({ first: 3 }, venue.opts)).data as Scan;
    const binance = eth.highest.find((r) => r.coin === "ETH")!.predicted!.find((p) => p.venue === "binance")!;
    expect(binance).toMatchObject({ intervalHours: 8, hourly: 0.00001 }); // 0.00008 over 8 hours
  });

  it("leaves thin markets out, and scans builder dexes when asked", async () => {
    const d = (await marketQueries.fundingScan({ minVolumeUsd: 100_000_000 }, venue.opts)).data as Scan;
    expect(d.marketsScanned).toBe(2);
    const all = (await marketQueries.fundingScan({ dex: "all", first: 1 }, venue.opts)).data as Scan;
    expect(all.marketsScanned).toBe(7);
    const xyz = (await marketQueries.fundingScan({ dex: "xyz", first: 1 }, venue.opts)).data as Scan;
    expect(xyz.highest[0]).toMatchObject({ coin: "xyz:NVDA", predicted: null });
  });
});

describe("trades", () => {
  it("shapes the tape and sums each side", async () => {
    fx.recentTrades = [
      { coin: "xyz:TSLA", side: "B", px: "360", sz: "2", time: 30, tid: 3, users: ["0x" + "01".repeat(20), "0x" + "02".repeat(20)] },
      { coin: "xyz:TSLA", side: "A", px: "359", sz: "1", time: 20, tid: 2, users: ["0x" + "03".repeat(20), "0x" + "04".repeat(20)] },
    ];
    const d = (await marketQueries.trades({ coin: "tsla", first: 1 }, venue.opts)).data as {
      coin: string;
      dex: string;
      tradesRead: number;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      vwap: number;
      trades: Record<string, unknown>[];
    };
    expect(venue.requests.at(-1)).toMatchObject({ type: "recentTrades", coin: "xyz:TSLA" });
    expect(d).toMatchObject({ coin: "xyz:TSLA", dex: "xyz", tradesRead: 2, buyVolumeUsd: 720, sellVolumeUsd: 359 });
    expect(d.vwap).toBeCloseTo(1079 / 3, 2);
    expect(d.trades).toHaveLength(1);
    expect(d.trades[0]).toMatchObject({ side: "buy", notionalUsd: 720 });
    expect(d.trades[0]).not.toHaveProperty("buyer"); // addresses only on request
    const withUsers = (await marketQueries.trades({ coin: "tsla", includeUsers: true }, venue.opts)).data as { trades: { buyer: string }[] };
    expect(withUsers.trades[0]!.buyer).toBe("0x" + "01".repeat(20));
  });

  it("404s an unknown coin", async () => {
    expect((await marketQueries.trades({ coin: "NOPE" }, venue.opts)).status).toBe(404);
  });
});

describe("outcomes", () => {
  const META = {
    outcomes: [
      { outcome: 53892, name: "template:priceTouch", description: "perp:HYPE|priceDescription:HYPE-USDC perp mark|seconds:3|target:80|time:20270101-0000", sideSpecs: [{ name: "template:Yes" }, { name: "template:No" }], quoteToken: "USDC", venue: "out" },
      { outcome: 70373, name: "template:sportsContestWinner", description: "competition:NBA|participantA:North Side|participantB:South Side|shortNameA:NOR|shortNameB:SOU", sideSpecs: [{ name: "template:{shortNameA}" }, { name: "template:{shortNameB}" }], quoteToken: "USDC", venue: "out" },
      { outcome: 71586, name: "template fallback", description: "other", sideSpecs: [{ name: "Yes" }, { name: "No" }], quoteToken: "USDC", venue: "out" },
      { outcome: 71587, name: "template:sportsContestParticipant2", description: "participant:Reds", sideSpecs: [{ name: "Yes" }, { name: "No" }], quoteToken: "USDC", venue: "out" },
      { outcome: 71588, name: "template:sportsContestDraw2", description: "", sideSpecs: [{ name: "Yes" }, { name: "No" }], quoteToken: "USDC", venue: "out" },
      { outcome: 72042, name: "template:binaryPriceExternal", description: "feed:https://example.test/streams/btc-usd|instrument:BTC/USD|threshold:46656.25", sideSpecs: [{ name: "template:Yes" }, { name: "template:No" }], quoteToken: "USDC" },
    ],
    questions: [
      { question: 857, name: "template:sportsContestResult", description: "competition:Premier Cup|participantA:Reds|participantB:Blues|scheduledStart:20261220-1630", fallbackOutcome: 71586, namedOutcomes: [71587, 71588], settledNamedOutcomes: [] },
    ],
  };
  const MIDS = { "#538920": "0.135", "#538921": "0.865", "#703730": "0.35", "#703731": "0.65", "#715870": "0.74", "#715871": "0.26", "#715880": "0.2", "#715881": "0.8" };

  it("parses the template fields, keeping colons inside a value", () => {
    expect(parseOutcomeFields("perp:HYPE|target:80|time:20270101-0000")).toEqual({ perp: "HYPE", target: "80", time: "20270101-0000" });
    expect(parseOutcomeFields("feed:https://example.test/a|instrument:BTC/USD").feed).toBe("https://example.test/a");
    expect(parseOutcomeFields("")).toEqual({});
    expect(parseOutcomeFields("other")).toEqual({});
  });

  it("names sides from the template and encodes each side's coin", () => {
    expect(sideName("template:Yes", {})).toBe("Yes");
    expect(sideName("template:{shortNameA}", { shortNameA: "NOR" })).toBe("NOR");
    expect(sideName("template:{missing}", {})).toBe("{missing}");
    expect(outcomeCoin(53892, 0)).toBe("#538920");
    expect(outcomeCoin(1472, 1)).toBe("#14721");
  });

  it("attaches prices by coin and the question an outcome belongs to", () => {
    const shaped = shapeOutcomes(META, MIDS);
    expect(shaped[0]).toMatchObject({ outcome: 53892, template: "priceTouch", fields: { perp: "HYPE", target: "80" } });
    expect(shaped[0]!.sides).toEqual([
      { name: "Yes", coin: "#538920", price: "0.135" },
      { name: "No", coin: "#538921", price: "0.865" },
    ]);
    expect(shaped[1]!.sides.map((s) => s.name)).toEqual(["NOR", "SOU"]);
    expect(shaped[3]!.question).toMatchObject({ id: 857, template: "sportsContestResult", role: "named" });
    expect(shaped[2]!.question!.role).toBe("fallback");
    expect(shaped[5]!.sides[0]!.price).toBeNull(); // no mid for it
  });

  it("groups a question's outcomes together, fallback last", () => {
    const markets = groupOutcomes(shapeOutcomes(META, MIDS));
    expect(markets.map((m) => m.kind)).toEqual(["outcome", "outcome", "question", "outcome"]);
    const q = markets[2] as { kind: "question"; question: number; fields: Record<string, string>; outcomes: { outcome: number; role?: string }[] };
    expect(q.question).toBe(857);
    expect(q.fields.participantA).toBe("Reds");
    expect(q.outcomes.map((o) => o.outcome)).toEqual([71587, 71588, 71586]);
  });

  it("the tool filters by words across an outcome and its question, and by template", async () => {
    fx.outcomeMeta = META;
    fx.allMids = MIDS;
    const all = (await marketQueries.outcomes({}, venue.opts)).data as { totalOutcomes: number; matchedMarkets: number; templates: Record<string, number> };
    expect(all).toMatchObject({ totalOutcomes: 6, matchedMarkets: 4 });
    expect(all.templates.priceTouch).toBe(1);
    const cup = (await marketQueries.outcomes({ query: "premier blues" }, venue.opts)).data as { matchedOutcomes: number; markets: { kind: string }[]; templates?: unknown };
    expect(cup.matchedOutcomes).toBe(3);
    expect(cup.markets).toHaveLength(1);
    expect(cup.templates).toBeUndefined();
    const touch = (await marketQueries.outcomes({ template: "pricetouch" }, venue.opts)).data as { markets: { outcome: number }[] };
    expect(touch.markets.map((m) => m.outcome)).toEqual([53892]);
    expect(venue.requests.filter((q) => q.type === "outcomeMeta")).toHaveLength(1); // cached
  });

  it("says prices went unread instead of showing none", async () => {
    fx.outcomeMeta = META;
    delete fx.allMids;
    const d = (await marketQueries.outcomes({ first: 1 }, venue.opts)).data as { unread: string[]; markets: { sides: { price: string | null }[] }[] };
    expect(d.unread).toEqual(["prices"]);
    expect(d.markets[0]!.sides[0]!.price).toBeNull();
  });
});
