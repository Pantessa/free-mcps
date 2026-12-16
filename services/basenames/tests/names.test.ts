import { describe, it, expect } from "vitest";
import { decodeFunctionData, namehash } from "viem";
import fixtures from "./fixtures/register.json";
import { CONTROLLER, CONTROLLER_ABI, RESOLVER, RESOLVER_ABI } from "@/lib/chain";
import { durationOf, nodeOf, readLabel, registerTx, reverseNodeOf, tokenIdOf } from "@/lib/names";

describe("readLabel", () => {
  it.each([
    ["nate", "nate"],
    ["Nate", "nate"],
    ["  nate.base.eth ", "nate"],
    ["NATE.BASE.ETH", "nate"],
    ["nate.base", "nate"],
    ["my-name-1", "my-name-1"],
    ["abc", "abc"],
    ["a".repeat(20), "a".repeat(20)],
  ])("reads %s as %s", (input, label) => {
    expect(readLabel(input)).toEqual({ ok: true, label, fullName: `${label}.base.eth` });
  });

  it.each(["", "ab", "a".repeat(21), "-nate", "nate-", "na--te", "na_te", "na te", "nate.eth", "sub.nate.base.eth", "naté", "nаte" /* Cyrillic a */, "nate🙂", "0x1111111111111111111111111111111111111111", "nate​"])(
    "refuses %j",
    (input) => {
      expect(readLabel(input).ok).toBe(false);
    },
  );
});

describe("hashes", () => {
  it("node is the namehash of label.base.eth", () => {
    expect(nodeOf("nate")).toBe(namehash("nate.base.eth"));
  });
  it("token id is the labelhash", () => {
    expect(tokenIdOf("a")).not.toBe(tokenIdOf("b"));
  });
  it("reverse node ignores the address's letter case", () => {
    expect(reverseNodeOf("0xAbCdEf0000000000000000000000000000000001")).toBe(reverseNodeOf("0xabcdef0000000000000000000000000000000001"));
  });
});

describe("registerTx", () => {
  it("is byte for byte the pinned fixture", () => {
    for (const f of fixtures) {
      const tx = registerTx({ label: f.label, owner: f.owner as `0x${string}`, years: f.years, primary: f.primary, priceWei: BigInt(f.priceWei) });
      expect(tx).toEqual(f.tx);
    }
  });

  it("goes to the pinned controller, carries exactly the price, and decodes to the request", () => {
    const owner = "0xABCDEF0000000000000000000000000000000001" as const;
    const tx = registerTx({ label: "nate", owner, years: 2, primary: true, priceWei: 123n });
    expect(tx.to).toBe(CONTROLLER.toLowerCase());
    expect(tx.value).toBe("123");
    expect(tx.chainId).toBe(8453);
    const decoded = decodeFunctionData({ abi: CONTROLLER_ABI, data: tx.data });
    if (decoded.functionName !== "register") throw new Error("not a register call");
    const [req] = decoded.args;
    expect(req.name).toBe("nate");
    expect(req.owner.toLowerCase()).toBe(owner.toLowerCase());
    expect(req.duration).toBe(durationOf(2));
    expect(req.resolver).toBe(RESOLVER);
    expect(req.reverseRecord).toBe(true);
    expect(req.coinTypes).toEqual([]);
    expect(req.signatureExpiry).toBe(0n);
    expect(req.signature).toBe("0x");

    // Every record is for THIS name's node and THIS owner, nothing else.
    const records = req.data.map((d) => decodeFunctionData({ abi: RESOLVER_ABI, data: d }));
    expect(records.map((r) => r.functionName)).toEqual(["setAddr", "setAddr", "setName"]);
    for (const r of records) expect(r.args[0]).toBe(namehash("nate.base.eth"));
    expect(String(records[0].args[1]).toLowerCase()).toBe(owner.toLowerCase());
    expect(records[1].args[1]).toBe(2147492101n);
    expect(records[1].args[2]).toBe(owner.toLowerCase());
    expect(records[2].args[1]).toBe("nate.base.eth");
  });
});
