import { describe, it, expect, beforeEach } from "vitest";
import { clearMetaCaches } from "@/lib/hyperliquid";
import { earnQueries, shapeVault, shapeValidator, HLP_VAULT } from "@/lib/earn";
import { guardInfoRequest, ALLOWED_INFO_TYPES } from "@/lib/info-guard";
import { baseFixtures, mockVenue, USER, type Fixtures, type Body } from "./fixtures";

let fx: Fixtures;
let venue: ReturnType<typeof mockVenue>;

const VAULT_ADDR = "0x" + "cd".repeat(20);
const VAULT = {
  name: "Test Vault",
  vaultAddress: VAULT_ADDR,
  leader: "0x" + "ee".repeat(20),
  description: "A vault used in tests.",
  portfolio: [
    ["day", { accountValueHistory: [[1, "900000"], [2, "1000000"]], pnlHistory: [[1, "0"], [2, "1500"]], vlm: "0" }],
    ["allTime", { accountValueHistory: [[2, "1000000"]], pnlHistory: [[2, "250000"]], vlm: "0" }],
  ],
  apr: 0.0379,
  followerState: null,
  leaderFraction: 0.1,
  leaderCommission: 0.05,
  followers: Array.from({ length: 100 }, (_, i) => ({ user: "0x" + String(i).padStart(40, "0") })),
  isClosed: false,
  allowDeposits: true,
  relationship: { type: "normal" },
};
const FOLLOWER = { user: USER, vaultEquity: "5000.5", pnl: "500.5", allTimePnl: "700", daysFollowing: 30, vaultEntryTime: 1, lockupUntil: 2 };

const VALIDATORS = [
  { validator: "0x" + "a1".repeat(20), name: "Small", stake: 100_000_000_000, isJailed: false, isActive: true, commission: "0.05", stats: [["day", { uptimeFraction: "1.0", predictedApr: "0.021" }], ["month", { uptimeFraction: "0.999", predictedApr: "0.021" }]] },
  { validator: "0x" + "a2".repeat(20), name: "Big", stake: 640_259_333_809_350, isJailed: false, isActive: true, commission: "0.04", stats: [["day", { uptimeFraction: "1.0", predictedApr: "0.0216" }]] },
  { validator: "0x" + "a3".repeat(20), name: "Jailed", stake: 5_000_000_000, isJailed: true, isActive: false, commission: "0.1", stats: [] },
];

beforeEach(() => {
  clearMetaCaches();
  fx = baseFixtures();
  venue = mockVenue(fx);
});

describe("vaults", () => {
  it("shapes a vault: APR and commission as percents, value locked from the day series", () => {
    const v = shapeVault(VAULT as never);
    expect(v).toMatchObject({ name: "Test Vault", aprPct: 3.79, tvlUsd: 1000000, leaderCommissionPct: 5, leaderSharePct: 10, followersListed: 100, kind: "normal", yourPosition: null });
    expect(v.pnlUsd).toEqual({ day: 1500, week: null, month: null, allTime: 250000 });
    expect(v.followersNote).toContain("at most 100");
  });

  it("with no arguments reads HLP", async () => {
    fx.vaultDetails = (b: Body) => ({ ...VAULT, vaultAddress: b.vaultAddress });
    const d = (await earnQueries.vaults({}, venue.opts)).data as { vault: { vaultAddress: string }; note: string };
    expect(venue.requests.at(-1)).toMatchObject({ type: "vaultDetails", vaultAddress: HLP_VAULT });
    expect(d.vault.vaultAddress).toBe(HLP_VAULT);
    expect(d.note).toContain("HLP");
  });

  it("with a vault address and a user returns that user's position in it", async () => {
    fx.vaultDetails = (b: Body) => ({ ...VAULT, followerState: b.user ? FOLLOWER : null });
    const d = (await earnQueries.vaults({ vaultAddress: VAULT_ADDR, user: USER }, venue.opts)).data as { vault: { yourPosition: Record<string, number> } };
    expect(d.vault.yourPosition).toMatchObject({ equityUsd: 5000.5, pnlUsd: 500.5, allTimePnlUsd: 700, daysFollowing: 30 });
  });

  it("with a user lists the vaults it has money in, largest first", async () => {
    fx.userVaultEquities = [
      { vaultAddress: "0x" + "c1".repeat(20), equity: "100", lockedUntilTimestamp: 5 },
      { vaultAddress: VAULT_ADDR, equity: "5000.5", lockedUntilTimestamp: 9 },
    ];
    fx.vaultDetails = (b: Body) => (b.vaultAddress === VAULT_ADDR ? { ...VAULT, followerState: FOLLOWER } : undefined);
    const d = (await earnQueries.vaults({ user: USER }, venue.opts)).data as { count: number; totalEquityUsd: number; holdings: { name: string | null; equityUsd: number; pnlUsd: number | null }[]; unread: string[] };
    expect(d.count).toBe(2);
    expect(d.totalEquityUsd).toBe(5100.5);
    expect(d.holdings[0]).toMatchObject({ name: "Test Vault", equityUsd: 5000.5, pnlUsd: 500.5 });
    expect(d.holdings[1]).toMatchObject({ name: null, equityUsd: 100 }); // its detail went unread
    expect(d.unread).toHaveLength(1);
  });

  it("says an address has nothing in a vault, and 404s a vault it cannot read", async () => {
    fx.userVaultEquities = [];
    expect(((await earnQueries.vaults({ user: USER }, venue.opts)).data as { note: string }).note).toContain("no money in a vault");
    expect((await earnQueries.vaults({ vaultAddress: VAULT_ADDR }, venue.opts)).status).toBe(404);
  });
});

describe("staking", () => {
  it("converts stake to HYPE and reads status", () => {
    expect(shapeValidator(VALIDATORS[1] as never)).toMatchObject({ name: "Big", stakeHype: 6402593.34, commissionPct: 4, status: "active", predictedAprPct: 2.16 });
    expect(shapeValidator(VALIDATORS[2] as never)).toMatchObject({ status: "jailed", predictedAprPct: null });
  });

  it("lists validators by stake", async () => {
    fx.validatorSummaries = VALIDATORS;
    const d = (await earnQueries.staking({ first: 2 }, venue.opts)).data as { validatorCount: number; activeValidators: number; validators: { name: string }[]; you?: unknown };
    expect(d).toMatchObject({ validatorCount: 3, activeValidators: 2 });
    expect(d.validators.map((v) => v.name)).toEqual(["Big", "Small"]);
    expect(d.you).toBeUndefined();
  });

  it("adds a user's delegations with validator names, and counts dust instead of listing it", async () => {
    fx.validatorSummaries = VALIDATORS;
    fx.delegatorSummary = { delegated: "103.125", undelegated: "0.0", totalPendingWithdrawal: "0.0", nPendingWithdrawals: 0 };
    fx.delegations = [
      { validator: "0x" + "A2".repeat(20), amount: "103.125", lockedUntilTimestamp: 7 },
      { validator: "0x" + "a1".repeat(20), amount: "0.00000006", lockedUntilTimestamp: 7 },
    ];
    const now = Date.now();
    fx.delegatorRewards = [
      { time: now - 1000, source: "delegation", totalAmount: "0.006" },
      { time: now - 40 * 24 * 3_600_000, source: "delegation", totalAmount: "1" },
    ];
    const d = (await earnQueries.staking({ user: USER }, venue.opts)).data as {
      you: { delegatedHype: number; dustDelegations: number; delegations: { name: string; amountHype: number }[]; rewards: { last30dHype: number; totalReadHype: number; paymentsRead: number } };
      unread?: string[];
    };
    expect(d.you.delegatedHype).toBe(103.125);
    expect(d.you.delegations).toEqual([expect.objectContaining({ name: "Big", amountHype: 103.125 })]);
    expect(d.you.dustDelegations).toBe(1);
    expect(d.you.rewards).toMatchObject({ last30dHype: 0.006, totalReadHype: 1.006, paymentsRead: 2 });
    expect(d.unread).toBeUndefined();
  });

  it("names what it could not read", async () => {
    fx.validatorSummaries = VALIDATORS;
    const d = (await earnQueries.staking({ user: USER }, venue.opts)).data as { you: { delegations: unknown; rewards: unknown; delegatedHype: unknown }; unread: string[] };
    expect(d.you).toMatchObject({ delegations: null, rewards: null, delegatedHype: null });
    expect(d.unread).toHaveLength(3);
    delete fx.validatorSummaries;
    expect((await earnQueries.staking({}, venue.opts)).ok).toBe(false);
  });
});

describe("borrow_lend", () => {
  const RESERVES = [
    [0, { borrowYearlyRate: "0.05", supplyYearlyRate: "0.0255", utilization: "0.567", oraclePx: "1.0", ltv: "0.0", totalSupplied: "1000", totalBorrowed: "567" }],
    [1, { borrowYearlyRate: "0.05", supplyYearlyRate: "0.0", utilization: "0.0", oraclePx: "60", ltv: "0.65", totalSupplied: "10", totalBorrowed: "0.0" }],
  ];

  it("lists reserves with token names, yearly rates as percents and USD totals", async () => {
    fx.allBorrowLendReserveStates = RESERVES;
    const d = (await earnQueries.borrowLend({}, venue.opts)).data as { reserves: Record<string, unknown>[]; you?: unknown };
    expect(d.reserves[0]).toMatchObject({ token: "USDC", supplyAprPct: 2.55, borrowAprPct: 5, utilizationPct: 56.7, totalSuppliedUsd: 1000, totalBorrowedUsd: 567, ltv: 0 });
    expect(d.reserves[1]).toMatchObject({ token: "HYPE", totalSuppliedUsd: 600, ltv: 0.65 });
    expect(d.you).toBeUndefined();
  });

  it("adds a user's balances and interest, dropping empty tokens", async () => {
    fx.allBorrowLendReserveStates = RESERVES;
    fx.borrowLendUserState = {
      tokenToState: [
        [0, { borrow: { basis: "0.0", value: "0.0" }, supply: { basis: "178", value: "178.4" } }],
        [1, { borrow: { basis: "0.0", value: "0.0" }, supply: { basis: "0.0", value: "0.0" } }],
      ],
      health: "healthy",
      healthFactor: null,
    };
    fx.userBorrowLendInterest = [
      { time: 20, token: "USDC", borrow: "0.0", supply: "0.5" },
      { time: 10, token: "USDC", borrow: "0.1", supply: "0.25" },
    ];
    const d = (await earnQueries.borrowLend({ user: USER }, venue.opts)).data as { you: { health: string; balances: unknown[]; interest: Record<string, unknown> } };
    expect(d.you.health).toBe("healthy");
    expect(d.you.balances).toEqual([{ token: "USDC", supplied: 178.4, borrowed: 0 }]);
    expect(d.you.interest).toMatchObject({ rowsRead: 2, fromTime: 10, toTime: 20, earnedByToken: { USDC: 0.75 }, paidByToken: { USDC: 0.1 } });
  });

  it("fails when the reserves cannot be read, and names an unread user state", async () => {
    expect((await earnQueries.borrowLend({}, venue.opts)).ok).toBe(false);
    fx.allBorrowLendReserveStates = RESERVES;
    const d = (await earnQueries.borrowLend({ user: USER }, venue.opts)).data as { unread: string[]; you: { balances: unknown } };
    expect(d.you.balances).toBeNull();
    expect(d.unread).toHaveLength(2);
  });
});

describe("info_query allowlist", () => {
  it("lets the newly measured read types through", () => {
    for (const type of ["allPerpMetas", "outcomeMeta", "userAbstraction", "userRole", "extraAgents", "webData2", "maxMarketOrderNtls", "allBorrowLendReserveStates", "userBorrowLendInterest", "borrowLendUserState", "validatorSummaries", "perpDeployAuctionStatus", "twapHistory", "vaultSummaries", "leadingVaults"]) {
      expect(guardInfoRequest({ type, user: USER })).toEqual({ ok: true });
    }
  });

  it("holds nothing that writes: no exchange action name is on the list", () => {
    for (const action of ["order", "cancel", "cancelByCloid", "modify", "batchModify", "updateLeverage", "updateIsolatedMargin", "usdSend", "spotSend", "withdraw3", "approveAgent", "approveBuilderFee", "vaultTransfer", "twapOrder", "twapCancel", "usdClassTransfer", "tokenDelegate", "scheduleCancel"]) {
      expect(ALLOWED_INFO_TYPES.has(action)).toBe(false);
      expect(guardInfoRequest({ type: action }).ok).toBe(false);
    }
  });
});
