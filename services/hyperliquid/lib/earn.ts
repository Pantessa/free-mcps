// Vaults, staking and borrow/lend: the parts of the venue that are not a trade.
//
// READ-ONLY: every request is a POST to the venue's public `/info` endpoint.
// Shapes measured 2026-12-14.

import { infoRequest, spotSnapshot, type HlOpts, type HlResult } from "./hyperliquid";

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
const pct = (x: number | null): number | null => (x === null ? null : round(x * 100, 4));
const softRead = (body: Record<string, unknown>, opts?: HlOpts): Promise<HlResult> =>
  infoRequest(body, opts).catch((): HlResult => ({ ok: false, status: 502, data: null }));

/** The protocol's own vault (Hyperliquidity Provider). Public; the smoke script reads it too. */
export const HLP_VAULT = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";

// ── Vaults ───────────────────────────────────────────────────────────────────

type Series = [number, string][];
interface RawVault {
  name?: string;
  vaultAddress?: string;
  leader?: string;
  description?: string;
  portfolio?: [string, { accountValueHistory?: Series; pnlHistory?: Series; vlm?: string }][];
  apr?: number;
  followerState?: RawFollower | null;
  leaderFraction?: number;
  leaderCommission?: number;
  followers?: unknown[];
  maxDistributable?: number;
  maxWithdrawable?: number;
  isClosed?: boolean;
  allowDeposits?: boolean;
  relationship?: { type?: string; data?: { childAddresses?: string[] } };
}
interface RawFollower {
  user?: string;
  vaultEquity?: string;
  pnl?: string;
  allTimePnl?: string;
  daysFollowing?: number;
  vaultEntryTime?: number;
  lockupUntil?: number;
}

export function shapeFollower(f: RawFollower | null | undefined) {
  if (!f) return null;
  return {
    equityUsd: r2(n(f.vaultEquity)),
    pnlUsd: r2(n(f.pnl)),
    allTimePnlUsd: r2(n(f.allTimePnl)),
    daysFollowing: f.daysFollowing ?? null,
    enteredAt: f.vaultEntryTime ?? null,
    lockedUntil: f.lockupUntil ?? null,
  };
}

export function shapeVault(v: RawVault) {
  const period = (name: string) => v.portfolio?.find(([p]) => p === name)?.[1];
  const pnl: Record<string, number | null> = {};
  for (const p of ["day", "week", "month", "allTime"]) pnl[p] = r2(n(period(p)?.pnlHistory?.at(-1)?.[1]));
  const followers = Array.isArray(v.followers) ? v.followers.length : null;
  return {
    name: v.name ?? null,
    vaultAddress: v.vaultAddress ?? null,
    leader: v.leader ?? null,
    description: v.description ? v.description.slice(0, 400) : null,
    // The venue's own annualized figure, from the vault's recent return. Not a promise of anything.
    aprPct: typeof v.apr === "number" ? round(v.apr * 100, 2) : null,
    tvlUsd: r2(n(period("day")?.accountValueHistory?.at(-1)?.[1])),
    pnlUsd: pnl,
    leaderCommissionPct: typeof v.leaderCommission === "number" ? round(v.leaderCommission * 100, 2) : null,
    leaderSharePct: typeof v.leaderFraction === "number" ? round(v.leaderFraction * 100, 2) : null,
    followersListed: followers,
    ...(followers === 100 ? { followersNote: "The venue lists at most 100 followers: there may be more." } : {}),
    allowDeposits: v.allowDeposits ?? null,
    isClosed: v.isClosed ?? null,
    kind: v.relationship?.type ?? null, // "normal", or "parent" with child strategy vaults
    childVaults: v.relationship?.data?.childAddresses?.length ?? 0,
    yourPosition: shapeFollower(v.followerState),
  };
}

// ── Staking ──────────────────────────────────────────────────────────────────

interface RawValidator {
  validator?: string;
  name?: string;
  description?: string;
  stake?: number;
  isJailed?: boolean;
  isActive?: boolean;
  commission?: string;
  stats?: [string, { uptimeFraction?: string; predictedApr?: string }][];
}

/** HYPE has 8 decimals on the staking ledger: `stake` 640259333809350 is 6,402,593 HYPE. */
const HYPE_WEI = 1e8;
const DUST_HYPE = 1e-6;

export function shapeValidator(v: RawValidator) {
  const stat = (p: string) => v.stats?.find(([k]) => k === p)?.[1];
  return {
    name: v.name ?? null,
    validator: v.validator ?? null,
    stakeHype: typeof v.stake === "number" ? round(v.stake / HYPE_WEI, 2) : null,
    commissionPct: pct(n(v.commission)),
    status: v.isJailed ? "jailed" : v.isActive ? "active" : "inactive",
    predictedAprPct: pct(n(stat("day")?.predictedApr)),
    uptimeMonthPct: pct(n(stat("month")?.uptimeFraction)),
  };
}

// ── The tools ────────────────────────────────────────────────────────────────

export const earnQueries = {
  /**
   * Vaults. With `vaultAddress`: that vault. With `user` alone: the vaults the
   * user has money in. With neither: HLP, the protocol's own vault.
   * Measured 2026-12-14: `vaultSummaries` answers an empty list, so there is no
   * way to browse every vault from this API; a vault is reached by its address.
   */
  vaults: async (args: { user?: string; vaultAddress?: string }, opts?: HlOpts): Promise<HlResult> => {
    const detail = async (vaultAddress: string) => {
      const r = await softRead({ type: "vaultDetails", vaultAddress, ...(args.user ? { user: args.user } : {}) }, opts);
      return r.ok && r.data && typeof r.data === "object" ? shapeVault(r.data as RawVault) : null;
    };
    if (args.vaultAddress) {
      const v = await detail(args.vaultAddress);
      if (!v) return { ok: false, status: 404, data: `No vault could be read at ${args.vaultAddress}.` };
      return { ok: true, status: 200, data: { vault: v } };
    }
    if (args.user) {
      const r = await infoRequest({ type: "userVaultEquities", user: args.user }, opts);
      if (!r.ok) return r;
      const rows = Array.isArray(r.data) ? (r.data as { vaultAddress?: string; equity?: string; lockedUntilTimestamp?: number }[]) : [];
      const top = [...rows].sort((a, b) => (n(b.equity) ?? 0) - (n(a.equity) ?? 0));
      const details = await Promise.all(top.slice(0, 5).map((row) => (row.vaultAddress ? detail(row.vaultAddress) : Promise.resolve(null))));
      const unread: string[] = [];
      const holdings = top.map((row, i) => {
        const d = i < 5 ? details[i] : null;
        if (i < 5 && !d) unread.push(`detail of ${row.vaultAddress}`);
        return {
          vaultAddress: row.vaultAddress ?? null,
          name: d?.name ?? null,
          equityUsd: r2(n(row.equity)),
          lockedUntil: row.lockedUntilTimestamp ?? null,
          pnlUsd: d?.yourPosition?.pnlUsd ?? null,
          allTimePnlUsd: d?.yourPosition?.allTimePnlUsd ?? null,
          daysFollowing: d?.yourPosition?.daysFollowing ?? null,
          vaultAprPct: d?.aprPct ?? null,
          vaultTvlUsd: d?.tvlUsd ?? null,
        };
      });
      return {
        ok: true,
        status: 200,
        data: {
          user: args.user,
          count: holdings.length,
          totalEquityUsd: r2(holdings.reduce((s, h) => s + (h.equityUsd ?? 0), 0)),
          holdings,
          ...(holdings.length === 0 ? { note: "This address has no money in a vault." } : {}),
          ...(holdings.length > 5 ? { detailNote: "Names, P&L and APR are read for the five largest holdings only." } : {}),
          ...(unread.length > 0 ? { unread } : {}),
        },
      };
    }
    const hlp = await detail(HLP_VAULT);
    if (!hlp) return { ok: false, status: 502, data: "The HLP vault could not be read." };
    return {
      ok: true,
      status: 200,
      data: {
        vault: hlp,
        note: "This is HLP, the protocol's own vault. Pass vaultAddress for another vault, or user for the vaults an address has money in. The venue's API offers no list of every vault.",
      },
    };
  },

  /** Validators, and with `user` that address's delegations and staking rewards. */
  staking: async (args: { user?: string; first?: number }, opts?: HlOpts): Promise<HlResult> => {
    const user = args.user;
    const [validators, summary, delegations, rewards] = await Promise.all([
      softRead({ type: "validatorSummaries" }, opts),
      user ? softRead({ type: "delegatorSummary", user }, opts) : Promise.resolve(null),
      user ? softRead({ type: "delegations", user }, opts) : Promise.resolve(null),
      user ? softRead({ type: "delegatorRewards", user }, opts) : Promise.resolve(null),
    ]);
    const unread: string[] = [];
    const list = validators.ok && Array.isArray(validators.data) ? (validators.data as RawValidator[]) : null;
    if (!list) unread.push("validators");
    if (!list && !user) return { ok: false, status: validators.status || 502, data: "The validator list could not be read." };
    const shaped = (list ?? []).map(shapeValidator).sort((a, b) => (b.stakeHype ?? 0) - (a.stakeHype ?? 0));
    const nameOf = new Map((list ?? []).map((v) => [String(v.validator).toLowerCase(), v.name ?? null]));
    const first = Math.min(Math.max(args.first ?? 10, 1), 50);

    let you: Record<string, unknown> | null = null;
    if (user) {
      const s = summary && summary.ok && summary.data ? (summary.data as { delegated?: string; undelegated?: string; totalPendingWithdrawal?: string; nPendingWithdrawals?: number }) : null;
      if (!s) unread.push("the address's staking summary");
      const d = delegations && delegations.ok && Array.isArray(delegations.data) ? (delegations.data as { validator?: string; amount?: string; lockedUntilTimestamp?: number }[]) : null;
      if (!d) unread.push("the address's delegations");
      const rw = rewards && rewards.ok && Array.isArray(rewards.data) ? (rewards.data as { time?: number; source?: string; totalAmount?: string }[]) : null;
      if (!rw) unread.push("the address's staking rewards");
      const monthAgo = Date.now() - 30 * 24 * 3_600_000;
      you = {
        user,
        delegatedHype: s ? n(s.delegated) : null,
        undelegatedHype: s ? n(s.undelegated) : null,
        pendingWithdrawalHype: s ? n(s.totalPendingWithdrawal) : null,
        pendingWithdrawals: s?.nPendingWithdrawals ?? null,
        // Amounts under a millionth of a HYPE are rounding dust left by old moves: counted, not listed.
        dustDelegations: d ? d.filter((x) => (n(x.amount) ?? 0) > 0 && (n(x.amount) ?? 0) < DUST_HYPE).length : null,
        delegations: d
          ? d
              .filter((x) => (n(x.amount) ?? 0) >= DUST_HYPE)
              .sort((a, b) => (n(b.amount) ?? 0) - (n(a.amount) ?? 0))
              .map((x) => ({
                validator: x.validator ?? null,
                name: nameOf.get(String(x.validator).toLowerCase()) ?? null,
                amountHype: n(x.amount),
                lockedUntil: x.lockedUntilTimestamp ?? null,
              }))
          : null,
        rewards: rw
          ? {
              paymentsRead: rw.length,
              last30dHype: round(rw.filter((x) => (x.time ?? 0) >= monthAgo).reduce((a, x) => a + (n(x.totalAmount) ?? 0), 0), 8),
              totalReadHype: round(rw.reduce((a, x) => a + (n(x.totalAmount) ?? 0), 0), 8),
              latest: rw[0] ? { time: rw[0].time ?? null, source: rw[0].source ?? null, amountHype: n(rw[0].totalAmount) } : null,
            }
          : null,
      };
    }
    return {
      ok: true,
      status: 200,
      data: {
        validatorCount: list ? shaped.length : null,
        activeValidators: list ? shaped.filter((v) => v.status === "active").length : null,
        totalStakeHype: list ? round(shaped.reduce((a, v) => a + (v.stakeHype ?? 0), 0), 2) : null,
        validators: shaped.slice(0, first),
        ...(you ? { you } : {}),
        note: "Stake and rewards are in HYPE. predictedAprPct is the venue's own estimate for that validator, not a promise.",
        ...(unread.length > 0 ? { unread } : {}),
      },
    };
  },

  /** Borrow/lend reserves, and with `user` that address's supplied and borrowed balances. */
  borrowLend: async (args: { user?: string }, opts?: HlOpts): Promise<HlResult> => {
    const user = args.user;
    const [reserves, spot, state, interest] = await Promise.all([
      infoRequest({ type: "allBorrowLendReserveStates" }, opts),
      spotSnapshot(opts).catch(() => null),
      user ? softRead({ type: "borrowLendUserState", user }, opts) : Promise.resolve(null),
      user ? softRead({ type: "userBorrowLendInterest", user }, opts) : Promise.resolve(null),
    ]);
    if (!reserves.ok) return reserves;
    if (!Array.isArray(reserves.data)) return { ok: false, status: 502, data: "unexpected allBorrowLendReserveStates shape" };
    const unread: string[] = [];
    if (!spot) unread.push("token names");
    const tokenName = (i: number): string => spot?.tokens.find((t) => t.index === i)?.name ?? `token ${i}`;
    type Reserve = { borrowYearlyRate?: string; supplyYearlyRate?: string; utilization?: string; oraclePx?: string; ltv?: string; totalSupplied?: string; totalBorrowed?: string };
    const rows = (reserves.data as [number, Reserve][]).map(([token, r]) => {
      const price = n(r.oraclePx);
      const supplied = n(r.totalSupplied);
      const borrowed = n(r.totalBorrowed);
      return {
        token: tokenName(token),
        tokenIndex: token,
        supplyAprPct: pct(n(r.supplyYearlyRate)),
        borrowAprPct: pct(n(r.borrowYearlyRate)),
        utilizationPct: pct(n(r.utilization)),
        totalSuppliedUsd: supplied !== null && price !== null ? r2(supplied * price) : null,
        totalBorrowedUsd: borrowed !== null && price !== null ? r2(borrowed * price) : null,
        oraclePx: r.oraclePx ?? null,
        // Loan-to-value: how much can be borrowed against $1 of this token. 0 = not collateral.
        ltv: n(r.ltv),
      };
    });
    let you: Record<string, unknown> | null = null;
    if (user) {
      const s = state && state.ok && state.data ? (state.data as { tokenToState?: [number, { borrow?: { value?: string }; supply?: { value?: string } }][]; health?: string; healthFactor?: string | null }) : null;
      if (!s) unread.push("the address's borrow/lend state");
      const hist = interest && interest.ok && Array.isArray(interest.data) ? (interest.data as { time?: number; token?: string; borrow?: string; supply?: string }[]) : null;
      if (!hist) unread.push("the address's interest history");
      you = {
        user,
        health: s?.health ?? null,
        healthFactor: s?.healthFactor ?? null,
        balances: s
          ? (s.tokenToState ?? [])
              .map(([token, v]) => ({ token: tokenName(token), supplied: n(v.supply?.value), borrowed: n(v.borrow?.value) }))
              .filter((b) => (b.supplied ?? 0) !== 0 || (b.borrowed ?? 0) !== 0)
          : null,
        interest: hist
          ? {
              rowsRead: hist.length,
              fromTime: hist.at(-1)?.time ?? null,
              toTime: hist[0]?.time ?? null,
              earnedByToken: sumBy(hist, "supply"),
              paidByToken: sumBy(hist, "borrow"),
            }
          : null,
      };
    }
    return {
      ok: true,
      status: 200,
      data: {
        reserves: rows,
        ...(you ? { you } : {}),
        note: "Rates are yearly. Interest amounts are in the token itself, over the rows the venue returned.",
        ...(unread.length > 0 ? { unread } : {}),
      },
    };
  },
};

function sumBy(rows: { token?: string; borrow?: string; supply?: string }[], key: "borrow" | "supply"): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const v = n(r[key]);
    if (!v) continue;
    const t = r.token ?? "?";
    out[t] = round((out[t] ?? 0) + v, 8);
  }
  return out;
}
