import { deepStrictEqual, equal } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { IntegrationDataError } from "../../utils/user_error.ts";
import { createIntegration } from "../database/integration.ts";
import { ensureSchema } from "../database/setup.ts";
import { fetchIntegratedIbkrStockQuotes } from "../integrations/ibkr/quotes.ts";
import { toTrading212Order, toTrading212Position } from "../integrations/trading212/adapter.ts";
import { Trading212ExportPending } from "../integrations/trading212/sync_status.ts";
import { loadAllTimeDataset } from "../tickers/alltime_chart.ts";
import { fetchPortfolioView } from "../tickers/portfolio_view.ts";
import { ensureWebSchema } from "./auth.ts";
import { loadUserTickerContext, loadWebOverview, loadWebPersonalChart, openPositionLots } from "./portfolio.ts";

Deno.test("open lots drop sold shares first-in first-out", () => {
  const order = (ticker: string, date: string, quantity: number, price: number | null = 10) => ({
    ticker,
    date: new Date(`${date}T15:00:00Z`),
    quantity,
    price,
  });
  const lots = openPositionLots([
    order("NVDA", "2024-03-01", 5, 100),
    order("NVDA", "2024-06-01", 5, 120),
    order("NVDA", "2025-01-10", -7, 150),
    order("NVDA", "2025-05-02", 2, 130),
    order("ibm ", "2025-02-03", 4, null),
    order("MU", "2025-02-03", 4),
    order("MU", "2025-03-03", -4),
  ]);
  deepStrictEqual(lots.get("NVDA"), [
    { date: "2024-06-01", quantity: 3, price: 120 },
    { date: "2025-05-02", quantity: 2, price: 130 },
  ]);
  deepStrictEqual(lots.get("IBM"), [{ date: "2025-02-03", quantity: 4, price: null }]);
  deepStrictEqual(lots.get("MU"), []);
});

Deno.test("a T212 first import serves live worth and holdings, then links London trades while the CSV is pending", async () => {
  const db = new Database(":memory:");
  const previousFetch = globalThis.fetch;
  const clock = Date.now;
  let now = clock();
  Date.now = () => now;
  const releaseOrders = Promise.withResolvers<void>();
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    const account = createIntegration({ database: db, userId: 1, kind: "t212", credentials: { apiKey: "web-sync", secretKey: "test" } }).data!;
    const instrument = { ticker: "VODl_EQ", currency: "GBP" };
    const position = toTrading212Position(account, { instrument, quantity: 2, averagePricePaid: 10, currentPrice: 12 })!;
    const buy = toTrading212Order(account, { order: { instrument, side: "BUY" },
      fill: { type: "TRADE", filledAt: "2025-01-02", quantity: 2, price: 10, id: 1 } })!;
    const fx = () => Promise.resolve(Response.json({ base: "USD", quote: "GBP", rate: 0.8 }));
    globalThis.fetch = input => {
      equal(new URL(String(input)).pathname, "/api/v0/equity/account/summary");
      return Promise.resolve(Response.json({ currency: "GBP", totalValue: 40, investments: { currentValue: 24 },
        cash: { availableToTrade: 16, reservedForOrders: 0, inPies: 0 } }));
    };
    const accountError = new IntegrationDataError([{ label: "Trading 212", error: new Trading212ExportPending() }]);
    const loadOrders = async () => { await releaseOrders.promise; return [buy]; };
    const view: typeof fetchPortfolioView = (db, id, bucket, options) => fetchPortfolioView(db, id, bucket, options, {
      portfolio: async () => [position], orders: loadOrders, history: loadOrders,
      accounts: () => Promise.reject(accountError),
    });
    const runtime = { view, request: fx, chart: loadAllTimeDataset, rsuQuotes: fetchIntegratedIbkrStockQuotes };
    const cold = await loadWebOverview(db, 1, { runtime });
    equal(cold.importingOrders, true);
    equal(cold.holdings[0].chartSymbol, "VOD.L");
    equal(cold.summary?.netWorth, 50);
    equal(cold.summary?.cash, 20);
    equal(cold.summary?.allTimePnl, null);

    db.prepare("INSERT INTO trading212_history_sync VALUES (?, ?)").run(account.id, Date.now());
    now += 60_000;
    releaseOrders.resolve();
    const [overview, chart, context] = await Promise.all([
      loadWebOverview(db, 1, { runtime }),
      loadWebPersonalChart(db, 1, { viewLoader: view }),
      loadUserTickerContext(db, 1, "VOD.L", runtime),
    ]);
    equal(overview.importingOrders, false);
    equal(overview.historySyncPending, true);
    equal(overview.history.length, 1);
    deepStrictEqual(overview.errors, []);
    equal(chart.historySyncPending, true);
    deepStrictEqual(chart.points, []);
    equal(context?.position?.ticker, "VODL_EQ");
    equal(context?.trades[0]?.quantity, 2);
    equal(await loadUserTickerContext(db, 1, "VOD.DE", runtime), null);

    // Sold-out holdings still match by the listing carried by their executions.
    const soldOnly: typeof view = (db, id, bucket, options) => fetchPortfolioView(db, id, bucket, options, {
      portfolio: async () => [], orders: loadOrders, history: loadOrders,
    });
    equal((await loadUserTickerContext(db, 1, "VOD.L", { ...runtime, view: soldOnly }))?.trades.length, 1);
  } finally {
    releaseOrders.resolve();
    globalThis.fetch = previousFetch;
    Date.now = clock;
    db.close();
  }
});
