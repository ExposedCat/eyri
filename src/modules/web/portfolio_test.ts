import { deepStrictEqual, equal } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { IntegrationDataError } from "../../utils/user_error.ts";
import { createBucket, moveTransactionToBucket, setBucketIncluded, transferBucketAccess } from "../database/bucket.ts";
import { createIntegration } from "../database/integration.ts";
import { ensureSchema } from "../database/setup.ts";
import { fetchIntegratedIbkrStockQuotes } from "../integrations/ibkr/quotes.ts";
import { toTrading212Order, toTrading212Position } from "../integrations/trading212/adapter.ts";
import { Trading212ExportPending } from "../integrations/trading212/sync_status.ts";
import type { IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import { loadAllTimeDataset } from "../tickers/alltime_chart.ts";
import { readTickerLabelPreferences } from "../tickers/decorations.ts";
import { fetchPortfolioView } from "../tickers/portfolio_view.ts";
import { ensureWebSchema } from "./auth.ts";
import {
  addWatchlistSymbol,
  analyzeTickerTrades,
  listLabeledWatchlist,
  loadUserTickerContext,
  loadWebOverview,
  loadWebPersonalChart,
  openPositionLots,
} from "./portfolio.ts";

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
    const position = toTrading212Position(account, {
      instrument,
      quantity: 2,
      averagePricePaid: 10,
      currentPrice: 12,
      createdAt: "2025-01-02T10:00:00Z",
    })!;
    const buy = toTrading212Order(account, { order: { instrument, side: "BUY" },
      fill: { type: "TRADE", filledAt: "2025-01-02", quantity: 2, price: 10, id: 1 } })!;
    const fx = () => Promise.resolve(Response.json({ base: "USD", quote: "GBP", rate: 0.8 }));
    globalThis.fetch = input => {
      throw new Error(`Unexpected broker fetch: ${input}`);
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
    equal(cold.holdings[0].openedAt, "2025-01-02");
    deepStrictEqual(cold.holdings[0].lots, []);
    equal(cold.summary?.netWorth, 30);
    equal("cash" in (cold.summary ?? {}), false);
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

Deno.test("open lots filter by bucket, isolate accounts, skip FX, and adjust splits and renames", () => {
  const order = (
    overrides: Partial<Omit<IntegrationOrder, "date">> & { ticker: string; date: string; quantity: number; price: number | null },
  ) => ({
    integrationId: overrides.integrationId ?? 1,
    ticker: overrides.ticker,
    currency: overrides.currency ?? "USD",
    assetCategory: overrides.assetCategory ?? "STK",
    date: new Date(`${overrides.date}T15:00:00Z`),
    quantity: overrides.quantity,
    price: overrides.price,
    transactionKey: overrides.transactionKey,
  });
  const transactionBuckets = new Map<string, string>([
    ['["2026-06-09","SMH","USD"]', "__excluded"],
    ["copy0:warrant", "__excluded"],
  ]);
  const splitsByTicker = new Map([["SNDK", [{ date: "2026-11-20", ratio: 8 }]]]);
  const lots = openPositionLots([
    order({ ticker: "SMH", date: "2026-06-09", quantity: 8, price: 112 }),
    order({ ticker: "SMH", date: "2026-07-03", quantity: 4, price: 115 }),
    order({ integrationId: 1, ticker: "MU", date: "2026-06-23", quantity: 2, price: 100 }),
    order({ integrationId: 2, ticker: "MU", date: "2026-07-01", quantity: 3, price: 110 }),
    order({ integrationId: 2, ticker: "MU", date: "2026-08-01", quantity: -3, price: 120 }),
    order({ integrationId: 7, ticker: "BD0DVQ", currency: "EUR", assetCategory: "WAR", date: "2026-10-16", quantity: 73, price: 2, transactionKey: "copy0:warrant" }),
    order({ integrationId: -1000000007, ticker: "BD0DVQ", currency: "EUR", assetCategory: "WAR", date: "2026-10-16", quantity: 42.5, price: 2, transactionKey: "copy1:warrant" }),
    order({ ticker: "SNDK", date: "2026-10-01", quantity: 1, price: 800 }),
    order({ ticker: "SNDK", date: "2026-11-20", quantity: 2, price: 105 }),
    order({ ticker: "VSCO.US", date: "2026-01-10", quantity: 5, price: 20 }),
    order({ ticker: "EUR.USD", assetCategory: "CASH", date: "2026-05-01", quantity: 1000, price: 1.1 }),
  ], { transactionBuckets, bucketName: null, splitsByTicker, through: "2026-12-07" });

  deepStrictEqual(lots.get("SMH"), [{ date: "2026-07-03", quantity: 4, price: 115 }]);
  deepStrictEqual(lots.get("MU"), [{ date: "2026-06-23", quantity: 2, price: 100 }]);
  deepStrictEqual(lots.get("BD0DVQ"), [{ date: "2026-10-16", quantity: 42.5, price: 2 }]);
  deepStrictEqual(lots.get("SNDK"), [
    { date: "2026-10-01", quantity: 8, price: 100 },
    { date: "2026-11-20", quantity: 2, price: 105 },
  ]);
  deepStrictEqual(lots.get("VSXY.US"), [{ date: "2026-01-10", quantity: 5, price: 20 }]);
  equal(lots.get("EUR.USD"), undefined);
});

Deno.test("loadWebOverview reconciles open lots across excluded buckets, multi-share included buckets, and splits", async () => {
  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1), (2)");
    const owner1 = createIntegration({ database: db, userId: 1, kind: "ibkr", credentials: { instanceUrl: "http://127.0.0.1:5000" } }).data!;
    const owner2 = createIntegration({ database: db, userId: 2, kind: "ibkr", credentials: { instanceUrl: "http://127.0.0.1:5001" } }).data!;

    createBucket({ database: db, userId: 1, name: "Vlad" });
    moveTransactionToBucket({ database: db, userId: 1, transactionKey: '["2026-06-09","SMH","USD"]', bucketName: "Vlad" });
    createBucket({ database: db, userId: 2, name: "minion" });
    createBucket({ database: db, userId: 2, name: "CopiumFund" });
    moveTransactionToBucket({ database: db, userId: 2, transactionKey: '["2026-10-07","VY8GR5","EUR"]', bucketName: "minion" });
    moveTransactionToBucket({ database: db, userId: 2, transactionKey: '["2026-10-16","BD0DVQ","EUR"]', bucketName: "CopiumFund" });
    transferBucketAccess({ database: db, userId: 2, name: "minion", recipientId: 1, share: 1 });
    transferBucketAccess({ database: db, userId: 2, name: "CopiumFund", recipientId: 1, share: 0.5 });
    setBucketIncluded({ database: db, userId: 1, name: "minion", included: true });
    setBucketIncluded({ database: db, userId: 1, name: "CopiumFund", included: true });

    db.exec(`
      CREATE TABLE IF NOT EXISTS yahoo_splits (symbol TEXT NOT NULL, date TEXT NOT NULL, ratio REAL NOT NULL, PRIMARY KEY(symbol,date));
      INSERT INTO yahoo_splits (symbol, date, ratio) VALUES ('SNDK', '2026-11-20', 8);
    `);

    const makePos = (
      integrationId: number,
      ticker: string,
      currency: string,
      assetCategory: string,
      amount: number,
      avg: number,
      price: number,
      openedAt: string,
    ): IntegrationPortfolioPosition => ({
      integrationId,
      integrationKind: "ibkr",
      account: `U${integrationId}`,
      ticker,
      currency,
      assetCategory,
      amount,
      averageUnitPrice: avg,
      currentPrice: price,
      totalInput: amount * avg,
      totalNow: amount * price,
      unrealizedPnl: amount * (price - avg),
      realizedPnl: 0,
      dailyPnl: 0,
      dailyPnlPercentage: 0,
      dailyPnlBaseline: amount * price,
      openedAt: new Date(`${openedAt}T00:00:00Z`),
    });
    const makeOrder = (
      integrationId: number,
      ticker: string,
      currency: string,
      assetCategory: string,
      date: string,
      quantity: number,
      price: number,
    ): IntegrationOrder => ({
      integrationId,
      integrationKind: "ibkr",
      account: `U${integrationId}`,
      ticker,
      currency,
      assetCategory,
      date: new Date(`${date}T15:00:00Z`),
      quantity,
      price,
    });

    const portfoliosByUser: Record<number, IntegrationPortfolioPosition[]> = {
      1: [
        makePos(owner1.id, "SMH", "USD", "STK", 12, 100, 110, "2026-06-09"),
        makePos(owner1.id, "SNDK", "USD", "STK", 8, 100, 120, "2026-10-01"),
      ],
      2: [
        makePos(owner2.id, "VY8GR5", "EUR", "WAR", 30, 2, 1.5, "2026-10-07"),
        makePos(owner2.id, "BD0DVQ", "EUR", "WAR", 20, 3, 2.5, "2026-10-16"),
      ],
    };
    const ordersByUser: Record<number, IntegrationOrder[]> = {
      1: [
        makeOrder(owner1.id, "SMH", "USD", "STK", "2026-06-09", 8, 100),
        makeOrder(owner1.id, "SMH", "USD", "STK", "2026-07-03", 4, 100),
        makeOrder(owner1.id, "SNDK", "USD", "STK", "2026-10-01", 1, 800),
      ],
      2: [
        makeOrder(owner2.id, "VY8GR5", "EUR", "WAR", "2026-10-07", 10, 2),
        makeOrder(owner2.id, "VY8GR5", "EUR", "WAR", "2026-11-26", 20, 2),
        makeOrder(owner2.id, "BD0DVQ", "EUR", "WAR", "2026-10-16", 20, 3),
      ],
    };
    const fx = () => Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: 1 }));
    const portfolioCallsByOwner = new Map<number, number>();
    const orderCallsByOwner = new Map<number, number>();
    const view: typeof fetchPortfolioView = (database, uid, bucket, options) =>
      fetchPortfolioView(database, uid, bucket, options, {
        request: fx,
        portfolio: (_db, ownerId) => {
          portfolioCallsByOwner.set(ownerId, (portfolioCallsByOwner.get(ownerId) ?? 0) + 1);
          return Promise.resolve(portfoliosByUser[ownerId] ?? []);
        },
        orders: (_db, ownerId) => {
          orderCallsByOwner.set(ownerId, (orderCallsByOwner.get(ownerId) ?? 0) + 1);
          return Promise.resolve(ordersByUser[ownerId] ?? []);
        },
        history: (_db, ownerId) => {
          orderCallsByOwner.set(ownerId, (orderCallsByOwner.get(ownerId) ?? 0) + 1);
          return Promise.resolve(ordersByUser[ownerId] ?? []);
        },
        accounts: async () => [],
      });
    const runtime = { view, request: fx, chart: loadAllTimeDataset, rsuQuotes: fetchIntegratedIbkrStockQuotes };

    const overview = await loadWebOverview(db, 1, { runtime });
    const byTicker = new Map(overview.holdings.map((h) => [h.ticker, h]));

    equal(portfolioCallsByOwner.get(2), 1);
    equal(orderCallsByOwner.get(2), 1);

    equal(byTicker.get("SMH")?.amount, 4);
    deepStrictEqual(byTicker.get("SMH")?.lots, [{ date: "2026-07-03", quantity: 4, price: 100 }]);
    equal(byTicker.get("SNDK")?.amount, 8);
    deepStrictEqual(byTicker.get("SNDK")?.lots, [{ date: "2026-10-01", quantity: 8, price: 100 }]);
    equal(byTicker.get("VY8GR5")?.amount, 10);
    deepStrictEqual(byTicker.get("VY8GR5")?.lots, [{ date: "2026-10-07", quantity: 10, price: 2 }]);
    equal(byTicker.get("BD0DVQ")?.amount, 10);
    deepStrictEqual(byTicker.get("BD0DVQ")?.lots, [{ date: "2026-10-16", quantity: 10, price: 3 }]);
    equal(byTicker.get("BD0DVQ")?.openedAt, "2026-10-16");
  } finally {
    db.close();
  }
});

Deno.test("web position range helpers slice within 5Y instead of falling back to 5Y-old stock prices", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };
  const helpers = new Function(
    "state",
    "holdingOpenSymbol",
    "isNumber",
    "POSITION_PERF_TTL_MS",
    `${slice("function rangeStartDate(", "/**\n   * Re-expresses P&L")}
     ${slice("function usableLots(", "function fetchPositionPerf(")}
     return { usableLots, holdingOpenDate, effectiveRangeStart, positionRangeScale, positionRangePerf, rangeStartDate };`,
  );

  const positionPerf = new Map<string, { chartPct: number | null; chartStart: string | null; at: number }>();
  const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const { positionRangePerf, effectiveRangeStart, positionRangeScale } = helpers(
    { positionPerf },
    (h: { ticker: string }) => h.ticker.toUpperCase(),
    isNumber,
    5 * 60_000,
  );

  // Bought inside 5Y: returns actual purchase P&L without requesting 5Y chart prices.
  const recentHolding = {
    ticker: "MU",
    amount: 2.3777,
    averagePrice: 900,
    currentPrice: 727,
    value: 1728.6,
    pnl: -411.3,
    returnPct: -19.22,
    openedAt: "2026-10-06",
    lots: [{ date: "2026-10-06", quantity: 1.3777, price: 1060 }, { date: "2026-11-06", quantity: 1, price: 711 }],
  };
  deepStrictEqual(positionRangePerf(recentHolding, "5y"), { pct: -19.22, pnl: -411.3 });

  // Unreconciled lots (e.g. cold import) with openedAt inside 5Y still use purchase P&L.
  const coldHolding = {
    ticker: "SPYL",
    amount: 662,
    value: 12000,
    pnl: 700,
    returnPct: 6.19,
    openedAt: "2026-05-06",
    lots: [],
  };
  deepStrictEqual(positionRangePerf(coldHolding, "5y"), { pct: 6.19, pnl: 700 });

  // Missing both lots and openedAt must never fabricate a 5Y stock chart return.
  const unknownHolding = {
    ticker: "GIFT",
    amount: 1,
    value: 100,
    pnl: 100,
    returnPct: null,
    openedAt: null,
    lots: [],
  };
  deepStrictEqual(positionRangePerf(unknownHolding, "5y"), { pct: null, pnl: null, missingTrades: true });

  // Effective range start clamps 5Y to earliest holding open date when all holdings are newer.
  equal(effectiveRangeStart([recentHolding, coldHolding], "2021-12-07"), "2026-05-06");
  equal(effectiveRangeStart([recentHolding, coldHolding], "2026-06-07"), "2026-06-07");

  // Color scale uses real effective span, so 5Y, 10Y, and MAX match when first purchase is ~1Y ago.
  const yearOldHolding = { ticker: "VUAA", amount: 10, value: 1400, pnl: 100, returnPct: 7.7, openedAt: "2025-10-22", lots: [{ date: "2025-10-22", quantity: 10, price: 130 }] };
  const today = "2026-12-08";
  const scale5y = positionRangeScale("5y", [yearOldHolding, recentHolding], today);
  const scale10y = positionRangeScale("10y", [yearOldHolding, recentHolding], today);
  const scaleMax = positionRangeScale("max", [yearOldHolding, recentHolding], today);
  equal(scale5y, scale10y);
  equal(scale5y, scaleMax);
  equal(positionRangeScale("1d", [yearOldHolding], today), 3);
  const scale1m = positionRangeScale("1m", [yearOldHolding], today);
  equal(scale1m < scale5y, true);

  // Mixed pre-range + in-range lots (including a $0 gift) combine start price and buy price.
  positionPerf.set("MIXED|1y", { chartPct: 25, chartStart: "2025-12-08", at: Date.now() });
  const mixed = {
    ticker: "MIXED",
    amount: 3,
    averagePrice: 100,
    currentPrice: 150,
    value: 450,
    pnl: 150,
    returnPct: 50,
    openedAt: "2024-01-01",
    lots: [
      { date: "2024-01-01", quantity: 1, price: 100 },
      { date: "2026-02-01", quantity: 1, price: 200 },
      { date: "2026-03-01", quantity: 1, price: 0 },
    ],
  };
  const mixedPerf = positionRangePerf(mixed, "1y");
  // Pre-range lot: 150 vs 120 (+30, basis 120); buy lot: 150 vs 200 (-50, basis 200); gift: 150 vs 0 (+150, basis 0) -> pnl +130 on basis 320.
  equal(Math.round(mixedPerf.pnl * 100) / 100, 130);
  equal(Math.round(mixedPerf.pct * 100) / 100, 40.63);

  // Pre-range holding with incomplete chart history starting well after range start is flagged missing.
  positionPerf.set("SHORT|5y", { chartPct: 77.92, chartStart: "2023-10-31", at: Date.now() });
  const shortHistory = {
    ticker: "SHORT",
    amount: 10,
    value: 1000,
    pnl: 100,
    returnPct: 10,
    openedAt: "2020-01-01",
    lots: [],
  };
  deepStrictEqual(positionRangePerf(shortHistory, "5y"), { pct: null, pnl: null, missing: true });
});

Deno.test("ticker chart tooltip sums bar trades into total money spent per side", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };
  const summarizeBarTrades = new Function(
    "state",
    "isNumber",
    `${slice("function moneyFormatter(", "function formatCompactMoney(")}
     ${slice("function summarizeBarTrades(", "async function renderTickerHoldings(")}
     return summarizeBarTrades;`,
  )(
    { currency: "USD" },
    (value: unknown): value is number => typeof value === "number" && Number.isFinite(value),
  );

  deepStrictEqual(
    summarizeBarTrades([
      { side: "buy", quantity: 4, price: 115.46, currency: "USD" },
      { side: "buy", quantity: 0.3305, price: 115.46, currency: "USD" },
    ]),
    [{ side: "buy", value: "$500.00" }],
  );
  deepStrictEqual(
    summarizeBarTrades([
      { side: "buy", quantity: 100, price: 250, currency: "GBp" },
      { side: "sell", quantity: 2, price: 50, currency: "EUR" },
      { side: "sell", quantity: 1, price: 50, currency: "EUR" },
    ]),
    [
      { side: "buy", value: "£250.00" },
      { side: "sell", value: "€150.00" },
    ],
  );
  deepStrictEqual(
    summarizeBarTrades([
      { side: "buy", quantity: 2, price: null, currency: "USD" },
      { side: "buy", quantity: 0.5, price: 100, currency: "USD" },
    ]),
    [{ side: "buy", value: "2.5 sh" }],
  );
  deepStrictEqual(
    summarizeBarTrades(
      [
        { side: "buy", quantity: 2, price: 100, currency: "USD", total: 200, pnl: 50, returnPct: 25 },
        { side: "buy", quantity: 3, price: 100, currency: "USD", total: 300, pnl: 75, returnPct: 25 },
        { side: "dividend", quantity: 0.0427, price: 281.79, currency: "USD", total: 12.04, pnl: -0.31, returnPct: -2.57 },
        { side: "sell", quantity: 2, price: 130, currency: "USD", total: 260, pnl: 60, returnPct: 30 },
      ],
      "USD",
    ),
    [
      { side: "buy", value: "$500.00", pnl: 125, returnPct: 25 },
      { side: "dividend", value: "$12.04", pnl: -0.31, returnPct: (-0.31 / 12.04) * 100 },
      { side: "sell", value: "$260.00", pnl: 60, returnPct: 30 },
    ],
  );
  const chartsSource = await Deno.readTextFile(new URL("./assets/charts.js", import.meta.url));
  equal(chartsSource.includes('isSplit ? list[0].label : "Dividend"'), true);
  equal(source.includes('trade.side === "dividend" ? "Dividend" : `Your ${trade.side}`'), true);
});

Deno.test("watchlist labels resolve Trading 212 exchange tickers, owned aliases, and explicit hides", async () => {
  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    await readTickerLabelPreferences(1, db);
    const insertDefault = db.prepare(
      "INSERT INTO ticker_display_defaults (ticker, preference, value) VALUES (?, 'label', ?)",
    );
    insertDefault.run("SOIP_EQ", "Soitec");
    insertDefault.run("IQEL_EQ", "IQE");
    insertDefault.run("2DGD_EQ", "Sivers");
    insertDefault.run("SMSNL_EQ", "Samsung");
    insertDefault.run("SPYL", "S&P 500");
    insertDefault.run("SPYL.UK", "SP500");
    insertDefault.run("UKONLY.UK", "UK Only");
    insertDefault.run("HIDE", "Should Stay Hidden");
    db.prepare(
      "INSERT INTO ticker_label_preferences (user_id, ticker, label) VALUES ('1', 'HIDEP_EQ', 'false')",
    ).run();

    for (const sym of ["SOI.PA", "IQE.L", "2DG.F", "2DG.DE", "SMSN.IL", "SPYL.L", "UKONLY.L", "HIDE.PA"]) {
      addWatchlistSymbol(db, 1, sym);
    }

    const watchlist = await listLabeledWatchlist(db, 1);
    const bySymbol = new Map(watchlist.map((item) => [item.symbol, item.label]));
    equal(bySymbol.get("SOI.PA"), "Soitec");
    equal(bySymbol.get("IQE.L"), "IQE");
    equal(bySymbol.get("2DG.F"), "Sivers");
    equal(bySymbol.get("2DG.DE"), "Sivers");
    equal(bySymbol.get("SMSN.IL"), "Samsung");
    equal(bySymbol.get("SPYL.L"), "S&P 500");
    equal(bySymbol.get("UKONLY.L"), "UK Only");
    equal(bySymbol.get("HIDE.PA"), null);

    // Custom broker ticker alias from an owned holding wins even without a suffix rule.
    insertDefault.run("CUSTOM_ALIAS", "Custom Co");
    addWatchlistSymbol(db, 1, "XYZ.MI");
    const withOwnedAlias = await listLabeledWatchlist(db, 1, new Map([["XYZ.MI", ["CUSTOM_ALIAS"]]]));
    equal(withOwnedAlias.find((item) => item.symbol === "XYZ.MI")?.label, "Custom Co");
  } finally {
    db.close();
  }
});

Deno.test("portfolio comparison series rebases across daily, aligned, intraday, and perf ranges", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };
  const buildPortfolioComparisonPoints = new Function(
    "isNumber",
    `${slice("function filterPersonalPointsByRange(", "function currencyTotalSummary(")}
     ${slice("function buildPortfolioComparisonPoints(", "async function loadComparisonView(")}
     return buildPortfolioComparisonPoints;`,
  )((value: unknown): value is number => typeof value === "number" && Number.isFinite(value));

  const portfolioData = {
    kind: "alltime",
    points: [
      { date: "2026-01-02", value: 100, returnPct: 10, capital: 1000 },
      { date: "2026-01-03", value: 100, returnPct: 10, capital: 1000 }, // Saturday
      { date: "2026-01-04", value: 100, returnPct: 10, capital: 1000 }, // Sunday
      { date: "2026-01-05", value: 210, returnPct: 21, capital: 1000 }, // Monday
      { date: "2026-01-06", value: 320, returnPct: 32, capital: 1000 }, // Tuesday
    ],
  };
  const entry = { kind: "portfolio", bucket: "", filter: "all", ticker: "Portfolio" };
  const stockDataset = [{
    prices: [
      { time: Date.parse("2026-01-02"), date: "2026-01-02", close: 100 },
      { time: Date.parse("2026-01-05"), date: "2026-01-05", close: 110 },
      { time: Date.parse("2026-01-06"), date: "2026-01-06", close: 120 },
    ],
  }];

  // MAX with stock ticker drops weekend points and keeps lifetime returnPct.
  deepStrictEqual(
    buildPortfolioComparisonPoints(portfolioData, entry, "max", stockDataset, null, 2.5),
    [
      { time: Date.parse("2026-01-02"), value: 10 },
      { time: Date.parse("2026-01-05"), value: 21 },
      { time: Date.parse("2026-01-06"), value: 32 },
    ],
  );

  // Align start rebases portfolio to 0% at the shared start date (basis = capital + base.value = 1100).
  const aligned = buildPortfolioComparisonPoints(
    portfolioData,
    entry,
    "max",
    stockDataset,
    Date.parse("2026-01-05"),
    2.5,
  );
  equal(aligned[0].time, Date.parse("2026-01-05"));
  equal(aligned[0].value, 0);
  equal(Math.round(aligned[1].value * 100) / 100, Math.round((110 / 1210) * 10000) / 100);

  // 1D intraday anchors 0% at market open and live dailyPct at latest bar.
  const intradayTicker = [{
    prices: [
      { time: Date.parse("2026-01-06T14:30:00Z"), date: "2026-01-06", close: 100 },
      { time: Date.parse("2026-01-06T20:00:00Z"), date: "2026-01-06", close: 103 },
    ],
  }];
  deepStrictEqual(
    buildPortfolioComparisonPoints(portfolioData, entry, "1d", intradayTicker, null, 3.25),
    [
      { time: Date.parse("2026-01-06T14:30:00Z"), value: 0 },
      { time: Date.parse("2026-01-06T20:00:00Z"), value: 3.25 },
    ],
  );

  // 5D intraday maps daily rebased portfolio returns to each trading day's closing bar.
  const fiveDayTicker = [{
    prices: [
      { time: Date.parse("2026-01-05T14:30:00Z"), date: "2026-01-05", close: 100 },
      { time: Date.parse("2026-01-05T20:00:00Z"), date: "2026-01-05", close: 102 },
      { time: Date.parse("2026-01-06T20:00:00Z"), date: "2026-01-06", close: 105 },
    ],
  }];
  const fiveDay = buildPortfolioComparisonPoints(portfolioData, entry, "5d", fiveDayTicker, null, 3.25);
  equal(fiveDay.length, 3);
  equal(fiveDay[0].value, 0);
  equal(fiveDay[1].time, Date.parse("2026-01-05T20:00:00Z"));
  equal(Math.round(fiveDay[1].value * 100) / 100, 10);
  equal(fiveDay[2].time, Date.parse("2026-01-06T20:00:00Z"));
  equal(Math.round(fiveDay[2].value * 100) / 100, 20);

  // Filtered perf fallback rebases returnPct directly without capital.
  const perfData = {
    kind: "perf",
    points: [
      { date: "2026-01-02", value: 10, returnPct: 5, capital: null },
      { date: "2026-01-05", value: 25, returnPct: 12.5, capital: null },
    ],
  };
  deepStrictEqual(
    buildPortfolioComparisonPoints(perfData, { ...entry, filter: "stocks" }, "1m", stockDataset, null, null),
    [
      { time: Date.parse("2026-01-02"), value: 0 },
      { time: Date.parse("2026-01-05"), value: 7.5 },
    ],
  );
});

Deno.test("intraday ticker chart snaps both buys and sells to the closest bar by price", async () => {
  const source = await Deno.readTextFile(new URL("./assets/charts.js", import.meta.url));
  const from = source.indexOf("const barIndexFor = (date) => {");
  const to = source.indexOf("const eventsByBar =", from);
  if (from < 0 || to < 0) throw new Error("Missing barIndexForTrade in charts.js");
  const { barIndexForTrade, tradeChartPrice } = new Function(
    "activeBars",
    "intraday",
    "currency",
    "splits",
    `${source.slice(from, to)}\nreturn { barIndexForTrade, tradeChartPrice };`,
  )(
    [
      { date: "2026-01-06", close: 100 },
      { date: "2026-01-06", close: 112 },
      { date: "2026-01-06", close: 105 },
    ],
    true,
    "USD",
    [{ date: "2026-01-05", ratio: 10 }],
  );
  equal(barIndexForTrade({ date: "2026-01-06", side: "buy", price: 100.2, currency: "USD" }), 0);
  equal(barIndexForTrade({ date: "2026-01-06", side: "sell", price: 111.8, currency: "USD" }), 1);
  equal(tradeChartPrice({ date: "2026-01-04", side: "buy", price: 1000, currency: "USD" }), 100);
  equal(tradeChartPrice({ date: "2026-01-05", side: "buy", price: 100, currency: "USD" }), 100);
  equal(tradeChartPrice({ date: "2026-01-06", side: "buy", price: 0, currency: "USD" }), null);
  equal(tradeChartPrice({ date: "2026-01-06", side: "buy", price: 100, currency: "EUR" }), null);
});

Deno.test("ticker chart places trade markers at actual execution prices with stems and bounds", async () => {
  const source = await Deno.readTextFile(new URL("./assets/charts.js", import.meta.url));
  const start = source.indexOf("function tickerRenderer(");
  const end = source.indexOf("function comparisonRenderer(", start);
  if (start < 0 || end < 0) throw new Error("Missing tickerRenderer in charts.js");

  const renderTicker = (config: Record<string, unknown>) => {
    const arcs: { x: number; y: number; r: number; stroke: string; startAngle: number; endAngle: number }[] = [];
    const stems: { x1: number; y1: number; x2: number; y2: number; stroke: string; dash: number[] }[] = [];
    let lastMove: [number, number] | null = null;
    let dash: number[] = [];
    let currentArc: { x: number; y: number; r: number; startAngle: number; endAngle: number } | null = null;
    let currentLine: { x1: number; y1: number; x2: number; y2: number } | null = null;
    const stateStack: { strokeStyle: string; dash: number[] }[] = [];

    const ctx = {
      font: "",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      textAlign: "left",
      textBaseline: "top",
      globalAlpha: 1,
      canvas: { getBoundingClientRect: () => ({ width: 800, height: 400 }) },
      save() {
        stateStack.push({ strokeStyle: this.strokeStyle, dash: [...dash] });
      },
      restore() {
        const prev = stateStack.pop();
        if (prev) {
          this.strokeStyle = prev.strokeStyle;
          dash = prev.dash;
        }
      },
      setTransform() {},
      clearRect() {},
      measureText: (t: string) => ({ width: t.length * 7 }),
      setLineDash(next: number[]) {
        dash = [...next];
      },
      beginPath() {
        currentArc = null;
        currentLine = null;
        lastMove = null;
      },
      moveTo(x: number, y: number) {
        lastMove = [x, y];
      },
      lineTo(x: number, y: number) {
        if (lastMove) {
          currentLine = { x1: lastMove[0], y1: lastMove[1], x2: x, y2: y };
        }
        lastMove = [x, y];
      },
      arc(x: number, y: number, r: number, startAngle: number, endAngle: number) {
        currentArc = { x, y, r, startAngle, endAngle };
      },
      closePath() {},
      fillRect() {},
      roundRect() {},
      fill() {},
      stroke() {
        if (currentArc) {
          arcs.push({ ...currentArc, stroke: this.strokeStyle });
        } else if (currentLine && dash.length === 2 && dash[0] === 2 && dash[1] === 3) {
          stems.push({ ...currentLine, stroke: this.strokeStyle, dash: [...dash] });
        }
      },
      strokeText() {},
      fillText() {},
      createLinearGradient: () => ({ addColorStop() {} }),
    };
    const canvas = {
      width: 800,
      height: 400,
      getBoundingClientRect: () => ({ width: 800, height: 400 }),
      getContext: () => ctx,
    };
    const colors = {
      text: "#f5f4f0",
      secondary: "#a09f98",
      muted: "#6c6b65",
      line: "rgba(255,255,255,0.09)",
      bg: "#09090b",
      float: "#131418",
      green: "#12d27a",
      red: "#ff4c5e",
      accent: "#4d9bff",
      amber: "#f5a623",
      indigo: "#8d97ff",
      axisFont: "500 12px monospace",
      calloutFont: "600 13px sans-serif",
      isLight: false,
    };
    const renderer = new Function(
      "CSS",
      "setupCanvas",
      "niceTicks",
      "drawCallout",
      "drawSelection",
      "signed",
      `${source.slice(start, end)}\nreturn tickerRenderer;`,
    )(
      () => colors,
      () => ({ ctx, width: 800, height: 400, hairline: 1, crisp: (v: number) => Math.round(v) + 0.5 }),
      () => [],
      () => {},
      () => {},
      (n: number, fmt: (x: number) => string) => fmt(n),
    )(canvas, {
      intraday: false,
      showKeyPoints: false,
      showTrades: true,
      currency: "USD",
      formatPrice: (p: number) => p.toFixed(2),
      ...config,
    });
    renderer(null, null, { width: 800, height: 400 });
    return { arcs, stems, colors };
  };

  // Daily bar closed at 155.07, user bought intraday at 140.25 -> dot sits at 140.25 with stem to 155.07.
  const bars = [
    { date: "2026-12-17", time: Date.parse("2026-12-17"), open: 131, high: 138, low: 130, close: 137.5, volume: 10 },
    { date: "2026-12-18", time: Date.parse("2026-12-18"), open: 137.66, high: 155.99, low: 136.09, close: 155.07, volume: 20 },
    { date: "2026-12-24", time: Date.parse("2026-12-24"), open: 153, high: 160.03, low: 152, close: 160.03, volume: 15 },
  ];
  const single = renderTicker({
    bars,
    trades: [{ date: "2026-12-18", side: "buy", quantity: 6, price: 140.25, currency: "USD" }],
  });
  const buyDots = single.arcs.filter((a) => Math.abs(a.r - 4.6) < 0.01 && a.stroke === single.colors.amber);
  equal(buyDots.length, 1);
  equal(single.stems.length, 1);
  // Stem runs from closeY (155.07, higher on screen = smaller y) down to buy dot (140.25, larger y).
  equal(single.stems[0].y1 < buyDots[0].y - 6, true);
  equal(Math.abs(single.stems[0].y2 - buyDots[0].y) < 0.01, true);
  // Verify exact y proportion: (155.07 - 140.25) / (160.03 - 137.50) ≈ 0.6578 of the close range.
  const closeSpanY = Math.abs(single.stems[0].y1 - buyDots[0].y);
  equal(closeSpanY > 100, true);

  // Trade below all bar closes expands y-axis bounds so dot stays inside the price plot area.
  const belowAllCloses = renderTicker({
    bars: [
      { date: "2026-12-18", time: Date.parse("2026-12-18"), open: 150, high: 156, low: 136, close: 155, volume: 10 },
      { date: "2026-12-24", time: Date.parse("2026-12-24"), open: 155, high: 160, low: 154, close: 160, volume: 10 },
    ],
    trades: [{ date: "2026-12-18", side: "buy", quantity: 6, price: 136, currency: "USD" }],
  });
  const lowDot = belowAllCloses.arcs.find((a) => Math.abs(a.r - 4.6) < 0.01)!;
  // pad.top = 30, volH = floor((400 - 60) * 0.16) = 50 -> priceH = 400 - 60 - 50 - 8 = 282 -> plot bottom = 312.
  equal(lowDot.y >= 30 && lowDot.y <= 312, true);

  // Separate prices on the same day draw distinct markers; pre-split buy scales by later split ratio.
  const multiAndSplit = renderTicker({
    bars: [
      { date: "2024-05-01", time: Date.parse("2024-05-01"), open: 90, high: 110, low: 88, close: 105, volume: 10 },
      { date: "2024-06-10", time: Date.parse("2024-06-10"), open: 115, high: 125, low: 114, close: 120, volume: 10 },
    ],
    splits: [{ date: "2024-06-10", ratio: 10, label: "10:1" }],
    trades: [
      { date: "2024-05-01", side: "buy", quantity: 1, price: 900, currency: "USD" },
      { date: "2024-05-01", side: "sell", quantity: 1, price: 1080, currency: "USD" },
    ],
  });
  const multiBuy = multiAndSplit.arcs.find((a) => Math.abs(a.r - 4.6) < 0.01 && a.stroke === multiAndSplit.colors.amber)!;
  const multiSell = multiAndSplit.arcs.find((a) => Math.abs(a.r - 4.6) < 0.01 && a.stroke === multiAndSplit.colors.text)!;
  // Post-split prices 90 (buy) and 108 (sell): buy is lower price -> larger y coordinate.
  equal(multiBuy.y > multiSell.y + 40, true);
  equal(multiBuy.y >= 30 && multiBuy.y <= 312, true);
  equal(multiSell.y >= 30 && multiSell.y <= 312, true);
});

Deno.test("analyzeTickerTrades computes per-trade outcomes, accumulated realized position, splits, and buckets", () => {
  const order = (
    date: string,
    quantity: number,
    price: number,
    transactionKey: string,
  ): IntegrationOrder => ({
    integrationId: 1,
    integrationKind: "ibkr",
    account: "U1",
    ticker: "NVDA",
    currency: "USD",
    assetCategory: "STK",
    date: new Date(`${date}T15:00:00Z`),
    quantity,
    price,
    transactionKey,
  });

  // Partial sale + still-open portion: buy 10 @ 100, sell 4 @ 130, current price 150.
  const partial = analyzeTickerTrades(
    [
      order("2025-01-01", 10, 100, "b1"),
      order("2025-03-01", -4, 130, "s1"),
    ],
    { currency: "USD", rates: new Map([["USD", 1]]), currentUnitValue: 150, through: "2025-04-01" },
  );
  equal(partial.trades.length, 2);
  // Buy outcome = realized on 4 (+120) + unrealized on 6 (+300) = +420 (+42%).
  equal(partial.trades[0].side, "buy");
  equal(partial.trades[0].total, 1000);
  equal(partial.trades[0].pnl, 420);
  equal(partial.trades[0].returnPct, 42);
  // Sell outcome = 520 - 400 = +120 (+30%).
  equal(partial.trades[1].side, "sell");
  equal(partial.trades[1].total, 520);
  equal(partial.trades[1].pnl, 120);
  equal(partial.trades[1].returnPct, 30);
  equal(partial.realized?.shares, 4);
  equal(partial.realized?.averageBuyPrice, 100);
  equal(partial.realized?.averageSellPrice, 130);
  equal(partial.realized?.cost, 400);
  equal(partial.realized?.proceeds, 520);
  equal(partial.realized?.pnl, 120);
  equal(partial.realized?.returnPct, 30);

  // Split-adjusted fully closed position + excluded bucket lot.
  const splitClosed = analyzeTickerTrades(
    [
      order("2024-01-01", 1, 500, "excluded-buy"),
      order("2024-01-02", 1, 1000, "selected-buy"),
      order("2024-06-02", -10, 140, "sell-excluded"),
      order("2024-06-03", -6, 140, "sell-selected-1"),
      order("2024-06-04", -4, 150, "sell-selected-2"),
    ],
    {
      currency: "USD",
      rates: new Map([["USD", 1]]),
      splits: [{ date: "2024-06-01", ratio: 10 }],
      transactionBuckets: new Map([["excluded-buy", "Side"]]),
      currentUnitValue: null,
      through: "2024-07-01",
    },
  );
  // Excluded buy and its matching sell are omitted; selected buy and two sells remain.
  deepStrictEqual(splitClosed.trades.map((t) => `${t.date}:${t.side}`), [
    "2024-01-02:buy",
    "2024-06-03:sell",
    "2024-06-04:sell",
  ]);
  // Selected buy: 10 post-split shares @ 100 = $1000; sold 6@140 ($840) + 4@150 ($600) = $1440 -> +$440 (+44%).
  equal(splitClosed.trades[0].pnl, 440);
  equal(splitClosed.trades[0].returnPct, 44);
  equal(splitClosed.trades[1].pnl, 240);
  equal(splitClosed.trades[1].returnPct, 40);
  equal(splitClosed.trades[2].pnl, 200);
  equal(splitClosed.trades[2].returnPct, 50);
  equal(splitClosed.realized?.shares, 10);
  equal(splitClosed.realized?.cost, 1000);
  equal(splitClosed.realized?.proceeds, 1440);
  equal(splitClosed.realized?.pnl, 440);
  equal(splitClosed.realized?.returnPct, 44);
});

Deno.test("loadUserTickerContext includes sells and accumulated realized position for closed and partial holdings", async () => {
  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    const account = createIntegration({
      database: db,
      userId: 1,
      kind: "ibkr",
      credentials: { instanceUrl: "tcp://127.0.0.1:4003" },
    }).data!;
    const buy: IntegrationOrder = {
      integrationId: account.id,
      integrationKind: "ibkr",
      account: "U1",
      ticker: "NVDA",
      currency: "USD",
      assetCategory: "STK",
      date: new Date("2025-01-02T15:00:00Z"),
      quantity: 10,
      price: 100,
    };
    const sell: IntegrationOrder = {
      integrationId: account.id,
      integrationKind: "ibkr",
      account: "U1",
      ticker: "NVDA",
      currency: "USD",
      assetCategory: "STK",
      date: new Date("2025-02-02T15:00:00Z"),
      quantity: -10,
      price: 125,
    };
    const view: typeof fetchPortfolioView = (db, id, bucket, options) => fetchPortfolioView(db, id, bucket, options, {
      portfolio: async () => [],
      orders: async () => [buy, sell],
      history: async () => [buy, sell],
    });
    const ctx = await loadUserTickerContext(db, 1, "NVDA", {
      view,
      request: () => Promise.resolve(Response.json({ rates: {} })),
      chart: loadAllTimeDataset,
      rsuQuotes: fetchIntegratedIbkrStockQuotes,
    });
    equal(ctx?.position, null);
    deepStrictEqual(ctx?.trades.map((t) => ({ side: t.side, total: t.total, pnl: t.pnl, returnPct: t.returnPct })), [
      { side: "buy", total: 1000, pnl: 250, returnPct: 25 },
      { side: "sell", total: 1250, pnl: 250, returnPct: 25 },
    ]);
    equal(ctx?.realized?.shares, 10);
    equal(ctx?.realized?.cost, 1000);
    equal(ctx?.realized?.proceeds, 1250);
    equal(ctx?.realized?.pnl, 250);
    equal(ctx?.realized?.returnPct, 25);

    const dripAnalysis = analyzeTickerTrades(
      [
        { ...buy, reinvestment: true, quantity: 0.05, price: 200 },
      ],
      { currency: "USD", rates: new Map([["USD", 1]]), currentUnitValue: 220, through: "2025-03-01" },
    );
    deepStrictEqual(
      dripAnalysis.trades.map((t) => ({ side: t.side, total: t.total, pnl: t.pnl, returnPct: t.returnPct })),
      [{ side: "dividend", total: 10, pnl: 1, returnPct: 10 }],
    );
  } finally {
    db.close();
  }
});

Deno.test("web holdings table sorts by total P&L high-to-low by default and toggles columns htl/lth", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };

  equal(source.includes('holdings: { key: "pnl", dir: "desc" }'), true);

  const helpers = new Function(
    "state",
    "holdingTitle",
    "escapeHtml",
    "SORT_ARROW",
    "signClass",
    "formatSignedMoney",
    "formatSignedPct",
    `${slice("function parsePeriodMonths(", "function renderPortfolioSubView(")}
     return { parsePeriodMonths, sortTableRows, toggleTableSort, renderDeltaCell, HOLDINGS_COLUMNS };`,
  );

  const state = {
    tableUnit: "value",
    tableSorts: {
      holdings: { key: "pnl", dir: "desc" },
    },
  };
  const { parsePeriodMonths, sortTableRows, toggleTableSort, renderDeltaCell, HOLDINGS_COLUMNS } = helpers(
    state,
    (h: { label?: string | null; displayTicker?: string; ticker: string }) => h.label || h.displayTicker || h.ticker,
    (value: string) => value,
    "",
    (v: number | null) => (v == null ? "" : v > 0 ? "pos" : v < 0 ? "neg" : ""),
    (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`),
    (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`),
  );

  equal(parsePeriodMonths("1 year 1.8 month"), 13.8);
  equal(parsePeriodMonths("7.4 month"), 7.4);
  equal(parsePeriodMonths(null), null);

  const rows = [
    { ticker: "VUAA", displayTicker: "VUAA", label: "S&P 500", value: 12238, pnl: 446, returnPct: 3.78, dailyPnl: 271.95, dailyPct: 2.27, period: "1 year 1.8 month", openedAt: "2025-10-20" },
    { ticker: "SPYL", displayTicker: "SPYL", label: "S&P 500", value: 11612, pnl: -611.37, returnPct: -5, dailyPnl: 261.17, dailyPct: 2.3, period: "7.4 month", openedAt: "2026-05-05" },
    { ticker: "SMH", displayTicker: "SMH", label: "AI ETF", value: 5834, pnl: 60.82, returnPct: 12.5, dailyPnl: 336.62, dailyPct: 6.12, period: "6.3 month", openedAt: "2026-06-08" },
    { ticker: "GOOGL", displayTicker: "GOOGL", label: "Alphabet", value: 1025, pnl: null, returnPct: null, dailyPnl: -12.4, dailyPct: -1.19, period: null, openedAt: null },
  ];

  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["VUAA", "SMH", "SPYL", "GOOGL"],
  );
  equal(
    renderDeltaCell(60.82, 12.5, true),
    '<td class="num pos"><strong>+$60.82</strong><span class="cell-sub">+12.50%</span></td>',
  );

  state.tableUnit = "pct";
  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["SMH", "VUAA", "SPYL", "GOOGL"],
  );
  equal(
    renderDeltaCell(60.82, 12.5, true),
    '<td class="num pos"><strong>+12.50%</strong><span class="cell-sub">+$60.82</span></td>',
  );
  state.tableUnit = "value";

  toggleTableSort("holdings", "pnl", HOLDINGS_COLUMNS);
  deepStrictEqual(state.tableSorts.holdings, { key: "pnl", dir: "asc" });
  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["SPYL", "SMH", "VUAA", "GOOGL"],
  );

  toggleTableSort("holdings", "held", HOLDINGS_COLUMNS);
  deepStrictEqual(state.tableSorts.holdings, { key: "held", dir: "desc" });
  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["VUAA", "SPYL", "SMH", "GOOGL"],
  );

  toggleTableSort("holdings", "held", HOLDINGS_COLUMNS);
  deepStrictEqual(state.tableSorts.holdings, { key: "held", dir: "asc" });
  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["SMH", "SPYL", "VUAA", "GOOGL"],
  );

  toggleTableSort("holdings", "ticker", HOLDINGS_COLUMNS);
  deepStrictEqual(state.tableSorts.holdings, { key: "ticker", dir: "asc" });
  deepStrictEqual(
    sortTableRows(rows, state.tableSorts.holdings, HOLDINGS_COLUMNS).map((r: { ticker: string }) => r.ticker),
    ["SMH", "GOOGL", "SPYL", "VUAA"],
  );
});

Deno.test("chart hover updates only the tooltip while keeping top header prices fixed to current", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };

  type StubEl = {
    textContent: string;
    innerHTML: string;
    className: string;
    disabled: boolean;
    offsetWidth: number;
    offsetHeight: number;
    style: Record<string, string>;
    dataset: Record<string, string>;
    classes: Set<string>;
    classList: {
      add: (...names: string[]) => void;
      remove: (...names: string[]) => void;
      toggle: (name: string, force?: boolean) => void;
      contains: (name: string) => boolean;
    };
    querySelector: () => null;
    addEventListener: () => void;
  };
  const makeEl = (): StubEl => {
    const classes = new Set<string>();
    return {
      textContent: "",
      innerHTML: "",
      className: "",
      disabled: false,
      offsetWidth: 160,
      offsetHeight: 80,
      style: {},
      dataset: {},
      classes,
      classList: {
        add: (...names: string[]) => {
          for (const name of names) classes.add(name);
        },
        remove: (...names: string[]) => {
          for (const name of names) classes.delete(name);
        },
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
      querySelector: () => null,
      addEventListener: () => {},
    };
  };
  const elements = new Map<string, StubEl>();
  const $ = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = makeEl();
      elements.set(id, el);
    }
    return el;
  };
  const pctBtn = makeEl();
  const captured: Record<string, { previousClose?: number | null; onHover: (info: unknown) => void }> = {};
  const state = {
    currency: "USD",
    mainView: "ticker",
    activeSymbol: "AAPL",
    personalSection: "worth",
    personalRange: "max",
    personalUnit: "value",
    personalShowKp: true,
    personalShowBuys: true,
    personalShowSells: true,
    personalChartHandle: null,
    personalData: {
      currency: "USD",
      refreshing: false,
      hasBenchmark: true,
      benchmarkLabel: "S&P 500",
      points: [
        { date: "2026-01-02", value: 1000, returnPct: 0, benchmarkValue: 1000, benchmarkReturnPct: 0 },
        { date: "2026-01-05", value: 1120, returnPct: 12, benchmarkValue: 1050, benchmarkReturnPct: 5 },
      ],
      purchaseDates: [],
      saleDates: [],
      notes: [],
    },
    overview: { summary: { contributedCapital: 1000 } },
    tickerData: {
      symbol: "AAPL",
      name: "Apple Inc.",
      exchange: "NASDAQ",
      instrumentType: "EQUITY",
      currency: "USD",
      range: "1d",
      intraday: true,
      previousClose: 220,
      price: 230.5,
      change: 10.5,
      changePct: 4.77,
      regularPrice: 230.5,
      regularChange: 10.5,
      regularChangePct: 4.77,
      sessionChange: { session: "regular", open: 225.0, price: 230.5, change: 5.5, changePct: 2.44 } as
        | { session: string; open: number; price: number; change: number; changePct: number }
        | null,
      extended: null as { session: string; price: number; change: number; changePct: number } | null,
      marketStatus: { state: "REGULAR", label: "Open" },
      stats: { fiftyTwoWeekLow: 180, fiftyTwoWeekHigh: 250 },
      bars: [
        { time: Date.parse("2026-01-02"), date: "2026-01-02", open: 200, high: 205, low: 198, close: 202, volume: 1000, session: "regular" },
        { time: Date.parse("2026-01-05"), date: "2026-01-05", open: 225, high: 232, low: 224, close: 230.5, volume: 1200, session: "regular" },
      ],
      dividends: [],
      splits: [],
    },
    tickerContext: { trades: [], currency: "USD" },
    tickerEarningsSymbol: "AAPL",
    tickerEarnings: null,
    earningsCache: new Map(),
    tickerShowKp: true,
    tickerShowExt: true,
    tickerShowTrades: true,
    tickerChartHandle: null,
  };

  const { renderPersonalChart, renderTickerView } = new Function(
    "$",
    "document",
    "window",
    "state",
    "isNumber",
    "escapeHtml",
    "signClass",
    "formatPrice",
    "formatMoney",
    "formatSignedMoney",
    "formatCompactMoney",
    "formatSignedPct",
    "formatVolume",
    "formatLocalDateTime",
    "formatEps",
    "filterPersonalPointsByRange",
    "rebasePersonalPoints",
    "renderPersonalAlert",
    "isChartWarningNote",
    "renderNoticeLines",
    "renderTickerIdentity",
    "watchedSymbols",
    "renderCompareButton",
    "renderMarketStatus",
    "summarizeBarTrades",
    "renderPositionCard",
    "loadTickerEarnings",
    "renderTickerHoldings",
    "DERIVATIVE_TYPES",
    "OCC_PATTERN",
    "LOCAL_TZ",
    `${slice("function setHero(", "const POSITION_PERF_TTL_MS =")}
     ${slice("function currencyTotalSummary(", "function snapshotSymbols(")}
     ${slice("function renderTickerView(", "function summarizeBarTrades(")}
     return { renderPersonalChart, renderTickerView };`,
  )(
    $,
    { querySelector: () => pctBtn, querySelectorAll: () => [] },
    {
      EyriCharts: {
        createPersonalChart: (_canvas: unknown, cfg: { onHover: (info: unknown) => void }) => {
          captured.personal = cfg;
          return { update: () => {}, destroy: () => {} };
        },
        createTickerChart: (_canvas: unknown, cfg: { previousClose?: number | null; onHover: (info: unknown) => void }) => {
          captured.ticker = cfg;
          return { update: (next: { previousClose?: number | null; onHover: (info: unknown) => void }) => { captured.ticker = next; }, destroy: () => {} };
        },
      },
    },
    state,
    (v: unknown): v is number => typeof v === "number" && Number.isFinite(v),
    (s: string) => String(s),
    (v: number | null) => (v == null ? "" : v > 0 ? "pos" : v < 0 ? "neg" : ""),
    (v: number | null) => (v == null ? "—" : v.toFixed(2)),
    (v: number | null) => (v == null ? "—" : `$${v.toFixed(2)}`),
    (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`),
    (v: number | null) => (v == null ? "—" : `$${v.toFixed(0)}`),
    (v: number | null) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`),
    (v: number) => String(v),
    (t: number) => String(t),
    (v: number) => v.toFixed(2),
    (pts: unknown[]) => pts,
    (pts: unknown[]) => pts,
    () => {},
    () => false,
    () => {},
    () => "Apple Inc. · NASDAQ",
    () => [],
    () => {},
    () => {},
    () => [],
    () => {},
    () => {},
    () => {},
    new Set(["OPTION", "FUTURE", "WARRANT"]),
    /^([A-Z]+)\d{6}[CP]\d{8}$/,
    "UTC",
  );

  renderTickerView();
  equal($("ticker-price").textContent, "230.50");
  equal($("ticker-change-badge").textContent, "+10.50 (+4.77%)");
  equal($("ticker-extended-pill").className, "hero-extended regular");
  equal($("ticker-extended-pill").innerHTML.includes("Regular"), true);
  equal($("ticker-extended-pill").innerHTML.includes("+5.50 (+2.44%)"), true);
  equal(captured.ticker.previousClose, 220);

  captured.ticker.onHover({ bar: state.tickerData.bars[0], x: 40, y: 50, width: 400, height: 200 });
  equal($("ticker-price").textContent, "230.50");
  equal($("ticker-change-badge").textContent, "+10.50 (+4.77%)");
  equal($("ticker-chart-tooltip").classList.contains("hidden"), false);
  equal($("ticker-chart-tooltip").innerHTML.includes("202.00"), true);

  captured.ticker.onHover(null);
  equal($("ticker-price").textContent, "230.50");
  equal($("ticker-chart-tooltip").classList.contains("hidden"), true);

  state.tickerData.range = "5d";
  state.tickerData.price = 235.0;
  state.tickerData.change = 4.5;
  state.tickerData.changePct = 1.95;
  state.tickerData.marketStatus = { state: "PRE", label: "Pre-Market" };
  state.tickerData.sessionChange = { session: "pre", open: 233.0, price: 235.0, change: 2.0, changePct: 0.86 };
  renderTickerView();
  equal($("ticker-price").textContent, "235.00");
  equal($("ticker-change-badge").textContent, "+4.50 (+1.95%)");
  equal($("ticker-extended-pill").className, "hero-extended pre");
  equal($("ticker-extended-pill").innerHTML.includes("Pre-market"), true);
  equal($("ticker-extended-pill").innerHTML.includes("+2.00 (+0.86%)"), true);
  equal($("ticker-extended-pill").innerHTML.includes("235.00"), false);
  equal(captured.ticker.previousClose, null);

  renderPersonalChart();
  equal($("personal-hero-value").textContent, "$1120.00");
  equal($("personal-hero-date").textContent, "2026-01-02 – 2026-01-05");
  equal($("personal-bench-readout").innerHTML, 'S&P 500 $1050.00 <span class="hero-bench-diff pos">(+$70.00)</span>');

  captured.personal.onHover({ point: state.personalData.points[0], x: 40, y: 50, width: 400, height: 200 });
  equal($("personal-hero-value").textContent, "$1120.00");
  equal($("personal-hero-date").textContent, "2026-01-02 – 2026-01-05");
  equal($("personal-bench-readout").innerHTML, 'S&P 500 $1050.00 <span class="hero-bench-diff pos">(+$70.00)</span>');
  equal($("personal-chart-tooltip").classList.contains("hidden"), false);
  equal($("personal-chart-tooltip").innerHTML.includes("$1000.00"), true);
  equal($("personal-chart-tooltip").innerHTML.includes("Difference"), true);

  captured.personal.onHover(null);
  equal($("personal-hero-value").textContent, "$1120.00");
  equal($("personal-chart-tooltip").classList.contains("hidden"), true);
});

Deno.test("ticker title bar keeps market pulse on the same row and ellipsizes long names", async () => {
  const css = await Deno.readTextFile(new URL("./assets/styles.css", import.meta.url));
  const titleBarBlock = css.slice(css.indexOf(".ticker-title-bar {"), css.indexOf(".ticker-meta-line {"));
  equal(titleBarBlock.includes("flex-wrap: nowrap;"), true);
  equal(titleBarBlock.includes(".ticker-id { flex: 1 1 auto; min-width: 0; }"), true);
  equal(titleBarBlock.includes(".ticker-id .ticker-sym-line h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }"), true);
  equal(css.includes(".market-pulse { flex-shrink: 0; white-space: nowrap;"), true);

  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const from = source.indexOf("function renderTickerIdentity(");
  const to = source.indexOf("function updateMarketCountdown(", from);
  const elements = new Map<string, { textContent: string; title: string; classList: { toggle: () => void } }>();
  const $ = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = { textContent: "", title: "", classList: { toggle: () => {} } };
      elements.set(id, el);
    }
    return el;
  };
  const renderTickerIdentity = new Function(
    "$",
    "state",
    "labelForSymbol",
    "prettyName",
    "joinParts",
    `${source.slice(from, to)}\nreturn renderTickerIdentity;`,
  )(
    $,
    { activeSymbol: "CURE.L" },
    () => ({ ticker: "CURE", label: "Pharma ETF" }),
    (raw: string | null) => raw,
    (...parts: Array<string | null>) => parts.filter(Boolean).join(" · "),
  );
  const fullName = "VanEck Genomics and Healthcare Innovators UCITS ETF";
  renderTickerIdentity(fullName, "LSE", "CURE.L", false);
  equal($("ticker-symbol").textContent, fullName);
  equal($("ticker-symbol").title, fullName);
});

Deno.test("web chart treats excluded currency P/L as a warning and evicts stale sibling benchmarks", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (from: string, to: string) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    if (start < 0 || end < 0) throw new Error(`Missing block ${from}..${to}`);
    return source.slice(start, end);
  };
  const personalCache = new Map<string, { updatedAt?: string; marker?: string }>();
  const { isChartWarningNote, cachePersonalChart } = new Function(
    "state",
    `${slice("function isChartWarningNote(", "function renderNoticeLines(")}
     ${slice("function personalSeriesScope(", "async function loadPersonalChart(")}
     return { isChartWarningNote, cachePersonalChart };`,
  )({ personalCache });

  equal(isChartWarningNote("Currency P/L excluded: FX history service timed out. Retry."), true);
  equal(isChartWarningNote("Currency P/L excluded; conversion uses latest known rates."), true);
  equal(isChartWarningNote("Index hidden: Deposit dates are missing."), false);

  cachePersonalChart("kind=alltime&benchmark=momentum", { updatedAt: "2026-12-18T15:45:03.000Z", marker: "no-fx" });
  cachePersonalChart("kind=alltime&benchmark=sp500", { updatedAt: "2026-12-18T15:45:03.000Z", marker: "same-snapshot" });
  cachePersonalChart("kind=worth&benchmark=sp500", { updatedAt: "2026-12-18T15:40:00.000Z", marker: "other-kind" });
  equal(personalCache.size, 3);

  cachePersonalChart("kind=alltime&benchmark=sp500", { updatedAt: "2026-12-18T15:46:08.000Z", marker: "with-fx" });
  equal(personalCache.has("kind=alltime&benchmark=momentum"), false);
  equal(personalCache.get("kind=alltime&benchmark=sp500")?.marker, "with-fx");
  equal(personalCache.get("kind=worth&benchmark=sp500")?.marker, "other-kind");

  cachePersonalChart("kind=alltime&benchmark=momentum", {
    updatedAt: "2026-12-18T15:47:00.000Z",
    marker: "degraded",
    notes: ["Currency P/L excluded: FX history service timed out. Retry."],
  });
  equal(personalCache.has("kind=alltime&benchmark=momentum"), false);
  equal(personalCache.get("kind=alltime&benchmark=sp500")?.marker, "with-fx");
});

Deno.test("loadWebPersonalChart strips currency FX from both portfolio and benchmark P&L while keeping fx separate", async () => {
  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    createIntegration({
      database: db,
      userId: 1,
      kind: "ibkr",
      credentials: { instanceUrl: "http://127.0.0.1:5000" },
    });

    const fxRequest: typeof fetch = () => Promise.resolve(Response.json({ base: "USD", quote: "USD", rate: 1 }));
    const stubView = () =>
      Promise.resolve({
        positions: [{
          integrationId: 1,
          integrationKind: "ibkr" as const,
          account: "U1",
          ticker: "NVDA",
          currency: "USD",
          assetCategory: "STK",
          amount: 10,
          averageUnitPrice: 100,
          currentPrice: 95,
          totalInput: 1000,
          totalNow: 950,
          unrealizedPnl: -50,
          realizedPnl: 0,
          dailyPnl: 0,
          dailyPnlPercentage: 0,
          dailyPnlBaseline: 950,
          openedAt: new Date("2026-01-02T00:00:00Z"),
        }],
        orders: [],
        transactionBuckets: new Map<string, string>(),
        bucketName: null,
        accountPerformances: [],
      });

    const datasetLoader = (_db: Database, args: { kind?: string; filter?: string }) =>
      Promise.resolve({
        fundingReturnVersion: 6 as const,
        kind: (args.kind ?? "alltime") as "alltime" | "worth",
        userId: 1,
        label: "1",
        bucketName: null,
        purchaseDates: ["2026-01-02"],
        saleDates: [],
        notes: [],
        points: args.filter
          ? [
            { date: "2026-01-01", gain: 0, percentage: null, fx: null, capital: null },
            { date: "2026-01-02", gain: -50, percentage: null, fx: null, capital: null },
          ]
          : [
            { date: "2026-01-01", gain: 0, percentage: 0, fx: 0, capital: 0 },
            // Total P&L +250 = -50 investment + +300 FX on 1000 contributed capital.
            { date: "2026-01-02", gain: 250, percentage: 25, fx: 300, capital: 1000 },
          ],
        benchmarkIndex: "sp500" as const,
        benchmarkInputsReady: true,
        // Deposited foreign currency converted to $1,000 USD on 2026-01-02; CSPX grew +$100 in USD ($1,100 value),
        // while FX added +$300 so total benchmark gain with FX is +$400.
        benchmarkPurchases: [{ date: "2026-01-02", amountUsd: 1000, contributionUsd: 700, valuationCurrency: "CZK" }],
        benchmark: {
          label: "If S&P 500 (CSPX.L)",
          symbol: "CSPX.L",
          asOf: "2026-01-02",
          points: [
            { date: "2026-01-01", gain: 0, value: 0, percentage: 0, depositsUsd: 0, contributedCapitalUsd: 0 },
            { date: "2026-01-02", gain: 400, value: 1100, percentage: 40, depositsUsd: 700, contributedCapitalUsd: 1000 },
          ],
        },
      });

    const chart = await loadWebPersonalChart(db, 1, {
      kind: "alltime",
      benchmark: "sp500",
      request: fxRequest,
      viewLoader: stubView as never,
      datasetLoader: datasetLoader as never,
    });
    const last = chart.points.at(-1)!;
    equal(last.value, -50);
    equal(last.returnPct, -5);
    equal(last.fx, 300);
    equal(last.capital, 1000);
    equal(last.benchmarkValue, 100);
    equal(last.benchmarkReturnPct, 10);

    // Filtered views keep pure investment P&L in value and expose account FX separately.
    const stocksChart = await loadWebPersonalChart(db, 1, {
      kind: "alltime",
      filter: "stocks",
      benchmark: "sp500",
      request: fxRequest,
      viewLoader: stubView as never,
      datasetLoader: datasetLoader as never,
    });
    const lastStock = stocksChart.points.at(-1)!;
    equal(lastStock.value, -50);
    equal(lastStock.fx, 300);
    equal(lastStock.benchmarkValue, 100);
    equal(lastStock.benchmarkReturnPct, 10);
  } finally {
    db.close();
  }
});

Deno.test("personal chart hero and tooltip show benchmark difference plus separate Currency and Total", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const slice = (startMarker: string, endMarker: string) => {
    const from = source.indexOf(startMarker);
    const to = source.indexOf(endMarker, from);
    if (from < 0 || to < 0) throw new Error(`Missing marker: ${startMarker} -> ${endMarker}`);
    return source.slice(from, to);
  };

  type StubEl = {
    textContent: string;
    innerHTML: string;
    className: string;
    disabled: boolean;
    offsetWidth: number;
    offsetHeight: number;
    style: Record<string, string>;
    classes: Set<string>;
    classList: {
      add: (...names: string[]) => void;
      remove: (...names: string[]) => void;
      toggle: (name: string, force?: boolean) => void;
      contains: (name: string) => boolean;
    };
  };
  const makeEl = (): StubEl => {
    const classes = new Set<string>();
    return {
      textContent: "",
      innerHTML: "",
      className: "",
      disabled: false,
      offsetWidth: 180,
      offsetHeight: 110,
      style: {},
      classes,
      classList: {
        add: (...names: string[]) => names.forEach((name) => classes.add(name)),
        remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
    };
  };
  const elements = new Map<string, StubEl>();
  const $ = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = makeEl();
      elements.set(id, el);
    }
    return el;
  };
  const pctBtn = makeEl();
  let capturedPersonal: { onHover: (info: unknown) => void; points: Record<string, number | string | null>[] } | null = null;
  const state = {
    personalSection: "alltime",
    personalRange: "max",
    personalUnit: "value",
    personalShowKp: true,
    personalShowBuys: true,
    personalShowSells: true,
    personalChartHandle: null as { update: (cfg: typeof capturedPersonal) => void; destroy: () => void } | null,
    personalData: {
      currency: "USD",
      refreshing: false,
      hasBenchmark: true,
      benchmarkLabel: "If S&P 500 (CSPX.L)",
      points: [
        { date: "2025-10-21", value: 0, returnPct: 0, benchmarkValue: 0, benchmarkReturnPct: 0, fx: 0, capital: 0 },
        { date: "2026-12-22", value: -570.9, returnPct: -1.46, benchmarkValue: 379.57, benchmarkReturnPct: 0.97, fx: 3160.13, capital: 39171.41 },
      ],
      purchaseDates: [],
      saleDates: [],
      notes: [],
    },
    overview: { summary: { contributedCapital: 39171.41 } },
  };

  const { renderPersonalChart, rebasePersonalPoints } = new Function(
    "$",
    "document",
    "window",
    "state",
    "isNumber",
    "escapeHtml",
    "signClass",
    "formatMoney",
    "formatSignedMoney",
    "formatCompactMoney",
    "formatSignedPct",
    "renderPersonalAlert",
    "isChartWarningNote",
    `${slice("function setHero(", "const POSITION_PERF_TTL_MS =")}
     ${slice("function filterPersonalPointsByRange(", "function snapshotSymbols(")}
     return { renderPersonalChart, rebasePersonalPoints };`,
  )(
    $,
    { querySelector: () => pctBtn, querySelectorAll: () => [] },
    {
      EyriCharts: {
        createPersonalChart: (_canvas: unknown, cfg: typeof capturedPersonal) => {
          capturedPersonal = cfg;
          return { update: (next: typeof capturedPersonal) => { capturedPersonal = next; }, destroy: () => {} };
        },
      },
    },
    state,
    (v: unknown): v is number => typeof v === "number" && Number.isFinite(v),
    (s: string) => String(s),
    (v: number | null) => (v == null || Math.round(v * 100) === 0 ? "" : v > 0 ? "pos" : "neg"),
    (v: number | null) => (v == null ? "—" : `$${v.toFixed(2)}`),
    (v: number | null) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`),
    (v: number | null) => (v == null ? "—" : `$${(v / 1000).toFixed(1)}K`),
    (v: number | null) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`),
    () => {},
    () => false,
  );

  // USD mode with FX
  renderPersonalChart();
  equal($("personal-hero-value").textContent, "-$570.90");
  equal($("personal-hero-delta").textContent, "-1.46%");
  equal($("personal-hero-delta").className, "hero-delta neg");
  equal($("personal-hero-extra").textContent, "on $39.2K invested");
  equal(
    $("personal-bench-readout").innerHTML,
    'If S&P 500 (CSPX.L) +$379.57 <span class="hero-bench-diff neg">(-$950.47)</span>',
  );
  equal($("personal-hero-fx").classList.contains("hidden"), false);
  equal(
    $("personal-hero-fx").innerHTML,
    '<span>Currency <strong class="pos">+$3160.13</strong></span><span class="hero-sep" aria-hidden="true">·</span><span>Total <strong class="pos">+$2589.23 (+6.61%)</strong></span>',
  );

  capturedPersonal!.onHover({ point: capturedPersonal!.points[1], x: 100, y: 80, width: 400, height: 260 });
  const usdTip = $("personal-chart-tooltip").innerHTML;
  equal(usdTip.includes("P&amp;L</span><strong class=\"neg\">-$570.90</strong>"), true);
  equal(usdTip.includes("Return</span><strong class=\"neg\">-1.46%</strong>"), true);
  equal(usdTip.includes("If S&P 500 (CSPX.L)</span><strong style=\"color:var(--accent)\">+$379.57</strong>"), true);
  equal(usdTip.includes("Difference</span><strong class=\"neg\">-$950.47</strong>"), true);
  equal(usdTip.includes('<div class="tt-sep"></div>'), true);
  equal(usdTip.includes("Currency</span><strong class=\"pos\">+$3160.13</strong>"), true);
  equal(usdTip.includes("Total</span><strong class=\"pos\">+$2589.23 (+6.61%)</strong>"), true);

  // Percent mode with FX
  state.personalUnit = "pct";
  renderPersonalChart();
  equal($("personal-hero-value").textContent, "-1.46%");
  equal($("personal-hero-delta").textContent, "-$570.90");
  equal(
    $("personal-bench-readout").innerHTML,
    'If S&P 500 (CSPX.L) +0.97% <span class="hero-bench-diff neg">(-2.43%)</span>',
  );
  equal(
    $("personal-hero-fx").innerHTML,
    '<span>Currency <strong class="pos">+8.07% (+$3160.13)</strong></span><span class="hero-sep" aria-hidden="true">·</span><span>Total <strong class="pos">+6.61% (+$2589.23)</strong></span>',
  );
  capturedPersonal!.onHover({ point: capturedPersonal!.points[1], x: 100, y: 80, width: 400, height: 260 });
  const pctTip = $("personal-chart-tooltip").innerHTML;
  equal(pctTip.includes("Difference</span><strong class=\"neg\">-2.43%</strong>"), true);
  equal(pctTip.includes("Currency</span><strong class=\"pos\">+8.07%</strong>"), true);
  equal(pctTip.includes("Total</span><strong class=\"pos\">+6.61% (+$2589.23)</strong>"), true);

  // Without FX, the Currency/Total row and tooltip separator are hidden.
  state.personalUnit = "value";
  state.personalData.points[1].fx = 0;
  renderPersonalChart();
  equal($("personal-hero-fx").classList.contains("hidden"), true);
  capturedPersonal!.onHover({ point: capturedPersonal!.points[1], x: 100, y: 80, width: 400, height: 260 });
  equal($("personal-chart-tooltip").innerHTML.includes("Currency"), false);
  equal($("personal-chart-tooltip").innerHTML.includes("tt-sep"), false);

  // Rebase preserves total starting worth (capital + base.value + base.fx) as the basis.
  const rebased = rebasePersonalPoints([
    { date: "2026-06-01", value: -500, returnPct: -5, benchmarkValue: 100, benchmarkReturnPct: 1, fx: 2000, capital: 10000 },
    { date: "2026-07-01", value: -200, returnPct: -2, benchmarkValue: 250, benchmarkReturnPct: 2.5, fx: 2500, capital: 10000 },
  ]);
  equal(rebased[1].basis, 11500);
  equal(rebased[1].value, 300);
  equal(rebased[1].fx, 500);
  equal(rebased[1].benchmarkValue, 150);
  equal(Math.round(rebased[1].returnPct * 100) / 100, Math.round((300 / 11500) * 10000) / 100);
  equal(Math.round(rebased[1].benchmarkReturnPct * 100) / 100, Math.round((150 / 11500) * 10000) / 100);
});
