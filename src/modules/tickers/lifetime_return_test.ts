import { deepStrictEqual, equal, match, ok, rejects, throws } from "node:assert/strict";
import { Database } from "@db/sqlite";
import type { IntegrationAccountPerformance, IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import type { PriceHistory } from "../market_data/history.ts";
import { accountReturn } from "./account_return.ts";
import { buildIntegratedAllTimePerformanceList, buildIntegratedAllTimeReport } from "./portfolio.ts";
import { buildAllTimeSeries, instrumentKey, loadAllTimeDataset } from "./alltime_chart.ts";
import { buildChartBenchmark } from "./chart_benchmark.ts";
import { buildBucketCashAccounts, excludeBucketCapital } from "./bucket_funding.ts";
import { reconcileIbkrPendingCash } from "../integrations/ibkr/cash.ts";

const rates = new Map([["USD", 1]]);
const orders: IntegrationOrder[] = [
  { ticker: "FIRST", quantity: 1, price: 100, date: new Date("2025-01-01") },
  { ticker: "FIRST", quantity: -1, price: 500, date: new Date("2025-01-02") },
  { ticker: "SECOND", quantity: 1, price: 500, date: new Date("2025-01-02") },
].map(order => ({ integrationId: 1, integrationKind: "ibkr", account: "test", currency: "USD", assetCategory: "STK", commission: { currency: "USD", amount: 0 }, ...order }));
const position: IntegrationPortfolioPosition = {
  integrationId: 1, integrationKind: "ibkr", account: "test", currency: "USD",
  ticker: "SECOND", assetCategory: "STK", amount: 1,
  averageUnitPrice: 500, currentPrice: 525, totalInput: 500, totalNow: 525,
  unrealizedPnl: 25, realizedPnl: null,
  dailyPnl: null, dailyPnlPercentage: null, dailyPnlBaseline: null,
  openedAt: new Date("2025-01-02"),
};
const account: IntegrationAccountPerformance = {
  integrationId: 1, currency: "USD", totalValue: 525, netContributions: 100,
  pnl: 425, deposits: 100, withdrawals: 0, cash: 0, ledgerCash: { USD: 0 },
  openedAt: new Date("2025-01-01"), historyThrough: new Date("2025-01-04"),
  positionValue: 525, investmentValue: 525,
  fundingHistory: [{ date: "2025-01-01", amount: 100 }],
  cashHistory: [{ date: "2025-01-01", currency: "USD", amount: 100, type: "Deposit" }],
  reportedComponents: [{ currency: "USD", cost: 100, pnl: 400 }, { currency: "USD", cost: 500, pnl: 25 }],
};
const histories = new Map<string, PriceHistory>([
  [instrumentKey(orders[0]), { symbol: "FIRST", currency: "USD", instrumentType: "EQUITY", splits: [], bars: [{ date: "2025-01-01", close: 100 }, { date: "2025-01-02", close: 500 }] }],
  [instrumentKey(orders[2]), { symbol: "SECOND", currency: "USD", instrumentType: "EQUITY", splits: [], bars: [{ date: "2025-01-02", close: 500 }, { date: "2025-01-03", close: 525 }] }],
]);
const near = (actual: number | null, expected: number | null) => ok(actual !== null && expected !== null && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

Deno.test("alltime uses instrument performance without adding cash income", async () => {
  const snapshot = { ...account, deposits: 500, netContributions: 500, totalValue: 550, pnl: 50, cash: 25, ledgerCash: { USD: 25 },
    cashHistory: [{ date: "2025-01-03", currency: "USD", amount: 25, type: "Dividends" }],
    reportedComponents: [{ currency: "USD", cost: 500, pnl: 25 }] };
  const args = { positions: [position], orders: [orders[2]], accountPerformances: [snapshot], formatTicker: (ticker: string) => ticker };
  const report = await buildIntegratedAllTimeReport(args);
  deepStrictEqual(report!.performances.map(performance => performance.ticker), ["SECOND"]);
  equal(report!.performances[0].change, 25);
  equal(report!.total.change, 25);
  equal(report!.totalReturnPercentage, 5);
  const lines = (await buildIntegratedAllTimePerformanceList(args)).split("\n").filter(Boolean);
  equal(lines.length, 2);
  match(lines[0], /^SECOND /);
  match(lines[1], /^Total: \+5\.00% \+\$25\.00/);
  equal(report!.performances.reduce((sum, row) => sum + row.change!, 0) + report!.accountAdjustment, report!.total.change);
});

Deno.test("alltime excludes account income, valuation residuals and unclassified cash", async () => {
  const snapshot = { ...account, currency: "CZK", totalValue: 12000, deposits: 10000,
    withdrawals: 0, cash: 1500, ledgerCash: { CZK: 1500 },
    cashHistory: [
      { date: "2025-01-01", currency: "CZK", amount: 10000, type: "Deposits/Withdrawals" },
      { date: "2025-01-03", currency: "USD", amount: 20, type: "Dividends" },
      { date: "2025-01-03", currency: "USD", amount: -3, type: "Withholding Tax" },
      { date: "2025-01-03", currency: "EUR", amount: 2, type: "Broker Interest Received" },
      { date: "2025-01-03", currency: "USD", amount: -1, type: "Commission Adjustments" },
      { date: "2025-01-03", currency: "USD", amount: 50, type: "Unclassified cash (provisional)" },
    ], reportedComponents: [{ currency: "USD", cost: 500, pnl: 25 }] };
  const requested: string[] = [];
  const request: typeof fetch = url => {
    requested.push(String(url));
    const quote = String(url).endsWith("czk") ? "CZK" : "EUR";
    return Promise.resolve(Response.json({ base: "USD", quote, rate: quote === "CZK" ? 20 : .8 }));
  };
  const args = { positions: [position], orders: [orders[2]], accountPerformances: [snapshot], request, formatTicker: (ticker: string) => ticker };
  const report = (await buildIntegratedAllTimeReport(args))!;
  deepStrictEqual(report.accountAdjustments, [{ label: "Currency gain/loss", amount: 0 }]);
  equal(report.total.change, 25);
  equal(report.totalReturnPercentage, 5);
  equal(requested.some(url => url.endsWith("eur")), false);
  const text = await buildIntegratedAllTimePerformanceList(args);
  equal(/Dividends|Withholding|Interest|Reconciliation/.test(text), false);
  equal(text.includes("Account cash"), false);
});

Deno.test("cash-only funded accounts render a total without inventing an instrument", async () => {
  const snapshot = { ...account, totalValue: 110, cash: 110, pnl: 10, positionValue: 0, investmentValue: 0, reportedComponents: [] };
  const args = { positions: [], orders: [], accountPerformances: [snapshot] };
  const report = await buildIntegratedAllTimeReport(args);
  deepStrictEqual(report!.performances, []);
  equal(report!.total.change, 0);
  equal(report!.totalReturnPercentage, 0);
  match(await buildIntegratedAllTimePerformanceList(args), /Total: 0\.00% \$0\.00/);
});

Deno.test("funding uncertainty does not label instrument and currency P/L as approximate", async () => {
  const args = { positions: [position], orders, accountPerformances: [{ ...account, fundingProvisional: true,
    pendingCashAdjustment: { date: "2025-01-03", amount: 75, balances: { USD: 75 } } }] };
  const text = await buildIntegratedAllTimePerformanceList(args);
  equal(/provisional|Unclassified cash|latest completed statement/.test(text), false);
  match(text, /Total: \+425\.00% \+\$425\.00[^\n]*$/);
  equal((await buildIntegratedAllTimePerformanceList({ ...args, numberOnly: true })).includes("~"), false);
});

Deno.test("all chart kinds keep live endpoints when funding statements and recent execution fees lag", async () => {
  const db = new Database(":memory:");
  const live = { ...account, fundingProvisional: true, statementCash: { USD: 0 },
    historyThrough: new Date("2025-01-01"), cash: 75, ledgerCash: { USD: 75 }, totalValue: 600, pnl: 500 };
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve(symbol === "CSPX.L" ? {
      symbol, currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2025-01-01", close: 100 }],
    } : [...histories.values()].find(history => history.symbol === symbol)!),
  };
  try {
    for (const kind of ["perf", "alltime", "worth"] as const) {
      const dataset = await loadAllTimeDataset(db, { positions: [position], orders: orders.map(order =>
        order.date > live.historyThrough ? { ...order, commission: undefined } : order),
        transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-04"), accountPerformances: [live], kind },
        1, "Test", cache as never);
      equal(dataset.points.at(-1)!.gain, kind === "worth" ? 525 : kind === "alltime" ? 425 : 25);
      ok(dataset.benchmark);
      deepStrictEqual(dataset.notes, []);
    }
  } finally { db.close(); }
});

Deno.test("unclassified cash changes neither report profit nor the chart endpoint and benchmarks count funding once", async () => {
  const now = new Date("2025-01-02T12:00:00Z");
  for (const cash of [0, 75]) {
    const db = new Database(":memory:");
    const reconciled = await reconcileIbkrPendingCash({ ...account, totalValue: 525 + cash, cash,
      ledgerCash: { USD: cash }, statementCash: { USD: 0 }, historyThrough: new Date("2025-01-01") }, orders, now);
    const args = { positions: [position], orders, transactionBuckets: new Map<string, string>(), bucketName: null, now,
      accountPerformances: [reconciled] };
    const cache = {
      resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
      get: (symbol: string) => Promise.resolve(symbol === "CSPX.L" ? {
        symbol, currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2025-01-01", close: 100 }],
      } : [...histories.values()].find(history => history.symbol === symbol)!),
    };
    try {
      const report = await buildIntegratedAllTimeReport(args);
      equal(report!.total.change, 425);
      equal(report!.performances.reduce((sum, p) => sum + p.change!, 0) + report!.accountAdjustment, 425);
      for (const kind of ["alltime", "perf", "worth"] as const) {
        const dataset = await loadAllTimeDataset(db, { ...args, kind }, 1, "Test", cache as never);
        equal(dataset.points.at(-1)!.gain, kind === "worth" ? 525 : kind === "alltime" ? 425 : 25);
        equal(dataset.benchmarkPurchases!.reduce((sum, flow) => sum + flow.amountUsd, 0), 100 + cash);
        deepStrictEqual(dataset.notes, []);
      }
    } finally { db.close(); }
  }
});

Deno.test("chart endpoint ignores differences in the account reconciliation snapshot", () => {
  const snapshot = { ...account, reportedComponents: account.reportedComponents!.map((component, index) =>
    ({ ...component, pnl: component.pnl + (index === 0 ? .003 : 0) })) };
  const series = buildAllTimeSeries({ positions: [position], orders, transactionBuckets: new Map(),
    bucketName: null, now: new Date("2025-01-04"), accountPerformances: [snapshot] }, histories, rates);
  equal(series.at(-1)!.gain, snapshot.totalValue - snapshot.deposits);
});

Deno.test("excluded bucket capital reduces real deposits without counting the remaining account's reinvestment", async () => {
  for (const sold of [false, true]) {
    const bucketOrders = [{ ...orders[0], ticker: "BUCKET" }, ...(sold ? [{ ...orders[0], ticker: "BUCKET", quantity: -1, price: 120, date: new Date("2025-01-03") }] : [])];
    const bucket = await buildBucketCashAccounts({
      orders: bucketOrders,
      positions: sold ? [] : [{ ...position, ticker: "BUCKET", totalInput: 100, currentPrice: 120, totalNow: 120, unrealizedPnl: 20 }],
      transactionBuckets: new Map(), bucketName: null,
    });
    const broker = { ...account, deposits: 200, netContributions: 200, totalValue: 645, pnl: 445, cash: sold ? 120 : 0, positionValue: sold ? 525 : 645, investmentValue: sold ? 525 : 645, fundingHistory: [{ date: "2025-01-01", amount: 200 }], cashHistory: [{ date: "2025-01-01", amount: 200, currency: "USD", type: "Deposit" }] };
    const [remaining] = await excludeBucketCapital([broker], bucket);
    equal(remaining.deposits, 100);
    equal(remaining.totalValue, 525);
    equal(remaining.cash, 0);
    equal(remaining.pnl, 425);
    equal(accountReturn([remaining], new Set([1]), rates).percentage, 425);
    const report = await buildIntegratedAllTimeReport({ positions: [position], orders, accountPerformances: [remaining] });
    equal(report?.totalReturnPercentage, 425);
    await rejects(excludeBucketCapital([{ ...broker, deposits: 50 }], bucket), /exceeds account deposits/);
  }
});

Deno.test("benchmark bucket allocations reduce contribution capital rather than counting as external withdrawals", () => {
  const history: PriceHistory = { symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2025-01-01", close: 100 }, { date: "2025-01-02", close: 100 }, { date: "2025-01-03", close: 110 }] };
  const benchmark = buildChartBenchmark(history, [{ date: "2025-01-01", amountUsd: 1000 }, { date: "2025-01-02", amountUsd: -300, allocation: true }], "2025-01-01", "2025-01-03");
  near(benchmark.points.at(-1)!.gain, 70);
  near(benchmark.points.at(-1)!.percentage, 10);
  const withdrawal = buildChartBenchmark(history, [{ date: "2025-01-01", amountUsd: 1000 }, { date: "2025-01-02", amountUsd: -300 }], "2025-01-01", "2025-01-03");
  near(withdrawal.points.at(-1)!.percentage, 7);
});

Deno.test("cash-funded buckets treat each purchase as fresh capital while broker accounts retain the reinvestment fix", async () => {
  for (const share of [1, .5823]) {
    const selectedOrders = orders.map(order => ({ ...order, quantity: order.quantity * share }));
    const selectedPosition = { ...position, amount: share, totalInput: 500 * share, totalNow: 525 * share, unrealizedPnl: 25 * share };
    const args = { positions: [selectedPosition], orders: selectedOrders, transactionBuckets: new Map<string, string>(), bucketName: null, now: new Date("2025-01-04") };
    const accounts = await buildBucketCashAccounts(args);
    equal(accounts[0].fundingSource, "bucket_cash");
    near(accounts[0].deposits, 600 * share);
    near(accounts[0].cash, 500 * share);
    near(accounts[0].pnl, 425 * share);
    const report = await buildIntegratedAllTimeReport({ ...args, accountPerformances: accounts });
    near(report!.totalReturnPercentage!, 425 / 600 * 100);
    deepStrictEqual(new Set(report!.performances.map(performance => performance.ticker)), new Set(["FIRST", "SECOND"]));
    const series = buildAllTimeSeries({ ...args, accountPerformances: accounts }, histories, rates);
    near(series.at(-2)!.percentage!, 425 / 600 * 100);
    near(series.at(-1)!.percentage!, report!.totalReturnPercentage!);
    equal(accountReturn([account], new Set([1]), rates).percentage, 425);
    const mixed = accountReturn([{ ...account, totalValue: 425, withdrawals: 100, fundingHistory: [...account.fundingHistory!, { date: "2025-01-04", amount: -100 }], cashHistory: [...account.cashHistory!, { date: "2025-01-04", amount: -100, currency: "USD", type: "Withdrawal" }] }, { ...accounts[0], integrationId: 2 }], new Set([1, 2]), rates);
    near(mixed.percentage!, (425 + 425 * share) / (100 + 600 * share) * 100);
  }
});

Deno.test("lifetime return keeps the original deposit after reinvesting gains and after liquidation", async () => {
  for (const liquidated of [false, true]) {
    const snapshot = liquidated ? { ...account, cash: 525, positionValue: 0, investmentValue: 0 } : account;
    const args = {
      positions: liquidated ? [] : [position],
      orders: liquidated ? [...orders, { ...orders[2], quantity: -1, price: 525, date: new Date("2025-01-03") }] : orders,
      accountPerformances: [snapshot],
    };
    const report = await buildIntegratedAllTimeReport(args);
    equal(report?.total.change, 425);
    equal(report?.totalReturnPercentage, 425);
    const text = await buildIntegratedAllTimePerformanceList({ ...args, formatTicker: ticker => ticker });
    match(text, /Total: \+425\.00% \+\$425\.00/);
    equal(text.includes("70.83%"), false);
    equal(text.includes("SECOND +5.00%"), false);
  }
});

Deno.test("withdrawals without redeposits keep earned returns and account coverage remains explicit", () => {
  const funded = (deposits: number, withdrawals = 0) => ({ ...account, deposits, withdrawals,
    fundingHistory: [{ date: "2025-01-01", amount: deposits }, ...(withdrawals ? [{ date: "2025-01-04", amount: -withdrawals }] : [])],
    cashHistory: undefined });
  equal(accountReturn([{ ...funded(100, 400), totalValue: 125 }], new Set([1]), rates).percentage, 425);
  equal(accountReturn([funded(200, 100)], new Set([1]), rates).percentage, 212.5);
  equal(accountReturn([funded(0)], new Set([1]), rates).percentage, null);
  equal(accountReturn([account], new Set([1, 2]), rates).percentage, null);
  equal(accountReturn([account, { ...account, integrationId: 2 }], new Set([1, 2]), rates).percentage, 425);
  equal(accountReturn([account, { ...funded(100, 50), integrationId: 2 }], new Set([1, 2]), rates).percentage, 450);
  const legacy = { ...account, integrationId: 2, fundingIncludesTransfers: true };
  equal(accountReturn([account, legacy], new Set([1, 2]), rates).percentage, 425);
  throws(() => accountReturn([account, account], new Set([1]), rates), /Duplicate/);
});

Deno.test("historical chart never mixes trade-cost percentages with the deposit-based live return", () => {
  const args = { positions: [position], orders, transactionBuckets: new Map<string, string>(), bucketName: null, now: new Date("2025-01-04"), accountPerformances: [account] };
  const series = buildAllTimeSeries(args, histories, rates);
  equal(series.at(-2)?.gain, 425);
  equal(series.at(-2)?.percentage, null);
  equal(series.at(-1)?.percentage, 425);
  const incomplete = buildAllTimeSeries({ ...args, accountPerformances: [] }, histories, rates);
  equal(incomplete.at(-1)?.percentage, null);
  equal(incomplete.at(-1)?.gain, 425);
});

Deno.test("benchmark invests the deposited 100 once, despite 600 of purchase turnover", async () => {
  const db = new Database(":memory:");
  const benchmarkHistory: PriceHistory = { symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2025-01-01", close: 100 }, { date: "2025-01-04", close: 110 }] };
  const cache = {
    resolve: (source: { ticker: string }) => Promise.resolve(source.ticker),
    get: (symbol: string) => Promise.resolve(symbol === "CSPX.L" ? benchmarkHistory : [...histories.values()].find(history => history.symbol === symbol)!),
  };
  try {
    const dataset = await loadAllTimeDataset(db, { positions: [position], orders, transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-04"), accountPerformances: [account] }, 1, "Test", cache as never);
    equal(dataset.benchmarkPurchases?.length, 1);
    equal(dataset.benchmarkPurchases?.[0].amountUsd, 100);
    near(dataset.benchmark!.points.at(-1)!.gain, 10);
    near(dataset.benchmark!.points.at(-1)!.percentage, 10);
    const undated = await loadAllTimeDataset(db, { positions: [position], orders, transactionBuckets: new Map(), bucketName: null, now: new Date("2025-01-04"), accountPerformances: [{ ...account, fundingHistory: undefined }] }, 1, "Test", cache as never);
    equal(undated.benchmark, undefined);
    near(undated.points.at(-1)!.gain, 425);
    equal(undated.points.find(point => point.date === "2025-01-02")!.percentage, null);
    ok(undated.notes!.some(note => /Index hidden: Deposit dates/.test(note)));
  } finally { db.close(); }
});

Deno.test("CZK account and index share the funding basis, including an excluded cash-funded bucket", async () => {
  for (const excluded of [false, true]) {
    const db = new Database(":memory:");
    const input = excluded ? 900 : 1000;
    const broker = { ...account, currency: "CZK", deposits: excluded ? 44000 : 50000,
      netContributions: excluded ? 44000 : 50000, totalValue: excluded ? 54000 : 60000,
      pnl: 10000, cash: 0, ledgerCash: { CZK: 0 }, positionValue: excluded ? 54000 : 60000,
      fundingHistory: [{ date: "2025-01-01", amount: 50000 },
        ...(excluded ? [{ date: "2025-01-02", amount: -6000, allocation: true }] : [])],
      reportedComponents: [{ currency: "USD", cost: input, pnl: 0 }],
      cashHistory: [{ date: "2025-01-01", currency: "CZK", amount: 50000, type: "Deposit" }],
      sourceCashBalances: { CZK: 0, USD: 0 },
    };
    const args = { positions: [{ ...position, amount: input / 10, averageUnitPrice: 10,
      currentPrice: 10, totalInput: input, totalNow: input, unrealizedPnl: 0 }],
      orders: [{ ...orders[2], ticker: "USD.CZK", currency: "CZK", assetCategory: "CASH", commission: { currency: "CZK", amount: 0 }, date: new Date("2025-01-01"), quantity: 1000, price: 50 },
        { ...orders[2], date: new Date("2025-01-01"), quantity: input / 10, price: 10 },
        ...(excluded ? [{ ...orders[2], ticker: "EXCLUDED", date: new Date("2025-01-02"), quantity: 10, price: 10 }] : [])],
      transactionBuckets: new Map(excluded ? [[JSON.stringify(["2025-01-02", "EXCLUDED", "USD"]), "__excluded"]] : []), bucketName: null,
      accountPerformances: [broker], now: new Date("2025-01-04"),
    };
    const fx = ["2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"]
      .map(date => ({ date, base: "USD", quote: "CZK", rate: date < "2025-01-02" ? 50 : 60 }));
    const cache = {
      resolve: () => Promise.resolve("SECOND"),
      get: (symbol: string) => Promise.resolve({ symbol, currency: "USD", instrumentType: symbol === "CSPX.L" ? "ETF" : "EQUITY", splits: [],
        bars: [{ date: "2024-12-31", close: symbol === "CSPX.L" ? 100 : 10 }] }),
    };
    const request: typeof fetch = async url => Response.json(new URL(String(url)).pathname === "/v2/rates"
      ? fx : { base: "USD", quote: "CZK", rate: 60 });
    try {
      const dataset = await loadAllTimeDataset(db, args, 1, "Test", cache as never, request);
      equal(dataset.benchmarkPurchases?.[0].amountUsd, 1000);
      near(dataset.benchmarkPurchases![0].contributionUsd!, 50000 / 60);
      if (excluded) equal(dataset.benchmarkPurchases![1].amountUsd, -100);
      near(dataset.benchmark!.points.find(point => point.date === "2025-01-01")!.gain, 0);
      near(dataset.benchmark!.points.at(-1)!.gain, dataset.points.at(-1)!.gain);
      near(dataset.benchmark!.points.at(-1)!.percentage, dataset.points.at(-1)!.percentage!);
      const restored = JSON.parse(JSON.stringify(dataset));
      const switched = await import("./alltime_chart.ts").then(({ switchChartBenchmarks }) => switchChartBenchmarks(db, [restored], "momentum", {
        get: () => Promise.resolve({ symbol: "IUMO.L", currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2024-12-31", close: 100 }] }),
      }));
      near(switched[0].benchmark!.points.at(-1)!.gain, dataset.benchmark!.points.at(-1)!.gain);
      const cachedFallback = await loadAllTimeDataset(db, args, 1, "Test", cache as never, async url =>
        new URL(String(url)).pathname === "/v2/rates" ? new Response(null, { status: 503 }) : request(url));
      near(cachedFallback.points.at(-1)!.gain, dataset.points.at(-1)!.gain);
      const coldDb = new Database(":memory:");
      try {
        const fallback = await loadAllTimeDataset(coldDb, args, 1, "Test", cache as never, async url =>
          new URL(String(url)).pathname === "/v2/rates" ? new Response(null, { status: 503 }) : request(url));
        ok(fallback.benchmark);
        near(fallback.points.at(-1)!.gain, 0);
        near(fallback.benchmark.points.at(-1)!.gain, 0);
        ok(fallback.notes!.some(note => /Currency P.L excluded/.test(note)));
      } finally { coldDb.close(); }
    } finally { db.close(); }
  }
});

Deno.test("benchmark withdrawals sell units without reducing gross deposits or losing withdrawn value", () => {
  const history: PriceHistory = { symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [], bars: [{ date: "2025-01-01", close: 100 }, { date: "2025-01-02", close: 100 }, { date: "2025-01-03", close: 110 }] };
  const benchmark = buildChartBenchmark(history, [{ date: "2025-01-01", amountUsd: 100 }, { date: "2025-01-02", amountUsd: -50 }], "2025-01-01", "2025-01-03");
  near(benchmark.points.at(-1)!.gain, 5);
  near(benchmark.points.at(-1)!.percentage, 5);
  throws(() => buildChartBenchmark(history, [{ date: "2025-01-01", amountUsd: -50 }], "2025-01-01", "2025-01-03"), /cannot fund/);
});
