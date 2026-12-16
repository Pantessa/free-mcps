import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Basenames MCP · Pantessa",
  description:
    "Base names over MCP: check a name.base.eth, read its price, look up a name or an address, and build the one unsigned registration transaction. Free, no API key. This service never signs.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#000000", color: "#e6e9ef", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>{children}</body>
    </html>
  );
}
