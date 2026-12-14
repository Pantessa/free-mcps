import { NextResponse } from "next/server";
import { TOOL_CATALOG, SAFETY, SERVICE_VERSION } from "@/lib/catalog";

// Free, unauthenticated discovery surface: what this service is. No payment
// block: this is a FREE MCP (the public Hyperliquid API needs no key).
export async function GET() {
  return NextResponse.json({
    name: "hyperliquid-mcp-free",
    version: SERVICE_VERSION,
    upstream: "Hyperliquid public API (api.hyperliquid.xyz — HTTP info + WebSocket)",
    mcpEndpoint: "/mcp",
    gated: false,
    pricing: { model: "free", rateLimit: "per-IP, see Retry-After on 429" },
    tools: TOOL_CATALOG.map(({ name, description }) => ({ name, description })),
    coverage:
      "The main perp book, spot, every builder dex (HIP-3: stocks, indices, commodities, FX; coins named dex:TICKER such as xyz:TSLA) and the outcome markets.",
    safety: SAFETY,
  });
}
