import { describe, it, expect } from "vitest";
import { registerHyperliquidTools, PRIMARY_TOOL, describeError } from "@/lib/tools";
import { infoRequest, clearMetaCaches } from "@/lib/hyperliquid";
import { earnQueries } from "@/lib/earn";
import { TOOL_CATALOG, SERVICE_VERSION } from "@/lib/catalog";
import pkg from "../package.json";

// The 13 tools the service shipped with in 0.1.0. The live site calls them:
// none may disappear or be renamed.
const V1_TOOLS = ["markets", "spot_markets", "price", "orderbook", "candles", "funding", "portfolio", "open_orders", "fills", "order_status", "ledger", "await_settlement", "info_query"];

function registered() {
  const tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] = [];
  const server = {
    registerTool: (name: string, config: { description: string; inputSchema: Record<string, unknown> }) => {
      tools.push({ name, description: config.description, inputSchema: config.inputSchema });
    },
  };
  registerHyperliquidTools(server as never);
  return tools;
}

describe("tool surface", () => {
  const tools = registered();
  const names = tools.map((t) => t.name);

  it("keeps every 0.1.0 tool and registers 27 in all, none twice", () => {
    for (const name of V1_TOOLS) expect(names).toContain(name);
    expect(names).toHaveLength(27);
    expect(new Set(names).size).toBe(27);
  });

  it("the catalog (/api/info and the landing page) lists exactly what is registered", () => {
    expect([...TOOL_CATALOG.map((t) => t.name)].sort()).toEqual([...names].sort());
  });

  it("the primary tool is still portfolio, and its summary names every other tool", () => {
    expect(PRIMARY_TOOL.name).toBe("portfolio");
    for (const name of names) {
      if (name !== "portfolio") expect(PRIMARY_TOOL.description).toContain(name);
    }
  });

  it("old tools took no new REQUIRED argument", () => {
    const required = (schema: Record<string, unknown>) =>
      Object.entries(schema)
        .filter(([, v]) => !(v as { isOptional: () => boolean }).isOptional())
        .map(([k]) => k)
        .sort();
    const byName = Object.fromEntries(tools.map((t) => [t.name, required(t.inputSchema)]));
    expect(byName.markets).toEqual([]);
    expect(byName.price).toEqual([]);
    expect(byName.orderbook).toEqual(["coin"]);
    expect(byName.candles).toEqual(["coin", "interval"]);
    expect(byName.funding).toEqual(["coin"]);
    expect(byName.portfolio).toEqual(["user"]);
    expect(byName.open_orders).toEqual(["user"]);
    expect(byName.fills).toEqual(["user"]);
    expect(byName.order_status).toEqual(["oid", "user"]);
    expect(byName.ledger).toEqual(["kind", "user"]);
    expect(byName.await_settlement).toEqual(["user"]);
    expect(byName.info_query).toEqual(["request"]);
  });

  it("order_preview says in its description that it places nothing", () => {
    expect(tools.find((t) => t.name === "order_preview")!.description).toContain("PLACES NOTHING");
  });

  it("the version is 0.2.0 in the package and the catalog", () => {
    expect(pkg.version).toBe("0.2.0");
    expect(SERVICE_VERSION).toBe("0.2.0");
  });
});

describe("a rate-limited read says so", () => {
  const answering = (status: number) => ({ fetchImpl: (async () => new Response("null", { status })) as unknown as typeof fetch });

  it("a plain failure carries no rate-limit words", async () => {
    clearMetaCaches();
    const r = await earnQueries.vaults({}, answering(500));
    expect(r.ok).toBe(false);
    expect(describeError(r)).not.toContain("rate limit");
  });

  it("a 429 from the venue is explained, even when the tool's own error has other words", async () => {
    clearMetaCaches();
    const direct = await infoRequest({ type: "meta" }, answering(429));
    expect(describeError(direct)).toContain("rate limit");
    const vault = await earnQueries.vaults({}, answering(429)); // answers "The HLP vault could not be read."
    expect(vault.ok).toBe(false);
    expect(describeError(vault)).toContain("The HLP vault could not be read.");
    expect(describeError(vault)).toContain("Wait about a minute");
    clearMetaCaches();
  });
});
