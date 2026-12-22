import { deepStrictEqual, equal, ok } from "node:assert/strict";
import type { IntegrationAccountPerformance, IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import type { PriceHistory } from "../market_data/history.ts";
import { benchmarkForKind } from "./benchmark_capital.ts";
import { buildChartBenchmark } from "./chart_benchmark.ts";
import { loadAllTimeDataset, switchChartBenchmarks } from "./alltime_chart.ts";
import { Database } from "@db/sqlite";

const near = (actual: number | null, expected: number) => ok(actual !== null && Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
const order = (ticker: string, quantity: number, price: number, day: number): IntegrationOrder => ({
  ticker, quantity, price, integrationId: 1, integrationKind: "ibkr", account: "A", assetCategory: "STK",
  currency: "USD", date: new Date(`2025-01-0${day}`), commission: { currency: "USD", amount: 0 },
});
const account = (deposit = 10): IntegrationAccountPerformance => ({ integrationId: 1, currency: "USD", totalValue: 100,
  pnl: 100 - deposit, deposits: deposit, withdrawals: 0, netContributions: deposit, cash: 0, ledgerCash: { USD: 0 },
  fundingHistory: [{ date: "2025-01-01", amount: deposit }], cashHistory: [{ date: "2025-01-01", amount: deposit, currency: "USD", type: "Deposit" }],
  openedAt: new Date("2025-01-01"), historyThrough: new Date("2025-01-03"), positionValue: 100, investmentValue: 100, reportedComponents: [{ currency: "USD", cost: 100, pnl: 0 }] });

Deno.test("charts and frozen index switching use the original top-up currency rather than the broker base", async () => {
  const db = new Database(":memory:");
  const funded = { ...account(50000), currency: "CZK", totalValue: 60000,
    fundingHistory: [{ date: "2025-01-01", amount: 50000 }],
    cashHistory: [{ date: "2025-01-01", currency: "USD", amount: 1000, type: "Deposit" }] };
  const stock = { integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "STOCK", assetCategory: "STK",
    currency: "USD", amount: 1, averageUnitPrice: 1000, currentPrice: 1000, totalInput: 1000, totalNow: 1000,
    unrealizedPnl: 0, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0, dailyPnlBaseline: 1000,
    openedAt: new Date("2025-01-01") };
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve({ symbol, currency: "USD", splits: [], instrumentType: symbol === "STOCK" ? "EQUITY" : "ETF",
      bars: ["2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03"].map(date => ({ date,
        close: symbol === "STOCK" ? 1000 : symbol === "IUMO.L" && date === "2025-01-03" ? 105 : 100 })) }),
  };
  const request: typeof fetch = url => Promise.resolve(Response.json(new URL(String(url)).pathname === "/v2/rates"
    ? ["2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03"].map(date => ({ date, base: "USD", quote: "CZK", rate: date < "2025-01-02" ? 50 : 60 }))
    : { base: "USD", quote: "CZK", rate: 60 }));
  try {
    const dataset = await loadAllTimeDataset(db, { positions: [stock], orders: [order("STOCK", 1, 1000, 1)],
      transactionBuckets: new Map(), bucketName: null, accountPerformances: [funded], kind: "alltime", now: new Date("2025-01-03") },
      1, "Test", cache as never, request);
    near(dataset.points.at(-1)!.gain, 0);
    near(dataset.benchmarkPurchases![0].amountUsd, 1000);
    near(dataset.benchmarkFundingBasis!.at(-1)!.deposits, 1000);
    near(dataset.benchmark!.points.at(-1)!.gain, 0);
    const [switched] = await switchChartBenchmarks(db, JSON.parse(JSON.stringify([dataset])), "momentum", cache);
    near(switched.benchmark!.points.at(-1)!.gain, 50);
    near(switched.benchmark!.points.at(-1)!.percentage, 5);
    near(switched.points.at(-1)!.gain, 0);
  } finally { db.close(); }
});
const history: PriceHistory = { symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [], bars: [
  { date: "2024-12-31", close: 10 }, { date: "2025-01-01", close: 10 }, { date: "2025-01-02", close: 11 }, { date: "2025-01-03", close: 12 },
] };

Deno.test("perf and alltime show the index for multiple accounts with Freedom24 funding labels and withdrawals", async () => {
  const db = new Database(":memory:");
  const stock: IntegrationPortfolioPosition = {
    integrationId: 1, integrationKind: "f24", account: "A", ticker: "STOCK", assetCategory: "STK",
    currency: "USD", amount: 1, averageUnitPrice: 10, currentPrice: 12, totalInput: 10, totalNow: 12,
    unrealizedPnl: 2, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0, dailyPnlBaseline: 12,
    openedAt: new Date("2025-01-01"),
  };
  const accounts = ["intercompany", "internal_holding", "Deposit"].map((type, i) => ({
    ...account(100), integrationId: i + 1,
    // Legacy snapshots must not resurrect the old rejection either.
    fundingIncludesTransfers: i < 2,
    cashHistory: [{ date: "2025-01-01", currency: "USD", amount: 100, type }],
  }));
  accounts[1].withdrawals = 33;
  accounts[1].fundingHistory!.push({ date: "2025-01-02", amount: -33 });
  accounts[1].cashHistory.push({ date: "2025-01-02", currency: "USD", amount: -33, type: "bank" });
  const orders = [{ ...order("STOCK", 1, 10, 1), integrationKind: "f24" as const }];
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve({ ...history, symbol,
      instrumentType: symbol === "STOCK" ? "EQUITY" : "ETF" }),
  };
  const originalFunding = structuredClone(accounts.map(a => a.fundingHistory));
  try {
    for (const kind of ["perf", "alltime"] as const) {
      const dataset = await loadAllTimeDataset(db, { positions: [stock], orders, kind,
        accountPerformances: accounts, benchmarkSource: { positions: [stock], orders, accountPerformances: accounts },
        transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-03") }, 1, "Person", cache as never);
      ok(dataset.benchmark, dataset.notes?.join(" "));
      deepStrictEqual(dataset.notes, []);
      deepStrictEqual(dataset.benchmarkPurchases, [
        { date: "2025-01-01", amountUsd: 100 },
        { date: "2025-01-01", amountUsd: 100 },
        { date: "2025-01-02", amountUsd: -33 },
        { date: "2025-01-01", amountUsd: 100 },
      ]);
      near(dataset.benchmark.points.at(-1)!.gain, kind === "perf" ? 54 : 57);
      near(dataset.benchmark.points.at(-1)!.percentage, kind === "perf" ? 20 : 19);
      near(dataset.points.at(-1)!.percentage!, kind === "perf" ? 20 : 2 / 300 * 100);
      const [switched] = await switchChartBenchmarks(db, JSON.parse(JSON.stringify([dataset])), "momentum", cache);
      equal(switched.benchmark!.symbol, "IUMO.L");
      near(switched.benchmark!.points.at(-1)!.gain, dataset.benchmark.points.at(-1)!.gain);
    }
    deepStrictEqual(accounts.map(a => a.fundingHistory), originalFunding);
  } finally { db.close(); }
});

Deno.test("all report kinds display the same virtual portfolio using their own metric", () => {
  const benchmark = buildChartBenchmark(history, [{ date: "2025-01-01", amountUsd: 10, contributionUsd: 8, valuationCurrency: "CZK" }],
    "2025-01-01", "2025-01-03", "sp500", { CZK: [{ date: "2024-12-31", factor: 1 }, { date: "2025-01-03", factor: 1 }] });
  near(benchmarkForKind(benchmark, "perf").points.at(-1)!.gain, 2);
  near(benchmarkForKind(benchmark, "alltime").points.at(-1)!.gain, 4);
  near(benchmarkForKind(benchmark, "worth").points.at(-1)!.gain, 12);
});

Deno.test("received stock enters both portfolios on its receipt date and remains stock when the index changes", async () => {
  const db = new Database(":memory:");
  const gift = { ...order("IBKR", 1, 0, 2), receipt: "gift" as const, transactionKey: "gift:1" };
  const orders = [order("FIRST", 1, 100, 1), gift, order("IBKR", -.5, 30, 3)];
  const holding = (ticker: string, amount: number, cost: number, price: number): IntegrationPortfolioPosition => ({
    integrationId: 1, integrationKind: "ibkr", account: "A", ticker, currency: "USD", assetCategory: "STK", amount,
    averageUnitPrice: cost / amount, currentPrice: price, totalInput: cost, totalNow: amount * price, unrealizedPnl: amount * price - cost,
    realizedPnl: 0, dailyPnl: 0, dailyPnlBaseline: 0, dailyPnlPercentage: 0, openedAt: new Date("2025-01-01"),
  });
  const positions = [holding("FIRST", 1, 100, 100), holding("IBKR", .5, 0, 30)];
  const a = { ...account(100), totalValue: 130, pnl: 30, cash: 15, ledgerCash: { USD: 15 }, positionValue: 115, investmentValue: 115,
    reportedComponents: [{ currency: "USD", cost: 100, pnl: 30 }] };
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve({ ...history, symbol,
      instrumentType: symbol === "CSPX.L" || symbol === "IUMO.L" ? "ETF" : "EQUITY",
      bars: history.bars.map(bar => ({ ...bar, close: symbol === "FIRST" ? 100 : symbol === "IBKR"
        ? bar.date < "2025-01-02" ? 10 : bar.date === "2025-01-02" ? 20 : 30
        : symbol === "IUMO.L" ? bar.close * 10 - 90 : bar.close * 10 })),
    }),
  };
  try {
    for (const kind of ["alltime", "worth", "perf"] as const) {
      const dataset = await loadAllTimeDataset(db, { positions, orders, kind, accountPerformances: [a],
        benchmarkSource: { positions, orders, accountPerformances: [a] }, transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-03") }, 1, "Person", cache as never);
      ok(dataset.benchmark);
      deepStrictEqual(dataset.benchmarkPurchases, [{ date: "2025-01-01", amountUsd: 100 }]);
      equal(dataset.benchmarkGifts!.find(point => point.date === "2025-01-01")!.valueUsd, 0);
      equal(dataset.benchmarkGifts!.find(point => point.date === "2025-01-02")!.valueUsd, 20);
      equal(dataset.benchmarkGifts!.at(-1)!.valueUsd, 30);
      near(dataset.benchmark.points.at(-1)!.gain, kind === "worth" ? 150 : 50);
      near(dataset.points.at(-1)!.gain, kind === "worth" ? 115 : kind === "perf" ? 15 : 30);
      // Persisted sessions retain the same gifted stock even after the actual
      // portfolio sold half of it. Index changes fetch only the new ETF.
      const calls: string[] = [];
      const [changed] = await switchChartBenchmarks(db, JSON.parse(JSON.stringify([dataset])), "momentum", {
        get: symbol => { calls.push(symbol); return cache.get(symbol); },
      });
      deepStrictEqual(calls, ["IUMO.L"]);
      deepStrictEqual(changed.benchmarkGifts, dataset.benchmarkGifts);
      near(changed.benchmark!.points.at(-1)!.gain, kind === "worth" ? 330 : 230);
      const [restored] = await switchChartBenchmarks(db, [changed], "sp500", { get: () => { throw new Error("Frozen index refetched"); } });
      deepStrictEqual(restored.benchmark, dataset.benchmark);
      const clipped = { ...dataset, points: dataset.points.slice(-1), benchmark: { ...dataset.benchmark, points: dataset.benchmark.points.slice(-1) } };
      const [clippedSwitch] = await switchChartBenchmarks(db, [clipped], "momentum", cache);
      near(clippedSwitch.benchmark!.points[0].gain, kind === "worth" ? 330 : 230);
      deepStrictEqual(a.fundingHistory, [{ date: "2025-01-01", amount: 100 }]);
    }
  } finally { db.close(); }
});

Deno.test("every chart mode and asset filter invests all top-ups immediately, including idle cash, and freezes capital for index switching", async () => {
  const db = new Database(":memory:");
  const orders = [order("FIRST", 1, 10, 1), order("FIRST", -1, 100, 2), order("SECOND", 1, 100, 3)];
  const a = account(1000);
  a.cash = 1000; a.ledgerCash = { USD: 1000 }; a.totalValue = 1100; a.deposits = 1010;
  a.netContributions = 1010; a.pnl = 90;
  a.fundingHistory!.push({ date: "2025-01-02", amount: 10 });
  a.cashHistory!.push({ date: "2025-01-02", amount: 10, currency: "USD", type: "Deposit" });
  const positions = [{ integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "SECOND", assetCategory: "STK", currency: "USD", amount: 1,
    averageUnitPrice: 100, totalInput: 100, currentPrice: 100, totalNow: 100, unrealizedPnl: 0, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0,
    dailyPnlBaseline: 100, openedAt: new Date("2025-01-03") }];
  const benchmarkSource = { orders, accountPerformances: [a] };
  const cache = { resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve(symbol === "CSPX.L" || symbol === "IUMO.L" ? { ...history, symbol } : { ...history, symbol, instrumentType: "EQUITY", bars: history.bars.map(bar => ({ ...bar, close: symbol === "FIRST" && bar.date < "2025-01-02" ? 10 : 100 })) }) };
  try {
    for (const topup of [10, 1000]) {
      a.fundingHistory![0].amount = topup;
      a.cashHistory![0].amount = topup;
      a.deposits = a.netContributions = topup + 10;
      a.cash = a.ledgerCash!.USD = topup;
      a.totalValue = 100 + topup;
    for (const kind of ["perf", "alltime", "worth"] as const) {
      for (const filter of [null, "stocks", "options"] as const) {
        const dataset = await loadAllTimeDataset(db, { positions, orders, kind, filter, accountPerformances: filter ? [] : [a], benchmarkSource,
          transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-03") }, 1, "Person", cache as never);
        ok(dataset.benchmark);
        deepStrictEqual(dataset.benchmarkPurchases, [{ date: "2025-01-01", amountUsd: topup }, { date: "2025-01-02", amountUsd: 10 }]);
        const value = (topup / 10 + 10 / 11) * 12;
        near(dataset.benchmark.points.at(-1)!.gain, kind === "worth" ? value : value - topup - 10);
        const saved = JSON.parse(JSON.stringify(dataset));
        const [switched] = await switchChartBenchmarks(db, [saved], "momentum", cache);
        near(switched.benchmark!.points.at(-1)!.gain, dataset.benchmark.points.at(-1)!.gain);
        equal(switched.benchmark!.symbol, "IUMO.L");
        deepStrictEqual(switched.points, dataset.points);
      }
    }
    }
  } finally { db.close(); }
});

Deno.test("perf benchmarks assume today's gross buys are new cash and replace them with statement funding next day", async () => {
  const db = new Database(":memory:");
  const orders = [order("FIRST", 1, 10, 1), order("FIRST", -1, 100, 3), order("SECOND", 1, 100, 3)];
  const a = account();
  a.historyThrough = new Date("2025-01-02");
  const positions = [{ integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "SECOND", assetCategory: "STK", currency: "USD", amount: 1,
    averageUnitPrice: 100, totalInput: 100, currentPrice: 100, totalNow: 100, unrealizedPnl: 0, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0,
    dailyPnlBaseline: 100, openedAt: new Date("2025-01-03") }];
  // A purchase outside the asset filter still funds the portfolio-wide index;
  // sells and FX executions must not cancel or create provisional funding.
  const extra = { ...order("EXTRA", 1, 50, 3), commission: { currency: "USD", amount: -1 } };
  const sourceOrders = [...orders, extra, order("EUR.USD", 100, 1, 3)];
  const cache = { resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve(symbol === "CSPX.L" || symbol === "IUMO.L" ? { ...history, symbol } : {
      ...history, symbol, instrumentType: "EQUITY", bars: history.bars.map(bar => ({ ...bar, close: symbol === "FIRST" && bar.date < "2025-01-03" ? 10 : 100 })),
    }) };
  try {
    const args = { positions, orders, kind: "perf" as const, accountPerformances: [a], benchmarkSource: { orders: sourceOrders, accountPerformances: [a] },
      transactionBuckets: new Map<string, string>(), bucketName: null, now: new Date("2025-01-03") };
    const dataset = await loadAllTimeDataset(db, args, 1, "Person", cache as never);
    ok(dataset.benchmark);
    deepStrictEqual(dataset.benchmarkPurchases, [
      { date: "2025-01-01", amountUsd: 10 }, { date: "2025-01-03", amountUsd: 100 }, { date: "2025-01-03", amountUsd: 51 },
    ]);
    near(dataset.benchmark.points.at(-1)!.gain, 2);
    near(dataset.benchmark.points.at(-1)!.percentage, 2 / 161 * 100);
    deepStrictEqual(dataset.notes, []);
    deepStrictEqual(a.fundingHistory, [{ date: "2025-01-01", amount: 10 }]);
    const [switched] = await switchChartBenchmarks(db, JSON.parse(JSON.stringify([dataset])), "momentum", cache);
    deepStrictEqual(switched.benchmarkPurchases, dataset.benchmarkPurchases);
    near(switched.benchmark!.points.at(-1)!.percentage, dataset.benchmark.points.at(-1)!.percentage);

    // Foreign buys and commission currencies outside the asset filter still
    // use their native costs and preserve the account-base valuation for toggles.
    a.currency = "CZK";
    extra.currency = "EUR";
    extra.commission = { currency: "GBP", amount: -1 };
    const quotes: Record<string, number> = { CZK: 2, EUR: .5, GBP: .25 };
    const request = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/rates")) return Response.json(
        url.searchParams.get("quotes")!.toUpperCase().split(",").flatMap(quote =>
          ["2024-12-31", "2025-01-03"].map(date => ({ date, base: "USD", quote, rate: quotes[quote] }))),
      );
      const quote = url.pathname.split("/").at(-1)!.toUpperCase();
      return Response.json({ base: "USD", quote, rate: quotes[quote] });
    }) as typeof fetch;
    const foreign = await loadAllTimeDataset(db, args, 1, "Person", cache as never, request);
    deepStrictEqual(foreign.benchmarkPurchases?.slice(-2), [
      { date: "2025-01-03", amountUsd: 100, contributionUsd: 100, valuationCurrency: "CZK" },
      { date: "2025-01-03", amountUsd: 104, contributionUsd: 104, valuationCurrency: "CZK" },
    ]);
    const [foreignSwitched] = await switchChartBenchmarks(db, JSON.parse(JSON.stringify([foreign])), "momentum", cache);
    near(foreignSwitched.benchmark!.points.at(-1)!.gain, foreign.benchmark!.points.at(-1)!.gain);
    a.currency = "USD";
    extra.currency = "USD";
    extra.commission = { currency: "USD", amount: -1 };

    // The next statement confirms reinvestment: no additional deposit occurred.
    a.historyThrough = new Date("2025-01-03");
    const recovered = await loadAllTimeDataset(db, { ...args, now: new Date("2025-01-04") }, 1, "Person", cache as never);
    deepStrictEqual(recovered.benchmarkPurchases, [{ date: "2025-01-01", amountUsd: 10 }]);
    near(recovered.benchmark!.points.at(-1)!.percentage, 20);
    equal(recovered.notes?.length, 0);

    // Even a same-day statement must prevent double counting purchases.
    const covered = await loadAllTimeDataset(db, args, 1, "Person", cache as never);
    deepStrictEqual(covered.benchmarkPurchases, recovered.benchmarkPurchases);
  } finally { db.close(); }
});

Deno.test("benchmarkFundingBasis resolves native prefix currencies even when full-history funding falls back to account currency", async () => {
  const db = new Database(":memory:");
  // Day 1 has matched EUR cashHistory + CZK fundingHistory; Day 2 adds a second CZK funding
  // entry without a matching cashHistory row, so full-history nativeFundingFlows falls back to CZK
  // while Day 1's dated prefix still emits EUR top-ups.
  const funded: IntegrationAccountPerformance = {
    ...account(50000),
    currency: "CZK",
    deposits: 50000,
    totalValue: 50000,
    fundingHistory: [
      { date: "2025-01-01", amount: 25000 },
      { date: "2025-01-02", amount: 25000 },
    ],
    cashHistory: [
      { date: "2025-01-01", currency: "EUR", amount: 1000, type: "Deposit" },
    ],
  };
  const stock: IntegrationPortfolioPosition = {
    integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "STOCK", assetCategory: "STK",
    currency: "USD", amount: 1, averageUnitPrice: 1000, currentPrice: 1000, totalInput: 1000, totalNow: 1000,
    unrealizedPnl: 0, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0, dailyPnlBaseline: 1000,
    openedAt: new Date("2025-01-01"),
  };
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve({
      symbol, currency: "USD", splits: [], instrumentType: symbol === "STOCK" ? "EQUITY" : "ETF",
      bars: ["2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03"].map((date) => ({ date, close: 100 })),
    }),
  };
  const request: typeof fetch = (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/v2/rates") {
      return Promise.resolve(Response.json(
        ["2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03"].flatMap((date) => [
          { date, base: "USD", quote: "CZK", rate: 25 },
          { date, base: "USD", quote: "EUR", rate: 1 },
        ]),
      ));
    }
    const quote = parsed.pathname.split("/").at(-1)!.toUpperCase();
    return Promise.resolve(Response.json({ base: "USD", quote, rate: quote === "CZK" ? 25 : 1 }));
  };
  try {
    const dataset = await loadAllTimeDataset(
      db,
      {
        positions: [stock],
        orders: [order("STOCK", 1, 1000, 1)],
        transactionBuckets: new Map(),
        bucketName: null,
        accountPerformances: [funded],
        kind: "alltime",
        now: new Date("2025-01-03"),
      },
      1,
      "Test",
      cache as never,
      request,
    );
    ok(dataset.benchmark, dataset.notes?.join(" "));
    near(dataset.benchmarkFundingBasis!.find((p) => p.date === "2025-01-01")!.deposits, 1000);
    near(dataset.benchmarkFundingBasis!.find((p) => p.date === "2025-01-02")!.deposits, 2000);
  } finally { db.close(); }
});
