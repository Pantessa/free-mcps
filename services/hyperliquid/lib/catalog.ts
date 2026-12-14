// The one list of this service's tools, in plain words. `/api/info` and the
// landing page both read it, and a test pins it against what is registered.

export const SERVICE_VERSION = "0.2.0";

export interface CatalogEntry {
  name: string;
  group: "Markets" | "One account" | "Vaults, staking, lending" | "Everything else";
  description: string;
}

export const TOOL_CATALOG: CatalogEntry[] = [
  { name: "markets", group: "Markets", description: "Perp markets on the main book or a builder dex: price, 24h change and volume, open interest, funding, leverage. Sort by volume, gainers, losers, funding or open interest." },
  { name: "dexes", group: "Markets", description: "The builder dexes (stocks, indices, commodities, FX): market count, today's volume, busiest markets." },
  { name: "spot_markets", group: "Markets", description: "Spot pairs with '@N' names resolved to tokens." },
  { name: "price", group: "Markets", description: "Live mids for any coins on any dex (perp and spot)." },
  { name: "orderbook", group: "Markets", description: "L2 book with best bid and ask, spread, depth." },
  { name: "candles", group: "Markets", description: "OHLCV history for any coin and interval." },
  { name: "funding", group: "Markets", description: "One perp's funding history and the predicted next rate against Binance and Bybit." },
  { name: "funding_scan", group: "Markets", description: "The highest and lowest funding across perps, with other venues beside each." },
  { name: "trades", group: "Markets", description: "The recent public tape for a coin, with buy and sell volume." },
  { name: "outcomes", group: "Markets", description: "Outcome (prediction) markets: what is asked, each side and its price." },
  { name: "order_preview", group: "Markets", description: "A pre-trade check that places nothing: estimated fill, slippage, margin, liquidation price, fee, and flags." },
  { name: "account", group: "One account", description: "The whole account in one call: value, margin, P&L by period, every position worked out, orders, fills, funding, fees, spot balances." },
  { name: "positions", group: "One account", description: "Open positions on every dex with mark, P&L, return on margin, liquidation price and the distance to it, funding paid." },
  { name: "pnl", group: "One account", description: "Account value and P&L over a period, at most 60 points, with the drawdown." },
  { name: "portfolio", group: "One account", description: "Account view for an address: positions, margin, collateral available to trade, spot balances, PnL." },
  { name: "open_orders", group: "One account", description: "An address's resting orders on every dex (with trigger and TP/SL detail)." },
  { name: "fills", group: "One account", description: "Executed trades with PnL and fees, time-boundable." },
  { name: "order_status", group: "One account", description: "One order's status by oid or cloid." },
  { name: "order_history", group: "One account", description: "Recent orders with their final status and the reason in words." },
  { name: "twap", group: "One account", description: "TWAP orders and their slice fills." },
  { name: "ledger", group: "One account", description: "USDC ledger: funding payments, or deposits, withdrawals and transfers." },
  { name: "fees", group: "One account", description: "Fee rates, staking and referral discounts, 14-day volume, the next tier." },
  { name: "await_settlement", group: "One account", description: "Live WebSocket watch: returns the moment an order fills or ends (or times out)." },
  { name: "vaults", group: "Vaults, staking, lending", description: "HLP, one vault by address, or the vaults an address has money in." },
  { name: "staking", group: "Vaults, staking, lending", description: "Validators, and an address's delegations and rewards." },
  { name: "borrow_lend", group: "Vaults, staking, lending", description: "Borrow and lend rates, and an address's supplied and borrowed balances." },
  { name: "info_query", group: "Everything else", description: "Read-only escape hatch to the rest of the venue's /info surface." },
];

export const SAFETY =
  "Read-only by construction: only the venue's public /info endpoint and WebSocket subscriptions are ever touched, never /exchange. No keys held, nothing signable, no orders placed. order_preview is arithmetic over a book it reads. Account data is public by address; the connected user's address arrives as $USER_ADDRESS.";
