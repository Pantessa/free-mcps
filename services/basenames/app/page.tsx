import { TOOLS } from "@/lib/tools";

export default function Home() {
  return (
    <main style={{ maxWidth: 720, margin: "0 auto", padding: "64px 24px", lineHeight: 1.6 }}>
      <h1 style={{ fontSize: 28, marginBottom: 4 }}>Basenames MCP</h1>
      <p style={{ color: "#8b93a7", marginTop: 0 }}>
        Base names (name.base.eth) over MCP: check a name, read its price, look up a name or an address, and build the one
        unsigned transaction that registers it. Free, no API key.
      </p>

      <h2 style={{ fontSize: 16, marginTop: 32 }}>Endpoint</h2>
      <pre style={pre}>POST https://basenames-mcp.pantessa.com/mcp</pre>

      <h2 style={{ fontSize: 16, marginTop: 24 }}>Tools</h2>
      <ul style={{ color: "#cdd3df" }}>
        {TOOLS.map((t) => (
          <li key={t.name}>
            {t.name}: {t.description}
          </li>
        ))}
      </ul>

      <h2 style={{ fontSize: 16, marginTop: 24 }}>Safety</h2>
      <p style={{ color: "#8b93a7" }}>
        This service only reads public state and prepares calldata. build_register returns one unsigned transaction, to
        Base&apos;s own registrar controller, for the user&apos;s wallet to sign. No keys held, nothing submitted.
      </p>

      <p style={{ color: "#8b93a7", marginTop: 24 }}>
        Service metadata: <a style={{ color: "#9F7AFF" }} href="/api/info">/api/info</a>
      </p>
    </main>
  );
}

const pre: React.CSSProperties = { background: "#11141b", border: "1px solid #222836", borderRadius: 8, padding: "10px 14px", overflowX: "auto" };
