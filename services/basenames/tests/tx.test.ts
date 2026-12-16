import { describe, it, expect, afterEach } from "vitest";
import { setRpcForTests } from "@/lib/chain";
import { reads } from "@/lib/reads";
import { builds, GAS_RESERVE_WEI } from "@/lib/tx";
import { fakeClient, type FakeChainState } from "./fake-rpc";

const USER = "0x1111111111111111111111111111111111111111" as const;
const PRICE = 99908791632000n;
const state = (over: Partial<FakeChainState> = {}, reads: FakeChainState["reads"] = {}): FakeChainState => ({
  balances: { [USER]: 10n ** 18n },
  reads: { available: true, registerPrice: PRICE, ...reads },
  ...over,
});
const text = (r: { data: unknown }) => String(r.data);

afterEach(() => setRpcForTests(null));

describe("build_register", () => {
  it("builds one step to the controller carrying exactly the price, after a dry run from the user", async () => {
    const fake = fakeClient(state());
    setRpcForTests(fake);
    const r = await builds.register({ user: USER, name: "Pantessa-Test.base.eth" });
    expect(r.ok).toBe(true);
    const d = r.data as { name: string; primary: boolean; steps: { tx: { to: string; value: string; chainId: number; data: string } }[] };
    expect(d.name).toBe("pantessa-test.base.eth");
    expect(d.primary).toBe(true);
    expect(d.steps).toHaveLength(1);
    expect(d.steps[0].tx.to).toBe("0xa7d2607c6bd39ae9521e514026cbb078405ab322");
    expect(d.steps[0].tx.value).toBe(PRICE.toString());
    expect(d.steps[0].tx.chainId).toBe(8453);
    expect(fake.dryRuns).toHaveLength(1);
    expect(fake.dryRuns[0]).toMatchObject({ account: USER, value: PRICE, data: d.steps[0].tx.data });
  });

  it.each([
    ["a bad name", {}, { name: "na_te" }, 400, /Nothing was built/],
    ["a taken name", { reads: { available: false, registerPrice: PRICE } }, {}, 409, /taken/],
    ["a zero price", { reads: { available: true, registerPrice: 0n } }, {}, 502, /zero/],
    ["a wallet that cannot pay", { balances: { [USER]: PRICE + GAS_RESERVE_WEI - 1n } }, {}, 400, /holds/],
    ["years out of range", {}, { years: 11 }, 400, /years/],
    ["half a year", {}, { years: 1.5 }, 400, /years/],
    ["a failed dry run", { dryRunError: new Error("execution reverted: NameNotAvailable") }, {}, 409, /dry run/],
  ])("refuses %s and builds nothing", async (_what, over, args, status, message) => {
    setRpcForTests(fakeClient(state(over as Partial<FakeChainState>)));
    const r = await builds.register({ user: USER, name: "nate", ...(args as object) });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(status);
    expect(text(r)).toMatch(message);
    expect(text(r)).not.toMatch(/send_transaction/);
  });

  it("pays exactly the fee reserve line: price + reserve is enough", async () => {
    setRpcForTests(fakeClient(state({ balances: { [USER]: PRICE + GAS_RESERVE_WEI } })));
    expect((await builds.register({ user: USER, name: "nate" })).ok).toBe(true);
  });

  it("an RPC failure is a 502, never a build", async () => {
    setRpcForTests(fakeClient({ reads: {} }));
    const r = await builds.register({ user: USER, name: "nate" });
    expect(r.status).toBe(502);
  });
});

describe("check", () => {
  it("a free name: price and no suggestions", async () => {
    setRpcForTests(fakeClient(state()));
    const r = await reads.check({ name: "nate", years: 2 });
    expect(r.data).toMatchObject({ name: "nate.base.eth", valid: true, available: true, years: 2, priceWei: PRICE.toString() });
  });

  it("a taken name: holder, expiry and only free suggestions", async () => {
    setRpcForTests(
      fakeClient(
        state({}, {
          available: (c: { args?: readonly unknown[] }) => (c.args?.[0] === "nate1" || c.args?.[0] === "thenate"),
          ownerOf: USER,
          nameExpires: 1_900_000_000n,
        }),
      ),
    );
    const r = await reads.check({ name: "nate" });
    expect(r.data).toMatchObject({ available: false, takenBy: USER, expires: "2030-03-17T17:46:40.000Z", suggestions: ["nate1.base.eth", "thenate.base.eth"] });
  });

  it("an invalid name is answered, not thrown, and reads nothing", async () => {
    const fake = fakeClient(state());
    setRpcForTests(fake);
    const r = await reads.check({ name: "naté" });
    expect(r.data).toMatchObject({ valid: false, available: false });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("primary_name", () => {
  const ZERO = "0x0000000000000000000000000000000000000000";
  it("shows a name only when it points back", async () => {
    setRpcForTests(fakeClient({ reads: { name: "nate.base.eth", resolver: "0x426fA03fB86E510d0Dd9F70335Cf102a98b10875", addr: USER } }));
    expect((await reads.primaryName({ address: USER })).data).toEqual({ address: USER, name: "nate.base.eth" });
  });
  it.each([
    ["points elsewhere", { name: "nate.base.eth", resolver: "0x426fA03fB86E510d0Dd9F70335Cf102a98b10875", addr: "0x2222222222222222222222222222222222222222" }],
    ["has no resolver", { name: "nate.base.eth", resolver: ZERO }],
    ["is not a plain label", { name: "<b>nate</b>.base.eth" }],
    ["is not set", { name: "" }],
  ])("shows nothing when the name %s", async (_w, r) => {
    setRpcForTests(fakeClient({ reads: r }));
    expect((await reads.primaryName({ address: USER })).data).toMatchObject({ name: null });
  });
});
