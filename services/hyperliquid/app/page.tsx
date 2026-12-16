import { TOOL_CATALOG, SERVICE_VERSION } from "@/lib/catalog";

const GROUPS = ["Markets", "One account", "Vaults, staking, lending", "Everything else"] as const;

export default function Home() {
  return (
    <main style={{ maxWidth: 720, margin: "0 auto", padding: "64px 24px", lineHeight: 1.6 }}>
      <h1 style={{ fontSize: 28, marginBottom: 4 }}>Hyperliquid MCP</h1>
      <p style={{ color: "#8b93a7", marginTop: 0 }}>
        Hyperliquid over MCP, straight from the public API. Every market the
        venue lists: crypto perps, spot, the builder dexes where stocks,
        commodities and FX trade, and the outcome markets. A whole account in
        one call, with each position worked out. A pre-trade check that places
        nothing. Free, read-only, no API key.
      </p>

      <h2 style={{ fontSize: 16, marginTop: 32 }}>Endpoint</h2>
      <pre style={pre}>POST https://hyperliquid-mcp.pantessa.com/mcp</pre>

      <h2 style={{ fontSize: 16, marginTop: 24 }}>Tools ({TOOL_CATALOG.length})</h2>
      {GROUPS.map((group) => (
        <section key={group}>
          <h3 style={{ fontSize: 13, color: "#8b93a7", marginTop: 20, marginBottom: 4, fontWeight: 500 }}>{group}</h3>
          <ul style={{ color: "#cdd3df", marginTop: 0, paddingLeft: 20 }}>
            {TOOL_CATALOG.filter((t) => t.group === group).map((t) => (
              <li key={t.name}>
                <code style={{ color: "#ffffff" }}>{t.name}</code>: {t.description}
              </li>
            ))}
          </ul>
        </section>
      ))}

      <h2 style={{ fontSize: 16, marginTop: 24 }}>Coin names</h2>
      <p style={{ color: "#8b93a7" }}>
        Main book: <code>BTC</code>, <code>ETH</code>. Builder dexes:{" "}
        <code>xyz:TSLA</code>, <code>xyz:GOLD</code>. A bare <code>TSLA</code>{" "}
        resolves to the dex where it trades the most today, and the answer
        says which. Spot: <code>HYPE/USDC</code>.
      </p>

      <h2 style={{ fontSize: 16, marginTop: 24 }}>Safety</h2>
      <p style={{ color: "#8b93a7" }}>
        Read-only by construction. This service only ever touches the public
        /info endpoint and WebSocket subscriptions, never /exchange. No keys
        held, nothing signable, no orders placed. The pre-trade check is
        arithmetic over a book it reads.
      </p>

      <p style={{ color: "#8b93a7", marginTop: 24 }}>
        Version {SERVICE_VERSION}. Service metadata:{" "}
        <a style={{ color: "#34e0a1" }} href="/api/info">
          /api/info
        </a>
      </p>
    </main>
  );
}

const pre: React.CSSProperties = {
  background: "#11141b",
  border: "1px solid #222836",
  borderRadius: 8,
  padding: "10px 14px",
  overflowX: "auto",
};
