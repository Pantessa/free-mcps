// Live smoke against the real Hyperliquid API (read-only, zero spend).
// Usage: pnpm smoke [address]
// Verifies: markets, spot resolution, prices, orderbook, candles, funding,
// portfolio/open_orders/fills for an address, and a short await_settlement
// (times out unless the address trades within the window — that's expected).
// Since 0.2.0 also: the builder dexes through every market tool, and one call
// to each new tool. The account tools are run against HLP and against a trader
// picked from the public xyz:TSLA tape at run time (so a builder-dex account
// is exercised without a wallet being written into this file).
import { queries, resolveCoin, infoRequest } from "../lib/hyperliquid";
import { awaitSettlement } from "../lib/watch";
import { accountQueries } from "../lib/account";
import { marketQueries } from "../lib/market";
import { earnQueries } from "../lib/earn";

// Default probe address: the HLP vault (public, always exists).
const USER = process.argv[2] ?? "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
// A wallet running in unified-account mode (perp collateral held in spot USDC)
// — the shape `withdrawableUsd` alone gets wrong. Override with argv[3].
const UNIFIED_USER = process.argv[3] ?? "0x66268791b55e1f5fa585d990326519f101407257";

let failures = 0;

// Count the venue's rate-limit answers, so a check that failed only because of
// one is told apart from a check that found something wrong.
let rateLimited = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
  const res = await realFetch(...args);
  if (res.status === 429) rateLimited++;
  return res;
}) as typeof fetch;

async function attempt(fn: () => Promise<{ pass: boolean; detail: string }>): Promise<{ pass: boolean; detail: string }> {
  try {
    return await fn();
  } catch (e) {
    return { pass: false, detail: `threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function check(name: string, fn: () => Promise<{ pass: boolean; detail: string }>) {
  let seen = rateLimited;
  let r = await attempt(fn);
  // One retry, and only when the venue answered 429 during the check.
  if (!r.pass && rateLimited > seen && process.env.SMOKE_NO_PAUSE !== "1") {
    await cooldown(`"${name}" was rate-limited; one retry`);
    seen = rateLimited;
    r = await attempt(fn);
    if (!r.pass && rateLimited > seen) r = { pass: false, detail: `rate-limited twice (HTTP 429): ${r.detail}` };
  }
  console.log(`${r.pass ? "✅" : "❌"} ${name} — ${r.detail}`);
  if (!r.pass) failures++;
}

const dig = <T,>(r: { ok: boolean; data: unknown }): T => r.data as T;

// The venue allows 1,200 weight a minute per IP and answers 429 past it
// (measured 2026-12-14: this script, run without pauses, tripped it two thirds
// of the way through; and a very busy account picked from the tape tripped it
// inside one group). The checks run in three groups with a pause between, and
// a check that was rate-limited is retried once after another pause.
// SMOKE_NO_PAUSE=1 skips the pauses and the retry.
async function cooldown(why: string) {
  if (process.env.SMOKE_NO_PAUSE === "1") return;
  console.log(`⏳ waiting 62s for the venue's rate-limit window (${why})`);
  await new Promise((r) => setTimeout(r, 62_000));
}

async function main() {
  await check("markets (top by volume)", async () => {
    const r = await queries.perpMarkets({ first: 5 });
    const m = dig<{ markets: { coin: string; markPx: string }[] }>(r).markets;
    return { pass: r.ok && m.length === 5 && !!m[0]!.markPx, detail: m.map((x) => `${x.coin}@${x.markPx}`).join(" ") };
  });

  await check("coin resolution (HYPE)", async () => {
    const resolved = await resolveCoin("HYPE");
    return { pass: resolved !== null, detail: JSON.stringify(resolved) };
  });

  await check("prices (BTC,ETH,PURR)", async () => {
    const r = await queries.prices({ coins: ["BTC", "ETH", "PURR"] });
    const mids = dig<{ mids: Record<string, string | null> }>(r).mids;
    return { pass: r.ok && Object.values(mids).filter(Boolean).length >= 2, detail: JSON.stringify(mids) };
  });

  await check("orderbook (ETH)", async () => {
    const r = await queries.orderbook({ coin: "ETH", depth: 3 });
    const b = dig<{ bestBid: string; bestAsk: string; spreadPct: number }>(r);
    return { pass: r.ok && Number(b.bestAsk) > Number(b.bestBid), detail: `bid ${b.bestBid} / ask ${b.bestAsk} (spread ${b.spreadPct}%)` };
  });

  await check("candles (BTC 1h × 6h)", async () => {
    const r = await queries.candles({ coin: "BTC", interval: "1h", hoursBack: 6 });
    const c = dig<{ candles: unknown[] }>(r).candles;
    return { pass: r.ok && c.length >= 5, detail: `${c.length} candles` };
  });

  await check("funding (ETH + predicted venues)", async () => {
    const r = await queries.funding({ coin: "ETH", hoursBack: 12 });
    const d = dig<{ history: unknown[]; predictedByVenue: unknown[] | null }>(r);
    return { pass: r.ok && d.history.length > 0, detail: `${d.history.length} hourly points, predicted: ${d.predictedByVenue ? "yes" : "no"}` };
  });

  await check(`portfolio (${USER.slice(0, 10)}…)`, async () => {
    const r = await queries.portfolio({ user: USER });
    const d = dig<{
      accountMode: string | null;
      perp: { accountValueUsd: string | null; withdrawableUsd: string | null; availableToTradeUsd: string; positions: unknown[] };
    }>(r);
    // availableToTradeUsd is the honest collateral figure — on a unified
    // account withdrawableUsd reads ~0 while the account is fully funded.
    const available = Number(d.perp.availableToTradeUsd);
    return {
      pass: r.ok && d.perp.accountValueUsd !== null && Number.isFinite(available) && available >= Number(d.perp.withdrawableUsd ?? 0),
      detail: `accountValue $${d.perp.accountValueUsd}, ${d.perp.positions.length} positions, mode=${d.accountMode}, withdrawable $${d.perp.withdrawableUsd} → available $${d.perp.availableToTradeUsd}`,
    };
  });

  await check(`unified-account collateral (${UNIFIED_USER.slice(0, 10)}…)`, async () => {
    // A wallet observed in unified mode on 2026-09-21. If it ever leaves that
    // mode the check still passes (the invariant holds in every mode) — the
    // printed detail is what tells you which path was exercised.
    const r = await queries.portfolio({ user: UNIFIED_USER });
    const d = dig<{ accountMode: string | null; perp: { withdrawableUsd: string | null; availableToTradeUsd: string; collateralNote?: string } }>(r);
    const available = Number(d.perp.availableToTradeUsd);
    const withdrawable = Number(d.perp.withdrawableUsd ?? 0);
    // Invariant in every mode: available ≥ withdrawable, and whenever spot is
    // doing the backing the payload must say so.
    const noteWhenNeeded = available <= withdrawable || !!d.perp.collateralNote;
    return {
      pass: r.ok && Number.isFinite(available) && available >= withdrawable && noteWhenNeeded,
      detail: `mode=${d.accountMode}, withdrawable $${d.perp.withdrawableUsd} → available $${d.perp.availableToTradeUsd}${d.perp.collateralNote ? " (+note)" : ""}`,
    };
  });

  await check("open_orders + fills", async () => {
    const [o, f] = await Promise.all([queries.openOrders({ user: USER }), queries.fills({ user: USER, first: 3 })]);
    const oc = dig<{ count: number }>(o).count;
    const fc = dig<{ totalReturned: number }>(f).totalReturned;
    return { pass: o.ok && f.ok, detail: `${oc} open orders, ${fc} recent fills` };
  });

  // ── 0.2.0: builder dexes ───────────────────────────────────────────────────
  await check("resolve xyz:TSLA / XYZ:tsla / bare TSLA", async () => {
    const [a, b, c] = await Promise.all([resolveCoin("xyz:TSLA"), resolveCoin("XYZ:tsla"), resolveCoin("TSLA")]);
    return {
      pass: a?.coin === "xyz:TSLA" && b?.coin === "xyz:TSLA" && c?.kind === "perp" && !!c?.dex && c.dex !== "main" && !!c.note,
      detail: `${a?.coin} | ${b?.coin} | bare -> ${c?.coin} (${c?.note?.slice(0, 70)}…)`,
    };
  });

  await check("markets dex=xyz, and dex=all sorted by gainers", async () => {
    const [x, all] = await Promise.all([
      queries.perpMarkets({ dex: "xyz", first: 3 }),
      queries.perpMarkets({ dex: "all", sort: "gainers", first: 3, minVolumeUsd: 1_000_000 }),
    ]);
    const xm = dig<{ markets: { coin: string; dex: string }[] }>(x).markets;
    const am = dig<{ markets: { coin: string; change24hPct: number }[]; dexes: string[] }>(all);
    return {
      pass: x.ok && all.ok && xm.length === 3 && xm.every((m) => m.dex === "xyz" && m.coin.startsWith("xyz:")) && am.dexes.length > 1 && am.markets[0]!.change24hPct >= am.markets[1]!.change24hPct,
      detail: `xyz: ${xm.map((m) => m.coin).join(" ")} | gainers: ${am.markets.map((m) => `${m.coin} ${m.change24hPct}%`).join(" ")} | ${am.dexes.length} dexes`,
    };
  });

  await check("price: builder mids named and countable", async () => {
    const [plain, all, named] = await Promise.all([queries.prices({}), queries.prices({ dex: "all" }), queries.prices({ coins: ["xyz:TSLA", "kpepe"] })]);
    const pm = dig<{ mids: Record<string, string>; note: string }>(plain);
    const allCount = Object.keys(dig<{ mids: Record<string, string> }>(all).mids).length;
    const nm = dig<{ mids: Record<string, string | null> }>(named).mids;
    return {
      pass: plain.ok && all.ok && /builder-dex mids/.test(pm.note) && allCount > Object.keys(pm.mids).length && !!nm["xyz:TSLA"] && !!nm.kPEPE,
      detail: `main ${Object.keys(pm.mids).length} mids, all ${allCount}; xyz:TSLA ${nm["xyz:TSLA"]}, kPEPE ${nm.kPEPE}`,
    };
  });

  await check("orderbook + candles + funding on xyz:TSLA; funding on kPEPE", async () => {
    const [book, candles, f1, f2] = await Promise.all([
      queries.orderbook({ coin: "xyz:TSLA", depth: 2 }),
      queries.candles({ coin: "xyz:TSLA", interval: "1h", hoursBack: 6 }),
      queries.funding({ coin: "xyz:TSLA", hoursBack: 6 }),
      queries.funding({ coin: "kpepe", hoursBack: 6 }),
    ]);
    const b = dig<{ bestBid: string; bestAsk: string; dex: string }>(book);
    return {
      pass: book.ok && candles.ok && f1.ok && f2.ok && b.dex === "xyz" && Number(b.bestAsk) >= Number(b.bestBid) && dig<{ history: unknown[] }>(f1).history.length > 0 && dig<{ coin: string }>(f2).coin === "kPEPE",
      detail: `book ${b.bestBid}/${b.bestAsk}, ${dig<{ candles: unknown[] }>(candles).candles.length} candles, ${dig<{ history: unknown[] }>(f1).history.length} funding points, kPEPE ok`,
    };
  });

  await check("dexes", async () => {
    const r = await marketQueries.dexes({ top: 2 });
    const d = dig<{ count: number; dexes: { dex: string; markets: number; volume24hUsd: number }[] }>(r);
    return { pass: r.ok && d.count >= 1 && d.dexes[0]!.markets > 0, detail: d.dexes.slice(0, 3).map((x) => `${x.dex}:${x.markets} markets $${Math.round((x.volume24hUsd ?? 0) / 1e6)}M`).join(" ") };
  });

  await cooldown("before the account tools");

  // A trader seen on the public xyz:TSLA tape just now: likely to hold builder-dex positions.
  const tape = await infoRequest({ type: "recentTrades", coin: "xyz:TSLA" });
  const TRADER = (tape.ok && Array.isArray(tape.data) ? (tape.data as { users?: string[] }[])[0]?.users?.[0] : undefined) ?? USER;

  for (const [label, who] of [["HLP", USER], ["tape trader", TRADER]] as const) {
    await check(`account (${label})`, async () => {
      const r = await accountQueries.account({ user: who });
      const d = dig<{ value: { totalUsd: number | null; perpUsd: number | null }; positionCount: number; dexes: { dex: string }[]; unread: string[]; funding: { payments: number; complete: boolean } | null; fees: unknown }>(r);
      return {
        pass: r.ok && d.unread.length === 0 && d.value.perpUsd !== null && d.fees !== null,
        detail: `total $${d.value.totalUsd}, perps $${d.value.perpUsd}, ${d.positionCount} positions on [${d.dexes.map((x) => x.dex).join(",")}], funding rows ${d.funding?.payments} (complete=${d.funding?.complete}), unread=[${d.unread.join("; ")}]`,
      };
    });
  }

  await check("positions + pnl (tape trader)", async () => {
    const [pos, pnl] = await Promise.all([accountQueries.positions({ user: TRADER }), accountQueries.pnl({ user: TRADER, period: "week" })]);
    const p = dig<{ count: number; positions: { coin: string; markPx: number | null }[] }>(pos);
    const s = dig<{ points: unknown[]; end: { pnlUsd: number | null } | null; maxDrawdown: { usd: number } | null }>(pnl);
    return {
      pass: pos.ok && pnl.ok && s.points.length <= 60 && p.positions.every((x) => x.markPx !== null),
      detail: `${p.count} positions (${p.positions.slice(0, 3).map((x) => x.coin).join(", ")}); week: ${s.points.length} points, pnl $${s.end?.pnlUsd}, drawdown $${s.maxDrawdown?.usd ?? 0}`,
    };
  });

  await check("portfolio keeps the main book and adds builder dexes; open_orders reads every dex", async () => {
    const [pf, oo] = await Promise.all([queries.portfolio({ user: TRADER }), queries.openOrders({ user: TRADER })]);
    const d = dig<{ perp: { positions: { coin: string }[]; dexes: { dex: string; positionCount: number; positions: unknown[] }[]; dexesUnread?: string[] } }>(pf);
    const o = dig<{ count: number; orders: unknown[]; notListed?: number; note?: string }>(oo);
    // A note is expected only when a very large account had rows left out to fit the answer.
    const ordersWhole = o.orders.length + (o.notListed ?? 0) === o.count && (!o.note || (o.notListed ?? 0) > 0);
    return {
      pass: pf.ok && oo.ok && Array.isArray(d.perp.dexes) && !d.perp.dexesUnread && d.perp.positions.every((p) => !p.coin.includes(":")) && ordersWhole,
      detail: `main ${d.perp.positions.length} positions, builder: ${d.perp.dexes.filter((x) => x.positionCount > 0).map((x) => `${x.dex}:${x.positions.length}/${x.positionCount}`).join(" ") || "none"}; ${o.count} open orders (${o.orders.length} listed)`,
    };
  });

  await cooldown("before the remaining tools");

  await check("order_preview (ETH long $1,000 at 5x; places nothing)", async () => {
    const r = await marketQueries.orderPreview({ coin: "ETH", side: "long", usd: 1000, leverage: 5 });
    const d = dig<{ estimatedFillPx: number; slippagePct: number; marginNeededUsd: number; estimatedLiquidationPx: number; estimatedFeeUsd: number; flags: unknown[] }>(r);
    return {
      pass: r.ok && d.estimatedFillPx > 0 && d.estimatedLiquidationPx < d.estimatedFillPx && Math.abs(d.marginNeededUsd - 200) < 2,
      detail: `fill ${d.estimatedFillPx}, slippage ${d.slippagePct}%, margin $${d.marginNeededUsd}, liq ${d.estimatedLiquidationPx}, fee $${d.estimatedFeeUsd}, ${d.flags.length} flags`,
    };
  });

  await check("funding_scan + trades", async () => {
    const [scan, tr] = await Promise.all([marketQueries.fundingScan({ first: 2 }), marketQueries.trades({ coin: "BTC", first: 3 })]);
    const s = dig<{ highest: { coin: string; annualizedPct: number }[]; lowest: { coin: string; annualizedPct: number }[] }>(scan);
    const t = dig<{ tradesRead: number; vwap: number }>(tr);
    return {
      pass: scan.ok && tr.ok && s.highest.length === 2 && s.highest[0]!.annualizedPct >= s.lowest[0]!.annualizedPct && t.tradesRead > 0,
      detail: `highest ${s.highest[0]!.coin} ${s.highest[0]!.annualizedPct}%/yr, lowest ${s.lowest[0]!.coin} ${s.lowest[0]!.annualizedPct}%/yr; ${t.tradesRead} BTC trades, vwap ${t.vwap}`,
    };
  });

  await check("outcomes (every side priced)", async () => {
    const r = await marketQueries.outcomes({ first: 100 });
    const d = dig<{ totalOutcomes: number; matchedMarkets: number; markets: ({ kind: "outcome"; sides: { price: string | null }[] } | { kind: "question"; outcomes: { sides: { price: string | null }[] }[] })[]; unread?: string[] }>(r);
    const sides = d.markets.flatMap((m) => (m.kind === "outcome" ? m.sides : m.outcomes.flatMap((o) => o.sides)));
    const priced = sides.filter((x) => x.price !== null).length;
    return { pass: r.ok && d.totalOutcomes > 0 && !d.unread && priced === sides.length, detail: `${d.totalOutcomes} outcomes in ${d.matchedMarkets} markets; ${priced}/${sides.length} sides priced in the first 100` };
  });

  await check("fees + order_history + twap", async () => {
    // twap reads HLP (no TWAPs, so a cheap read): a busy trader's TWAP history alone can weigh 240.
    const [fees, oh, tw] = await Promise.all([accountQueries.fees({ user: TRADER }), accountQueries.orderHistory({ user: TRADER, first: 3 }), accountQueries.twap({ user: USER, first: 2 })]);
    const f = dig<{ rates: { perpTakerRate: string | null }; volume14dUsd: number }>(fees);
    const h = dig<{ ordersRead: number; byOutcome: Record<string, number> }>(oh);
    const t = dig<{ count: number; running: number }>(tw);
    return {
      pass: fees.ok && oh.ok && tw.ok && f.rates.perpTakerRate !== null,
      detail: `taker ${f.rates.perpTakerRate}, 14d volume $${f.volume14dUsd}; ${h.ordersRead} orders ${JSON.stringify(h.byOutcome)}; ${t.count} TWAPs (${t.running} running)`,
    };
  });

  await check("vaults (HLP) + staking + borrow_lend", async () => {
    const [v, st, bl] = await Promise.all([earnQueries.vaults({}), earnQueries.staking({ first: 3 }), earnQueries.borrowLend({})]);
    const vault = dig<{ vault: { name: string; tvlUsd: number; aprPct: number } }>(v).vault;
    const s = dig<{ validatorCount: number; validators: { name: string }[] }>(st);
    const b = dig<{ reserves: { token: string; supplyAprPct: number }[] }>(bl);
    return {
      pass: v.ok && st.ok && bl.ok && vault.tvlUsd > 0 && s.validatorCount > 0 && b.reserves.length > 0,
      detail: `${vault.name}: $${Math.round(vault.tvlUsd / 1e6)}M, APR ${vault.aprPct}%; ${s.validatorCount} validators (top ${s.validators[0]!.name}); ${b.reserves.map((r) => `${r.token} ${r.supplyAprPct}%`).join(", ")}`,
    };
  });

  await check("odd inputs are refused by name, not relayed", async () => {
    const [a, b, c, d] = await Promise.all([
      queries.orderbook({ coin: "NOPE" }),
      queries.funding({ coin: "HYPE/USDC" }),
      queries.perpMarkets({ dex: "nope" }),
      marketQueries.orderPreview({ coin: "HYPE/USDC", side: "long", usd: 100 }),
    ]);
    return { pass: !a.ok && !b.ok && !c.ok && !d.ok && [a, b, c, d].every((r) => typeof r.data === "string"), detail: [a, b, c, d].map((r) => r.status).join(" ") };
  });

  await check("an address with no account reads as empty, with every part read", async () => {
    const r = await accountQueries.account({ user: "0x00000000000000000000000000000000000000aa" });
    const d = dig<{ noAccount?: boolean; unread: string[]; positionCount: number }>(r);
    return { pass: r.ok && d.noAccount === true && d.unread.length === 0 && d.positionCount === 0, detail: `noAccount=${d.noAccount}, unread=${d.unread.length}` };
  });

  await check("await_settlement (5s watch — timeout is the expected pass)", async () => {
    const r = await awaitSettlement({ user: USER, timeoutSeconds: 5 });
    return {
      pass: r.outcome === "timeout" || r.outcome === "fill",
      detail: `outcome=${r.outcome} after ${r.elapsedMs}ms (WS subscribe + wait worked)`,
    };
  });

  console.log(failures === 0 ? "\nAll smoke checks passed." : `\n${failures} smoke check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
