import { NextResponse } from "next/server";
import { TOOLS } from "@/lib/tools";

// Free, unauthenticated discovery surface. No payment block: public Base
// RPC reads need no key.
export async function GET() {
  return NextResponse.json({
    name: "basenames-mcp-free",
    upstream: "Basenames (name.base.eth) on Base mainnet: the official UpgradeableRegistrarController, resolver, registrar and registry, read over public RPC",
    mcpEndpoint: "/mcp",
    gated: false,
    pricing: { model: "free", rateLimit: "per-IP, see Retry-After on 429" },
    tools: TOOLS,
    safety:
      "Signature-free by construction: this service only reads public state and PREPARES calldata. build_register returns one unsigned {to,data,value,chainId} transaction, to the pinned controller only, for the USER's wallet to sign. No keys held, nothing submitted.",
  });
}
