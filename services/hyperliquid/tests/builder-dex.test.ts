import { describe, it, expect, beforeEach } from "vitest";
import { queries, resolveCoin, clearMetaCaches, dexRegistry } from "@/lib/hyperliquid";
import { baseFixtures, mockVenue, USER, MAIN_META, MAIN_CTXS, XYZ_META, IO_META, PERP_DEXS, type Fixtures, type Body } from "./fixtures";

let fx: Fixtures;
let venue: ReturnType<typeof mockVenue>;

beforeEach(() => {
  clearMetaCaches();
  fx = baseFixtures();
  venue = mockVenue(fx);
});

describe("dex registry", () => {
  it("pairs perpDexs with allPerpMetas by position and skips the main book's null", async () => {
    const reg = await dexRegistry(venue.opts);
    expect(reg.ok).toBe(true);
    expect(reg.dexes.map((d) => d.name)).toEqual(["xyz", "io"]);
    expect(reg.dexes[0]!.universe.map((a) => a.name)).toContain("xyz:TSLA");
  });

  it("says it could not read instead of pretending there are no dexes", async () => {
    delete fx.perpDexs;
    const reg = await dexRegistry(venue.opts);
    expect(reg).toEqual({ ok: false, dexes: [] });
  });
});

describe("resolveCoin across dexes", () => {
  it("resolves a builder-dex coin in any case to the venue's exact spelling", async () => {
    expect(await resolveCoin("xyz:TSLA", venue.opts)).toMatchObject({ coin: "xyz:TSLA", kind: "perp", dex: "xyz" });
    expect(await resolveCoin("XYZ:tsla", venue.opts)).toMatchObject({ coin: "xyz:TSLA", kind: "perp", dex: "xyz" });
    expect(await resolveCoin(" Xyz:Gold ", venue.opts)).toMatchObject({ coin: "xyz:GOLD", dex: "xyz" });
  });

  it("keeps the main book first and its mixed-case names exact", async () => {
    expect(await resolveCoin("eth", venue.opts)).toMatchObject({ coin: "ETH", kind: "perp", dex: "main" });
    expect(await resolveCoin("KPEPE", venue.opts)).toMatchObject({ coin: "kPEPE", dex: "main" });
  });

  it("sends a bare ticker to the dex where it trades the most today and says so", async () => {
    // NVDA: xyz $150M vs io $13M.
    const nvda = await resolveCoin("nvda", venue.opts);
    expect(nvda).toMatchObject({ coin: "xyz:NVDA", kind: "perp", dex: "xyz" });
    expect(nvda!.note).toContain("Picked xyz:NVDA");
    expect(nvda!.note).toContain("io:NVDA");
  });

  it("weighs a same-named spot token against the builder dex by volume", async () => {
    // TSLA: a $12 spot pair and a $24M perp on xyz.
    const tsla = await resolveCoin("TSLA", venue.opts);
    expect(tsla).toMatchObject({ coin: "xyz:TSLA", kind: "perp", dex: "xyz" });
    expect(tsla!.note).toContain("spot TSLA/USDC");
    // Named outright, the spot pair is still reachable.
    expect(await resolveCoin("TSLA/USDC", venue.opts)).toMatchObject({ coin: "@2", kind: "spot" });
  });

  it("names the dex for a ticker only one dex lists", async () => {
    const gold = await resolveCoin("gold", venue.opts);
    expect(gold).toMatchObject({ coin: "xyz:GOLD", dex: "xyz" });
    expect(gold!.note).toContain('builder dex "xyz"');
  });

  it("still resolves spot-only tokens and outcome keys, and refuses unknowns", async () => {
    expect(await resolveCoin("HYPE", venue.opts)).toMatchObject({ coin: "@1", display: "HYPE/USDC", kind: "spot" });
    expect(await resolveCoin("#538920", venue.opts)).toMatchObject({ coin: "#538920", kind: "outcome" });
    expect(await resolveCoin("NOPE", venue.opts)).toBeNull();
    expect(await resolveCoin("nope:TSLA", venue.opts)).toBeNull();
    expect(await resolveCoin("xyz:NOPE", venue.opts)).toBeNull();
  });

  it("with the dex list unreadable, the main book and spot still resolve", async () => {
    delete fx.perpDexs;
    expect(await resolveCoin("eth", venue.opts)).toMatchObject({ coin: "ETH" });
    expect(await resolveCoin("HYPE", venue.opts)).toMatchObject({ kind: "spot" });
    // and a builder coin named outright is asked of the dex itself
    expect(await resolveCoin("xyz:tsla", venue.opts)).toMatchObject({ coin: "xyz:TSLA", dex: "xyz" });
  });
});

describe("markets: dex and sort", () => {
  const coins = (r: { data: unknown }) => (r.data as { markets: { coin: string; dex: string }[] }).markets.map((m) => m.coin);

  it("defaults to the main book by volume, and every row says its dex", async () => {
    const r = await queries.perpMarkets({}, venue.opts);
    expect(coins(r)).toEqual(["BTC", "ETH", "kPEPE"]);
    expect((r.data as { markets: { dex: string }[] }).markets.every((m) => m.dex === "main")).toBe(true);
    expect(venue.requests.some((q) => q.type === "perpDexs")).toBe(false); // the main book costs no dex read
  });

  it("lists one builder dex, without its delisted markets", async () => {
    const r = await queries.perpMarkets({ dex: "xyz" }, venue.opts);
    expect(coins(r)).toEqual(["xyz:NVDA", "xyz:GOLD", "xyz:TSLA"]);
    const gold = (r.data as { markets: { coin: string; onlyIsolated?: boolean }[] }).markets.find((m) => m.coin === "xyz:GOLD");
    expect(gold!.onlyIsolated).toBe(true);
  });

  it("merges every dex for dex=all", async () => {
    const r = await queries.perpMarkets({ dex: "all", first: 3 }, venue.opts);
    expect(coins(r)).toEqual(["BTC", "ETH", "xyz:NVDA"]);
    expect((r.data as { dexes: string[] }).dexes).toEqual(["main", "xyz", "io"]);
  });

  it("dex=all does not spend a read on a dex with every market delisted", async () => {
    fx.perpDexs = [...PERP_DEXS, { name: "gone", fullName: "Gone" }];
    fx.allPerpMetas = [MAIN_META, XYZ_META, IO_META, { universe: [{ name: "gone:X", szDecimals: 1, maxLeverage: 3, isDelisted: true }], marginTables: [], collateralToken: 0 }];
    const r = await queries.perpMarkets({ dex: "all" }, venue.opts);
    expect((r.data as { dexes: string[] }).dexes).toEqual(["main", "xyz", "io"]);
    expect(venue.requests.some((q) => q.type === "metaAndAssetCtxs" && q.dex === "gone")).toBe(false);
  });

  it("sorts by gainers, losers, funding and open interest", async () => {
    expect(coins(await queries.perpMarkets({ sort: "gainers" }, venue.opts))[0]).toBe("BTC"); // +4.17%
    expect(coins(await queries.perpMarkets({ sort: "losers" }, venue.opts))[0]).toBe("ETH"); // -4.76%
    expect(coins(await queries.perpMarkets({ sort: "funding_high" }, venue.opts))[0]).toBe("kPEPE");
    expect(coins(await queries.perpMarkets({ sort: "funding_low" }, venue.opts))[0]).toBe("ETH");
    expect(coins(await queries.perpMarkets({ sort: "open_interest" }, venue.opts))[0]).toBe("BTC"); // 40000 x 50000
    expect(coins(await queries.perpMarkets({ sort: "funding_high", minVolumeUsd: 100_000_000 }, venue.opts))).toEqual(["BTC", "ETH"]);
  });

  it("finds named coins on whatever dex lists them", async () => {
    const r = await queries.perpMarkets({ coins: ["btc", "XYZ:tsla", "gold", "DOGE"] }, venue.opts);
    expect(coins(r).sort()).toEqual(["BTC", "xyz:GOLD", "xyz:TSLA"]);
    expect((r.data as { note: string }).note).toContain("DOGE");
  });

  it("names the dexes it knows when asked for one it does not", async () => {
    const r = await queries.perpMarkets({ dex: "nope" }, venue.opts);
    expect(r.ok).toBe(false);
    expect(String(r.data)).toContain("xyz");
  });

  it("names a dex it could not read instead of dropping its markets silently", async () => {
    fx.metaAndAssetCtxs = (b: Body) => (b.dex === undefined ? [MAIN_META, MAIN_CTXS] : undefined);
    const r = await queries.perpMarkets({ dex: "all" }, venue.opts);
    expect(r.ok).toBe(true);
    expect((r.data as { unread: string[] }).unread).toEqual(["xyz", "io"]);
  });

  it("does not serve a price older than the context lifetime", async () => {
    await queries.perpMarkets({}, venue.opts);
    await queries.perpMarkets({}, venue.opts);
    expect(venue.requests.filter((q) => q.type === "metaAndAssetCtxs")).toHaveLength(1); // cached inside the window
    const realNow = Date.now;
    Date.now = () => realNow() + 20_000;
    try {
      await queries.perpMarkets({}, venue.opts);
    } finally {
      Date.now = realNow;
    }
    expect(venue.requests.filter((q) => q.type === "metaAndAssetCtxs")).toHaveLength(2); // re-read after 15 s
  });
});

describe("price across dexes", () => {
  it("unfiltered: main-book mids, and it says how many builder mids it left out", async () => {
    const r = await queries.prices({}, venue.opts);
    const d = r.data as { mids: Record<string, string>; note: string };
    // "PURR/USDC" is the one spot key the venue names in allMids; 0.1.0 returned it, so it stays.
    expect(Object.keys(d.mids)).toEqual(["BTC", "ETH", "kPEPE", "PURR/USDC"]);
    expect(d.note).toContain("4 builder-dex mids");
    expect(d.note).toContain("xyz");
  });

  it("dex=xyz and dex=all return the builder mids", async () => {
    const xyz = (await queries.prices({ dex: "xyz" }, venue.opts)).data as { mids: Record<string, string>; count: number };
    expect(Object.keys(xyz.mids)).toEqual(["xyz:TSLA", "xyz:NVDA", "xyz:GOLD"]);
    const all = (await queries.prices({ dex: "all" }, venue.opts)).data as { mids: Record<string, string>; count: number };
    expect(all.count).toBe(8); // 3 main perps, PURR/USDC, 4 builder
    expect(Object.keys(all.mids).some((k) => k.startsWith("@") || k.startsWith("#"))).toBe(false);
  });

  it("named coins resolve on builder dexes too", async () => {
    const r = await queries.prices({ coins: ["eth", "XYZ:tsla", "nvda", "NOPE"] }, venue.opts);
    const d = r.data as { mids: Record<string, string | null> };
    expect(d.mids).toMatchObject({ ETH: "2000.5", "xyz:TSLA": "360.1", "xyz:NVDA": "125.05", NOPE: null });
  });

  it("falls back to the plain read when the wide one fails, and says so", async () => {
    fx.allMids = (b: Body) => (b.dex === undefined ? { BTC: "50010" } : undefined);
    const r = await queries.prices({}, venue.opts);
    const d = r.data as { mids: Record<string, string>; note: string };
    expect(d.mids.BTC).toBe("50010");
    expect(d.note).toContain("could not be read");
  });
});

describe("orderbook, candles and funding on a builder dex", () => {
  it("orderbook sends the exact coin and reports the dex", async () => {
    const r = await queries.orderbook({ coin: "XYZ:tsla", depth: 2 }, venue.opts);
    expect(venue.requests.at(-1)).toMatchObject({ type: "l2Book", coin: "xyz:TSLA" });
    expect(r.data).toMatchObject({ coin: "xyz:TSLA", kind: "perp", dex: "xyz" });
  });

  it("orderbook says an empty book is a delisted market", async () => {
    const r = await queries.orderbook({ coin: "MATIC" }, venue.opts);
    expect(r.ok).toBe(true);
    expect((r.data as { note: string }).note).toContain("delisted");
  });

  it("candles resolve a bare stock ticker and pass the note along", async () => {
    const r = await queries.candles({ coin: "gold", interval: "1h" }, venue.opts);
    const sent = venue.requests.find((q) => q.type === "candleSnapshot") as { req: { coin: string } };
    expect(sent.req.coin).toBe("xyz:GOLD");
    expect(r.data).toMatchObject({ coin: "xyz:GOLD", dex: "xyz" });
  });

  it("funding no longer uppercases the coin (kPEPE and xyz:TSLA answered 500 before)", async () => {
    const k = await queries.funding({ coin: "kpepe" }, venue.opts);
    expect(k.ok).toBe(true);
    expect(venue.requests.find((q) => q.type === "fundingHistory")).toMatchObject({ coin: "kPEPE" });
    expect((k.data as { predictedByVenue: unknown[] }).predictedByVenue).toHaveLength(2);

    const t = await queries.funding({ coin: "xyz:tsla" }, venue.opts);
    expect(t.ok).toBe(true);
    const d = t.data as { coin: string; dex: string; predictedByVenue: unknown; predictedNote: string; latest: { annualizedPct: number } };
    expect(d).toMatchObject({ coin: "xyz:TSLA", dex: "xyz", predictedByVenue: null });
    expect(d.predictedNote).toContain("main-book");
    expect(d.latest.annualizedPct).toBeCloseTo(0.00002 * 24 * 365 * 100, 2);
  });

  it("funding refuses a spot pair and an unknown coin by name", async () => {
    expect((await queries.funding({ coin: "HYPE/USDC" }, venue.opts)).status).toBe(404);
    expect((await queries.funding({ coin: "NOPE" }, venue.opts)).status).toBe(404);
  });
});

describe("portfolio and open orders across dexes", () => {
  it("keeps perp.positions as the main book and adds the builder dexes beside it", async () => {
    const r = await queries.portfolio({ user: USER }, venue.opts);
    const d = r.data as {
      perp: {
        accountValueUsd: string;
        withdrawableUsd: string;
        availableToTradeUsd: string;
        positions: { coin: string }[];
        dexes: { dex: string; accountValueUsd: string; positions: { coin: string }[] }[];
        dexesUnread?: string[];
      };
    };
    expect(d.perp.accountValueUsd).toBe("10000");
    expect(d.perp.positions.map((p) => p.coin)).toEqual(["BTC", "ETH"]); // unchanged: main only
    expect(d.perp.dexes).toHaveLength(1); // io holds nothing, so it is not listed
    expect(d.perp.dexes[0]).toMatchObject({ dex: "xyz", accountValueUsd: "3000" });
    expect(d.perp.dexes[0]!.positions[0]!.coin).toBe("xyz:TSLA");
    expect(d.perp.dexesUnread).toBeUndefined();
  });

  it("names the dexes it could not read", async () => {
    fx.clearinghouseState = (b: Body) => (b.dex === "xyz" ? undefined : baseFixtures().clearinghouseState && (b.dex === undefined ? { withdrawable: "1", assetPositions: [] } : { assetPositions: [] }));
    const r = await queries.portfolio({ user: USER }, venue.opts);
    expect((r.data as { perp: { dexesUnread: string[] } }).perp.dexesUnread).toEqual(["xyz"]);
  });

  it("open orders ask for every dex in one read", async () => {
    const r = await queries.openOrders({ user: USER }, venue.opts);
    expect(venue.requests.at(-1)).toMatchObject({ type: "frontendOpenOrders", dex: "ALL_DEXS" });
    const d = r.data as { count: number; orders: { coin: string }[]; note?: string };
    expect(d.count).toBe(3);
    expect(d.orders.map((o) => o.coin)).toContain("xyz:TSLA");
    expect(d.note).toBeUndefined();
  });

  it("open orders fall back to the main book and say what is missing", async () => {
    fx.frontendOpenOrders = (b: Body) => (b.dex === undefined ? [{ coin: "BTC", oid: 1 }] : undefined);
    const d = (await queries.openOrders({ user: USER }, venue.opts)).data as { count: number; note: string };
    expect(d.count).toBe(1);
    expect(d.note).toContain("Main book only");
  });
});

describe("builder-dex rows never push a 0.1.0 answer past the size limit", () => {
  const pos = (coin: string) => ({ type: "oneWay", position: { coin, szi: "1.0", leverage: { type: "cross", value: 5 }, entryPx: "100.0", positionValue: "100.0", unrealizedPnl: "0.0", returnOnEquity: "0.0", liquidationPx: null, marginUsed: "20.0", maxLeverage: 10, cumFunding: { allTime: "0.0", sinceOpen: "0.0", sinceChange: "0.0" } } });

  it("portfolio lists the builder positions that fit and counts the rest", async () => {
    const many = Array.from({ length: 200 }, (_, i) => pos(`xyz:S${i}`));
    fx.clearinghouseState = (b: Body) =>
      b.dex === undefined
        ? { marginSummary: { accountValue: "50" }, withdrawable: "50", assetPositions: [pos("ETH")] }
        : b.dex === "xyz"
          ? { marginSummary: { accountValue: "4000" }, withdrawable: "1", assetPositions: many }
          : { assetPositions: [] };
    const r = await queries.portfolio({ user: USER }, venue.opts);
    const d = r.data as { perp: { positions: { coin: string }[]; dexes: { dex: string; positionCount: number; positions: unknown[] }[]; dexesNote: string } };
    expect(JSON.stringify(d).length).toBeLessThanOrEqual(24_000); // it is still an object, not a clipped preview
    expect(d.perp.positions.map((p) => p.coin)).toEqual(["ETH"]);
    const xyz = d.perp.dexes.find((x) => x.dex === "xyz")!;
    expect(xyz.positionCount).toBe(200);
    expect(xyz.positions.length).toBeGreaterThan(20);
    expect(xyz.positions.length).toBeLessThan(200);
    expect(d.perp.dexesNote).toContain(`${200 - xyz.positions.length} builder-dex positions are not listed`);
  });

  it("portfolio says nothing extra when everything fits", async () => {
    const d = (await queries.portfolio({ user: USER }, venue.opts)).data as { perp: { dexes: { positionCount: number; positions: unknown[] }[]; dexesNote?: string } };
    expect(d.perp.dexesNote).toBeUndefined();
    for (const x of d.perp.dexes) expect(x.positions).toHaveLength(x.positionCount);
  });

  it("open_orders keeps every main-book order first, then the builder orders that fit", async () => {
    const order = (coin: string, oid: number) => ({ coin, side: "B", limitPx: "100.0", sz: "1.0", oid, timestamp: 1, triggerCondition: "N/A", isTrigger: false, triggerPx: "0.0", children: [], isPositionTpsl: false, reduceOnly: false, orderType: "Limit", origSz: "1.0", tif: "Gtc", cloid: null });
    const main = Array.from({ length: 30 }, (_, i) => order("ETH", i));
    const xyz = Array.from({ length: 300 }, (_, i) => order("xyz:TSLA", 1000 + i));
    // The venue mixes them; the tool lists the main book first.
    fx.frontendOpenOrders = (b: Body) => (b.dex === "ALL_DEXS" ? [...xyz.slice(0, 150), ...main, ...xyz.slice(150)] : main);
    const d = (await queries.openOrders({ user: USER }, venue.opts)).data as { count: number; orders: { coin: string; oid: number }[]; notListed: number; note: string };
    expect(JSON.stringify(d).length).toBeLessThanOrEqual(24_000);
    expect(d.count).toBe(330);
    expect(d.orders.slice(0, 30).map((o) => o.oid)).toEqual(main.map((o) => o.oid));
    expect(d.orders.length).toBeGreaterThan(30);
    expect(d.notListed).toBe(330 - d.orders.length);
    expect(d.note).toContain(`${d.notListed} builder-dex orders are not listed here (${d.notListed} on xyz)`);
  });

  it("open_orders adds nothing when everything fits", async () => {
    const d = (await queries.openOrders({ user: USER }, venue.opts)).data as { count: number; orders: unknown[]; notListed?: number; note?: string };
    expect(d.orders).toHaveLength(d.count);
    expect(d.notListed).toBeUndefined();
    expect(d.note).toBeUndefined();
  });
});
