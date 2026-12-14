import { describe, it, expect, beforeEach } from "vitest";
import { clearMetaCaches } from "@/lib/hyperliquid";
import {
  accountQueries,
  enrichPosition,
  summarizeFunding,
  summarizeSeries,
  finalOrderStates,
  finalTwapStates,
  fundingWindowHours,
  readRecentFills,
  valueGap,
  orderOutcome,
  shapeFees,
  shapeOrder,
} from "@/lib/account";
import { baseFixtures, mockVenue, USER, CHS_MAIN, CHS_XYZ, USER_FEES, type Fixtures, type Body } from "./fixtures";

let fx: Fixtures;
let venue: ReturnType<typeof mockVenue>;

beforeEach(() => {
  clearMetaCaches();
  fx = baseFixtures();
  venue = mockVenue(fx);
});

describe("enrichPosition", () => {
  it("works out a short: mark from value, distance up to liquidation, funding received", () => {
    const p = enrichPosition(CHS_MAIN.assetPositions[0]!.position);
    expect(p).toMatchObject({
      coin: "BTC",
      dex: "main",
      side: "short",
      size: "0.4",
      szi: "-0.4",
      entryPx: 52000,
      markPx: 50000, // 20000 / 0.4
      valueUsd: 20000,
      unrealizedPnlUsd: 800,
      returnOnMarginPct: 38.46,
      leverage: 10,
      leverageType: "cross",
      liquidationPx: 70000,
      liquidationDistancePct: 40, // (70000 - 50000) / 50000
      marginUsedUsd: 2000,
      fundingPaidSinceOpenUsd: -12.5, // negative = received
    });
  });

  it("works out a long on a builder dex: distance down to liquidation, funding paid", () => {
    const p = enrichPosition(CHS_XYZ.assetPositions[0]!.position);
    expect(p).toMatchObject({ coin: "xyz:TSLA", dex: "xyz", side: "long", markPx: 360, leverageType: "isolated", liquidationPx: 324, liquidationDistancePct: 10, fundingPaidSinceOpenUsd: 1.5 });
  });

  it("says null, not zero, when the venue gives no liquidation price", () => {
    const p = enrichPosition(CHS_MAIN.assetPositions[1]!.position);
    expect(p.liquidationPx).toBeNull();
    expect(p.liquidationDistancePct).toBeNull();
  });

  it("keeps a tiny price's digits", () => {
    const p = enrichPosition({ coin: "kPEPE", szi: "1000000", positionValue: "4123.4", entryPx: "0.0040001" });
    expect(p.markPx).toBe(0.0041234);
    expect(p.entryPx).toBe(0.0040001);
  });
});

describe("positions tool", () => {
  it("lists every dex's positions, largest first, with totals", async () => {
    const r = await accountQueries.positions({ user: USER }, venue.opts);
    const d = r.data as { count: number; positions: { coin: string }[]; totals: Record<string, number>; dexes: { dex: string }[]; unread?: string[] };
    expect(d.positions.map((p) => p.coin)).toEqual(["BTC", "ETH", "xyz:TSLA"]);
    expect(d.totals).toMatchObject({ notionalUsd: 37200, unrealizedPnlUsd: 500, marginUsedUsd: 3220, fundingPaidSinceOpenUsd: -7.75 });
    expect(d.dexes.map((x) => x.dex)).toEqual(["main", "xyz"]);
    expect(d.unread).toBeUndefined();
  });

  it("filters by coin, bare or dex-qualified", async () => {
    const bare = (await accountQueries.positions({ user: USER, coin: "tsla" }, venue.opts)).data as { positions: { coin: string }[] };
    expect(bare.positions.map((p) => p.coin)).toEqual(["xyz:TSLA"]);
  });

  it("fails when the main book cannot be read, and names an unread builder dex", async () => {
    fx.clearinghouseState = (b: Body) => (b.dex === undefined ? undefined : CHS_XYZ);
    expect((await accountQueries.positions({ user: USER }, venue.opts)).ok).toBe(false);
    fx.clearinghouseState = (b: Body) => (b.dex === undefined ? CHS_MAIN : b.dex === "xyz" ? undefined : { assetPositions: [] });
    const d = (await accountQueries.positions({ user: USER }, venue.opts)).data as { unread: string[]; count: number };
    expect(d.unread).toEqual(["xyz"]);
    expect(d.count).toBe(2);
  });
});

describe("account tool", () => {
  type Account = {
    accountMode: string | null;
    value: { totalUsd: number | null; perpUsd: number | null; spotUsd: number | null; note?: string };
    availableToTradeUsd: number | null;
    margin: { usedUsd: number; usedPctOfValue: number; notionalUsd: number; accountLeverage: number };
    unrealizedPnlUsd: number;
    pnl: Record<string, { pnlUsd: number; volumeUsd: number }> | null;
    positionCount: number;
    positions: { coin: string }[];
    openOrders: { count: number; first: { coin: string; side: string; triggerPx: string | null }[] } | null;
    recentFills: { coin: string; direction: string; closedPnlUsd: number; fee: string }[] | null;
    funding: { paidUsd: number; receivedUsd: number; netUsd: number; complete: boolean } | null;
    fees: { perpTakerRate: string } | null;
    spot: { balances: { coin: string; usdValue: number | null }[]; totalUsd: number; unpriced: string[] } | null;
    unread: string[];
    noAccount?: boolean;
  };

  it("returns the whole account from one call", async () => {
    const r = await accountQueries.account({ user: USER }, venue.opts);
    expect(r.ok).toBe(true);
    const d = r.data as Account;
    expect(d.accountMode).toBe("default");
    expect(d.value).toMatchObject({ totalUsd: 13000, perpUsd: 13000, spotUsd: 2101 }); // 1500 USDC + 10 HYPE x 60.1; USDH unpriced
    expect(d.availableToTradeUsd).toBe(7000);
    expect(d.margin).toEqual({ usedUsd: 3220, usedPctOfValue: 24.77, notionalUsd: 37200, accountLeverage: 2.86 });
    expect(d.unrealizedPnlUsd).toBe(500);
    expect(d.pnl).toMatchObject({ day: { pnlUsd: 200, volumeUsd: 27000 }, week: { pnlUsd: 1000 }, month: { pnlUsd: -400 }, allTime: { pnlUsd: 2500 } });
    expect(d.pnl!.perpDay).toBeUndefined();
    expect(d.positionCount).toBe(3);
    expect(d.openOrders!.count).toBe(3);
    expect(d.openOrders!.first[1]).toMatchObject({ coin: "ETH", side: "sell", triggerPx: "1900" });
    expect(d.recentFills![1]).toMatchObject({ coin: "ETH", direction: "Close Long", closedPnlUsd: 50, fee: "0.96" });
    expect(d.funding).toMatchObject({ paidUsd: 0.625, receivedUsd: 0.5, netUsd: -0.125, complete: true });
    expect(d.fees!.perpTakerRate).toBe("0.000432");
    expect(d.spot!.unpriced).toEqual(["USDH"]);
    expect(d.unread).toEqual([]);
    expect(d.noAccount).toBeUndefined();
  });

  it("a part that could not be read is null and named, never zero", async () => {
    delete fx.userFills;
    delete fx.userFunding;
    delete fx.userFees;
    delete fx.portfolio;
    delete fx.frontendOpenOrders;
    delete fx.spotClearinghouseState;
    delete fx.userAbstraction;
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as Account;
    expect(d.recentFills).toBeNull();
    expect(d.funding).toBeNull();
    expect(d.fees).toBeNull();
    expect(d.pnl).toBeNull();
    expect(d.openOrders).toBeNull();
    expect(d.spot).toBeNull();
    expect(d.value.totalUsd).toBeNull();
    expect(d.value.perpUsd).toBe(13000); // positions were still read
    expect(d.unread).toEqual(["account mode", "spot balances", "P&L by period", "open orders", "fills", "funding paid and received", "fee rates"]);
  });

  it("with the main book unread, no margin figure is invented", async () => {
    fx.clearinghouseState = (b: Body) => (b.dex === undefined ? undefined : CHS_XYZ);
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as Account;
    expect(d.unread).toContain("main-book positions and margin");
    expect(d.value.perpUsd).toBeNull();
    expect(d.availableToTradeUsd).toBeNull();
    expect(d.margin.usedUsd).toBeNull();
  });

  it("a unified account trades against free spot USDC and is told not to add the parts", async () => {
    fx.userAbstraction = "unifiedAccount";
    fx.clearinghouseState = (b: Body) => (b.dex === undefined ? { ...CHS_MAIN, withdrawable: "0.0" } : { assetPositions: [] });
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as Account;
    expect(d.availableToTradeUsd).toBe(1000); // 1500 - 500 held
    expect(d.value.note).toContain("do not add");
  });

  it("says so when the address has no account at all", async () => {
    const empty = { marginSummary: { accountValue: "0.0", totalNtlPos: "0.0", totalMarginUsed: "0.0" }, withdrawable: "0.0", assetPositions: [] };
    fx.clearinghouseState = empty;
    fx.spotClearinghouseState = { balances: [] };
    fx.portfolio = [["day", { accountValueHistory: [[1, "0.0"]], pnlHistory: [[1, "0.0"]], vlm: "0.0" }]];
    fx.frontendOpenOrders = [];
    fx.userFills = [];
    fx.userFunding = [];
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as Account;
    expect(d.noAccount).toBe(true);
    expect(d.positions).toEqual([]);
  });

  it("pages funding forward when the venue cuts a window at 500 rows", async () => {
    const base = Date.now() - 3 * 24 * 3_600_000;
    const all = Array.from({ length: 700 }, (_, i) => ({ time: base + i, delta: { type: "funding", coin: "BTC", usdc: "-1", szi: "1", fundingRate: "0.0000125" } }));
    // As the venue does: rows at or after startTime, oldest first, 500 at most.
    fx.userFunding = (b: Body) => all.filter((r) => r.time >= Number(b.startTime)).slice(0, 500);
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as { funding: { payments: number; paidUsd: number; complete: boolean } };
    expect(d.funding).toMatchObject({ payments: 700, paidUsd: 700, complete: true });
    expect(venue.requests.filter((q) => q.type === "userFunding")).toHaveLength(2);
  });

  it("says the window is incomplete when the page cap is hit", async () => {
    const base = Date.now() - 3 * 24 * 3_600_000;
    fx.userFunding = (b: Body) => {
      const start = Math.max(Number(b.startTime), base);
      return Array.from({ length: 500 }, (_, k) => ({ time: start + k, delta: { coin: "BTC", usdc: "1" } }));
    };
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as { funding: { complete: boolean; note: string; toTime: number } };
    expect(d.funding.complete).toBe(false);
    expect(d.funding.note).toContain("OLDEST");
  });
});

describe("valueGap", () => {
  it("is true only when the venue's total is clearly more than perps + spot", () => {
    expect(valueGap(138_322_210, 2_027_559, 0)).toBe(true); // HLP: the rest is in child vaults
    expect(valueGap(1000, 600, 400)).toBe(false);
    expect(valueGap(1000.5, 600, 400)).toBe(false); // under $1
    expect(valueGap(1005, 600, 400)).toBe(false); // under 1%
    expect(valueGap(900, 600, 400)).toBe(false); // less, not more
    expect(valueGap(null, 600, 400)).toBe(false);
    expect(valueGap(1000, 600, null)).toBe(false);
  });
});

describe("reading inside the venue's rate limit", () => {
  it("shrinks the funding window as positions grow, so the newest hours are read whole", () => {
    expect(fundingWindowHours(0)).toBe(168);
    expect(fundingWindowHours(3)).toBe(168);
    expect(fundingWindowHours(6)).toBe(150);
    expect(fundingWindowHours(42)).toBe(21);
    expect(fundingWindowHours(5000)).toBe(1);
  });

  it("the account tool says when funding covers less than 7 days", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ type: "oneWay", position: { coin: `C${i}`, szi: "1", positionValue: "10" } }));
    fx.clearinghouseState = (b: Body) => (b.dex === undefined ? { marginSummary: { accountValue: "300" }, withdrawable: "1", assetPositions: many } : { assetPositions: [] });
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as { funding: { note: string } };
    expect(d.funding.note).toContain("last 30 hours");
    const sent = venue.requests.find((q) => q.type === "userFunding") as { startTime: number; endTime: number };
    expect(Math.round((sent.endTime - sent.startTime) / 3_600_000)).toBe(30);
  });

  it("reads the last day of fills first and only falls back when the day was quiet", async () => {
    const f = (time: number) => ({ coin: "ETH", px: "1", sz: "1", time });
    fx.userFillsByTime = [f(1), f(5), f(3), f(2), f(4)];
    const busy = await readRecentFills(USER, venue.opts);
    expect(busy!.map((x) => x.time)).toEqual([5, 4, 3, 2, 1]); // newest first
    expect(venue.requests.some((q) => q.type === "userFills")).toBe(false);
    fx.userFillsByTime = [f(9)];
    fx.userFills = [f(9), f(8)];
    const quiet = await readRecentFills(USER, venue.opts);
    expect(quiet!.map((x) => x.time)).toEqual([9, 8]);
    delete fx.userFills;
    expect((await readRecentFills(USER, venue.opts))!.map((x) => x.time)).toEqual([9]); // the day read still stands
    delete fx.userFillsByTime;
    expect(await readRecentFills(USER, venue.opts)).toBeNull();
  });
});

describe("summarizeFunding", () => {
  it("splits paid from received per coin (usdc negative = paid)", () => {
    const s = summarizeFunding(
      [
        { time: 1, delta: { coin: "BTC", usdc: "2" } },
        { time: 2, delta: { coin: "BTC", usdc: "-0.5" } },
        { time: 2, delta: { coin: "ETH", usdc: "-3" } },
      ],
      0,
      10,
      true,
    );
    expect(s).toMatchObject({ paidUsd: 3.5, receivedUsd: 2, netUsd: -1.5, payments: 3 });
    expect(s.byCoin[0]).toEqual({ coin: "ETH", netUsd: -3, paidUsd: 3, receivedUsd: 0 });
  });
});

describe("pnl", () => {
  it("keeps first and last, caps the points, and measures on the full series", () => {
    const av = Array.from({ length: 200 }, (_, i) => [i, String(1000 + i)] as [number, string]);
    const pnl = Array.from({ length: 200 }, (_, i) => [i, String(i < 100 ? i : 200 - i)] as [number, string]); // up to 99, then down to 1
    pnl[150] = [150, "-40"]; // a spike the downsample may skip
    const s = summarizeSeries(av, pnl, 60);
    expect(s.points.length).toBeLessThanOrEqual(60);
    expect(s.points[0]!.t).toBe(0);
    expect(s.points.at(-1)!.t).toBe(199);
    expect(s.sourcePoints).toBe(200);
    expect(s.best).toEqual({ t: 100, pnlUsd: 100 });
    expect(s.worst).toEqual({ t: 150, pnlUsd: -40 });
    expect(s.maxDrawdown).toMatchObject({ usd: 140, fromT: 100, toT: 150 });
    expect(s.change).toEqual({ accountValueUsd: 199, pnlUsd: 1 });
  });

  it("the tool reads the asked period and scope", async () => {
    const week = (await accountQueries.pnl({ user: USER }, venue.opts)).data as { period: string; end: { pnlUsd: number }; maxDrawdown: { usd: number; pctOfValueAtPeak: number }; best: { pnlUsd: number }; worst: { pnlUsd: number }; volumeUsd: number };
    expect(week).toMatchObject({ period: "week", volumeUsd: 150000, end: { pnlUsd: 1000 }, best: { pnlUsd: 2000 }, worst: { pnlUsd: -1000 } });
    expect(week.maxDrawdown).toMatchObject({ usd: 3000, pctOfValueAtPeak: 21.43 }); // 3000 / 14000
    const perp = (await accountQueries.pnl({ user: USER, period: "day", scope: "perp" }, venue.opts)).data as { end: { pnlUsd: number } };
    expect(perp.end.pnlUsd).toBe(180);
    const none = await accountQueries.pnl({ user: USER, period: "month", scope: "perp" }, venue.opts);
    expect(none.status).toBe(404);
  });

  it("a flat series has no drawdown", () => {
    expect(summarizeSeries([[1, "5"], [2, "5"]], [[1, "0"], [2, "0"]]).maxDrawdown).toBeNull();
    expect(summarizeSeries([], []).start).toBeNull();
  });
});

describe("fees", () => {
  it("sums the last 14 days and finds the next tier", () => {
    const f = shapeFees(USER_FEES, { referredBy: { code: "FRIEND" }, unclaimedRewards: "1.5", referrerState: { data: { code: "MINE", nReferrals: 2 } } });
    expect(f.rates).toMatchObject({ perpTakerRate: "0.000432", perpTakerPct: 0.0432, referralDiscountPct: 4 });
    expect(f.volume14dUsd).toBe(21000); // 14 x (1000 + 500), the 15th row left out
    expect(f.nextVolumeTier).toMatchObject({ atVolumeUsd: 5000000, volumeToGoUsd: 4979000 });
    expect(f.referral).toMatchObject({ referredByCode: "FRIEND", ownCode: "MINE", referrals: 2 });
    expect(f.daily).toHaveLength(14);
  });

  it("the tool survives an unreadable referral", async () => {
    const d = (await accountQueries.fees({ user: USER }, venue.opts)).data as { referral: unknown; unread: string[]; rates: { perpMakerRate: string } };
    expect(d.rates.perpMakerRate).toBe("0.000144");
    expect(d.referral).toBeNull();
    expect(d.unread).toEqual(["referral state"]);
  });
});

describe("order history", () => {
  const o = (oid: number, status: string, ts: number, extra: Record<string, unknown> = {}) => ({
    order: { coin: "ETH", side: "B", limitPx: "1900", sz: status === "filled" ? "0.0" : "2", origSz: "2", oid, timestamp: 1, orderType: "Limit", tif: "Gtc", ...extra },
    status,
    statusTimestamp: ts,
  });

  it("keeps one row per order: its final status, even when the open row shares the timestamp", () => {
    const rows = [o(1, "filled", 50), o(1, "open", 50), o(2, "open", 40), o(3, "perpMarginRejected", 30), o(4, "open", 10), o(4, "reduceOnlyCanceled", 20)];
    const final = finalOrderStates(rows);
    expect(final.map((r) => [r.order!.oid, r.status])).toEqual([
      [1, "filled"],
      [2, "open"],
      [3, "perpMarginRejected"],
      [4, "reduceOnlyCanceled"],
    ]);
  });

  it("sorts statuses into outcomes", () => {
    expect(orderOutcome("iocCancelRejected")).toBe("rejected");
    expect(orderOutcome("marginCanceled")).toBe("canceled");
    expect(orderOutcome("scheduledCancel")).toBe("canceled");
    expect(orderOutcome("triggered")).toBe("triggered");
  });

  it("the tool says why, counts by outcome and filters", async () => {
    fx.historicalOrders = [o(1, "filled", 50), o(1, "open", 50), o(3, "perpMarginRejected", 30, { coin: "xyz:TSLA" }), o(4, "open", 10)];
    const all = (await accountQueries.orderHistory({ user: USER }, venue.opts)).data as { ordersRead: number; byOutcome: Record<string, number>; orders: { oid: number; why: string; filledSize: string; outcome: string }[] };
    expect(all.ordersRead).toBe(3);
    expect(all.byOutcome).toEqual({ filled: 1, rejected: 1, open: 1 });
    expect(all.orders[0]).toMatchObject({ oid: 1, outcome: "filled", filledSize: "2" });
    const rejected = (await accountQueries.orderHistory({ user: USER, outcome: "rejected", coin: "tsla" }, venue.opts)).data as { orders: { why: string }[] };
    expect(rejected.orders).toHaveLength(1);
    expect(rejected.orders[0]!.why).toContain("not enough margin");
  });

  it("shapeOrder reads a trigger order and leaves a plain limit's trigger fields null", () => {
    expect(shapeOrder({ coin: "ETH", side: "A", isTrigger: true, triggerPx: "1900", triggerCondition: "Price below 1900", orderType: "Stop Market", reduceOnly: true })).toMatchObject({ side: "sell", triggerPx: "1900", type: "Stop Market", reduceOnly: true, dex: "main" });
    expect(shapeOrder({ coin: "xyz:TSLA", side: "B", isTrigger: false, triggerPx: "0.0", triggerCondition: "N/A" })).toMatchObject({ side: "buy", triggerPx: null, triggerCondition: null, dex: "xyz" });
    expect(shapeOrder({ coin: "@107", side: "B" }).dex).toBeNull();
  });
});

describe("twap", () => {
  const t = (id: number, status: string, time: number, executed = "0.0", ntl = "0.0") => ({
    time,
    twapId: id,
    state: { coin: "xyz:TSLA", side: "A", sz: "100", executedSz: executed, executedNtl: ntl, minutes: 90, reduceOnly: false, randomize: false, timestamp: id * 1000 },
    status: { status },
  });

  it("keeps each TWAP's ending row over its activation row", () => {
    const final = finalTwapStates([t(2, "activated", 20), t(1, "finished", 15, "100", "36000"), t(1, "activated", 10)]);
    expect(final.map((r) => [r.twapId, r.status!.status])).toEqual([
      [2, "activated"],
      [1, "finished"],
    ]);
  });

  it("a running TWAP's progress comes from its slice fills; a finished one's from the venue", async () => {
    fx.twapHistory = [t(2, "activated", 20), t(1, "finished", 15, "100", "36000"), t(1, "activated", 10)];
    fx.userTwapSliceFills = [
      { fill: { coin: "xyz:TSLA", px: "360", sz: "10", side: "A", time: 5, dir: "Close Long", closedPnl: "1", fee: "0.1" }, twapId: 2 },
      { fill: { coin: "xyz:TSLA", px: "362", sz: "10", side: "A", time: 4, dir: "Close Long", closedPnl: "1", fee: "0.1" }, twapId: 2 },
    ];
    const d = (await accountQueries.twap({ user: USER }, venue.opts)).data as {
      count: number;
      running: number;
      twaps: { twapId: number; status: string; executedPct: number; avgPx: number; sliceFillsRead: number; side: string }[];
      recentSliceFills: { twapId: number }[];
    };
    expect(d.count).toBe(2);
    expect(d.running).toBe(1);
    expect(d.twaps[0]).toMatchObject({ twapId: 2, status: "activated", side: "sell", executedPct: 20, avgPx: 361, sliceFillsRead: 2 });
    expect(d.twaps[1]).toMatchObject({ twapId: 1, status: "finished", executedPct: 100, avgPx: 360 });
    expect(d.recentSliceFills).toHaveLength(2);
  });
});

describe("an account with more positions than fit one answer", () => {
  const many = Array.from({ length: 150 }, (_, i) => ({
    type: "oneWay",
    position: { coin: `xyz:S${i}`, szi: "1.0", leverage: { type: "cross", value: 5 }, entryPx: "100.0", positionValue: String(100 + i), unrealizedPnl: "0.0", returnOnEquity: "0.0", liquidationPx: null, marginUsed: "20.0", maxLeverage: 10, cumFunding: { allTime: "0.0", sinceOpen: "0.0", sinceChange: "0.0" } },
  }));
  beforeEach(() => {
    fx.clearinghouseState = (b: Body) =>
      b.dex === "xyz" ? { marginSummary: { accountValue: "4000" }, withdrawable: "1", assetPositions: many } : { marginSummary: { accountValue: "0" }, withdrawable: "0", assetPositions: [] };
  });

  it("positions lists the largest that fit and counts the rest", async () => {
    const d = (await accountQueries.positions({ user: USER }, venue.opts)).data as { count: number; positions: { coin: string }[]; positionsNotListed: number; positionsNote: string; totals: { notionalUsd: number } };
    expect(JSON.stringify(d).length).toBeLessThanOrEqual(24_000);
    expect(d.count).toBe(150);
    expect(d.positions[0]!.coin).toBe("xyz:S149"); // the largest by value
    expect(d.positions.length + d.positionsNotListed).toBe(150);
    expect(d.positionsNotListed).toBeGreaterThan(0);
    expect(d.totals.notionalUsd).toBe(many.reduce((a, p) => a + Number(p.position.positionValue), 0)); // totals cover all 150
    expect(d.positionsNote).toContain("smaller positions are not listed");
  });

  it("account stays an object, with every other part intact", async () => {
    const d = (await accountQueries.account({ user: USER }, venue.opts)).data as { positionCount: number; positions: unknown[]; positionsNotListed: number; fees: unknown; spot: unknown; unread: string[] };
    expect(JSON.stringify(d).length).toBeLessThanOrEqual(24_000);
    expect(d.positionCount).toBe(150);
    expect(d.positions.length + d.positionsNotListed).toBe(150);
    expect(d.fees).not.toBeNull();
    expect(d.spot).not.toBeNull();
  });

  it("a normal account gets every position and no note", async () => {
    fx = baseFixtures();
    venue = mockVenue(fx);
    const d = (await accountQueries.positions({ user: USER }, venue.opts)).data as { count: number; positions: unknown[]; positionsNotListed?: number };
    expect(d.positions).toHaveLength(d.count);
    expect(d.positionsNotListed).toBeUndefined();
  });
});
