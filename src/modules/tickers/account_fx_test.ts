import { deepStrictEqual, equal, ok } from "node:assert/strict";
import type { IntegrationAccountPerformance, IntegrationOrder } from "../integrations/types.ts";
import { accountFxInputs, accountFxPnl, accountFxPnlAtDate, accountTopups, createDailyFundingTracker, createDailyFxTracker, datedFxAccounts, proportionalCurrencyReturns } from "./account_fx.ts";
import { accountFunding } from "./account_return.ts";
import { buildIntegratedAllTimeReport, buildIntegratedAllTimePerformanceList } from "./portfolio.ts";
import { buildTrading212Ledger } from "../integrations/trading212/ledger.ts";
import { buildHistoricalReportSeries } from "./historical_report.ts";
import { buildReportSnapshot } from "./report.ts";
import { buildAllTimeSeries } from "./alltime_chart.ts";
import { toTrading212Order, toTrading212Position } from "../integrations/trading212/adapter.ts";

const rates = new Map([["USD", 1], ["CZK", .05], ["EUR", 1.25]]);
const account: IntegrationAccountPerformance = {
  integrationId: 1, currency: "CZK", totalValue: 20000, deposits: 25000, withdrawals: 0,
  netContributions: 25000, cash: 0, ledgerCash: { CZK: 0, USD: 0 }, pnl: -5000,
  positionValue: 20000, investmentValue: 20000, openedAt: new Date("2025-01-01"),
  historyThrough: new Date("2025-01-03"), reportedComponents: [{ currency: "USD", cost: 1000, pnl: 0 }],
  fundingHistory: [{ date: "2025-01-01", amount: 25000 }],
  cashHistory: [{ date: "2025-01-01", currency: "CZK", amount: 25000, type: "Deposit" }],
};
const conversion: IntegrationOrder = { integrationId: 1, integrationKind: "ibkr", account: "A",
  ticker: "USD.CZK", currency: "CZK", quantity: 1000, price: 25, assetCategory: "CASH",
  date: new Date("2025-01-02"), commission: { currency: "CZK", amount: -1 } };
const near = (actual: number | null, expected: number) => ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const fx = (a: IntegrationAccountPerformance, orders: IntegrationOrder[] = []) =>
  accountFxPnl(accountFxInputs([a], orders), rates)[0];

Deno.test("holding a top-up currency creates no FX income even when the broker uses another base currency", () => {
  const cash = { ...account, totalValue: 25000, positionValue: 0, cash: 25000, ledgerCash: { CZK: 25000 } };
  near(fx(cash).pnl, 0);
  const foreignCash = { ...cash, cashHistory: [{ date: "2025-01-01", currency: "USD", amount: 1000, type: "Deposit" }] };
  // USD was the original top-up currency; a CZK broker base must not invent
  // a currency loss on untouched dollars.
  near(fx(foreignCash).pnl, 0);
  const usdAccount = { ...cash, currency: "USD", deposits: 1000, withdrawals: 0,
    fundingHistory: [{ date: "2025-01-01", amount: 1000 }], cashHistory: foreignCash.cashHistory };
  near(fx(usdAccount).pnl, 0);
});

Deno.test("hypothetical CZK liquidation combines stock performance with currency movement", () => {
  const current = new Map([["USD", 1], ["CZK", 1 / 27]]);
  const currencyPnl = accountFxPnl(accountFxInputs([account], [conversion]), current)[0].pnl;
  const [flatStock] = proportionalCurrencyReturns(accountTopups([account]), currencyPnl, current);
  near(flatStock.saleProceeds, 27000);
  near(flatStock.pnl, 2000);
  near(flatStock.percentage!, 8);
  const [growingStock] = proportionalCurrencyReturns(accountTopups([account]), 100 + currencyPnl, current);
  near(growingStock.saleProceeds, 29700);
  near(growingStock.pnl, 4700);
  near(growingStock.percentage!, 18.8);
});

Deno.test("mixed top-up currencies share hypothetical proceeds in the original native funding proportions", () => {
  const mixed = { ...account, deposits: 50000,
    fundingHistory: [{ date: "2025-01-01", amount: 25000 }, { date: "2025-01-01", amount: 25000 }],
    cashHistory: [{ date: "2025-01-01", currency: "CZK", amount: 25000, type: "Deposit" },
      { date: "2025-01-01", currency: "EUR", amount: 1000, type: "Deposit" }] };
  const current = new Map([["USD", 1], ["CZK", .04], ["EUR", 1.2]]);
  const conversions = [conversion, { ...conversion, ticker: "EUR.USD", quantity: -1000, price: 1, currency: "USD" }];
  const currencyPnl = accountFxPnl(accountFxInputs([mixed], conversions), current)[0].pnl;
  near(currencyPnl, -200);
  const topups = accountTopups([mixed]);
  const result = proportionalCurrencyReturns(topups, currencyPnl, current);
  near(result.reduce((sum, item) => sum + item.saleProceeds * current.get(item.currency)!, 0), 2000);
  near(result.reduce((sum, item) => sum + item.pnl * current.get(item.currency)!, 0), -200);
  near(result[0].saleProceeds / 25000, result[1].saleProceeds / 1000);
  near(result[0].percentage!, -200 / 2200 * 100);
  near(result[1].percentage!, result[0].percentage!);
  // Changing the account's bookkeeping base cannot change the native basis.
  const usdBase = { ...mixed, currency: "USD", deposits: 2000,
    fundingHistory: mixed.fundingHistory.map(flow => ({ ...flow, amount: 1000 })) };
  deepStrictEqual(accountTopups([usdBase]), topups);
  deepStrictEqual(proportionalCurrencyReturns(accountTopups([usdBase]), currencyPnl, current), result);
});

Deno.test("withdrawals preserve earned returns and reinvestment never creates new top-ups", () => {
  const withdrawn = { ...account, withdrawals: 27000,
    fundingHistory: [...account.fundingHistory!, { date: "2025-01-03", amount: -27000 }],
    cashHistory: [...account.cashHistory!, { date: "2025-01-03", currency: "CZK", amount: -27000, type: "Withdrawal" }] };
  const current = new Map([["USD", 1], ["CZK", 1 / 27]]);
  const [result] = proportionalCurrencyReturns(accountTopups([withdrawn]), 2000 / 27, current);
  near(result.saleProceeds, 0);
  near(result.pnl, 2000);
  near(result.deposits, 25000);
});

Deno.test("alltime reports the CZK top-up return even with a USD broker base and USD display", async () => {
  const funded = { ...account, currency: "USD", deposits: 1000,
    fundingHistory: [{ date: "2025-01-01", amount: 1000 }] };
  const stock = { integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "STOCK", assetCategory: "STK",
    currency: "USD", amount: 1, averageUnitPrice: 1000, currentPrice: 1000, totalInput: 1000, totalNow: 1000,
    unrealizedPnl: 0, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0, dailyPnlBaseline: 1000,
    openedAt: new Date("2025-01-02") };
  const buy = { ...conversion, ticker: "STOCK", currency: "USD", assetCategory: "STK", quantity: 1, price: 1000,
    commission: { currency: "USD", amount: 0 } };
  const request: typeof fetch = () => Promise.resolve(Response.json({ base: "USD", quote: "CZK", rate: 27 }));
  const args = { positions: [stock], orders: [conversion, buy], accountPerformances: [funded], request,
    formatTicker: (ticker: string) => ticker };
  const report = (await buildIntegratedAllTimeReport(args))!;
  near(report.total.change!, 2000 / 27);
  near(report.totalReturnPercentage!, 8);
  near(report.currencyReturns[0].pnl, 2000);
  near(report.currencyReturns[0].saleProceeds, 27000);
  const text = await buildIntegratedAllTimePerformanceList(args);
  ok(text.includes("Total: +8.00% +$74.07"));
  ok(text.includes("Top-up return: +2,000.00 CZK"));
  near((await buildReportSnapshot(args, "alltime")).value, 2000 / 27);
});

Deno.test("FX P/L uses executed conversion rates and both directions, excluding commissions", () => {
  const first = fx(account, [conversion]);
  near(first.funding, 0);
  near(first.conversions, -250);
  // Converting $400 back at CZK 24 adds $80 relative to today's CZK 20 rate.
  near(fx(account, [conversion, { ...conversion, quantity: -400, price: 24 }]).pnl, -170);
  const thirdCurrency = { ...account, deposits: 2500,
    fundingHistory: [{ date: "2025-01-01", amount: 2500 }],
    cashHistory: [{ date: "2025-01-01", currency: "EUR", amount: 100, type: "Deposit" }] };
  const eurConversion = { ...conversion, ticker: "EUR.USD", quantity: -100, price: 1.2, currency: "USD" };
  // EUR funding basis: $125 now - CZK 2,500 * .05 = 0.
  // The actual conversion supplied $120, so its currency contribution is -$5.
  near(fx(thirdCurrency, [eurConversion]).pnl, -5);
  near(fx({ ...thirdCurrency, withdrawals: 500,
    fundingHistory: [...thirdCurrency.fundingHistory, { date: "2025-01-03", amount: -500 }],
    cashHistory: [...thirdCurrency.cashHistory, { date: "2025-01-03", currency: "EUR", amount: -20, type: "Withdrawal" }],
  }, [eurConversion]).pnl, -5);
});

Deno.test("cash-funded exclusions and pending deposits do not create or duplicate FX gains", () => {
  const allocated = { ...account, fundingSource: "account_allocated" as const, deposits: 23000,
    fundingHistory: [...account.fundingHistory!, { date: "2025-01-02", amount: -2000, allocation: true }] };
  near(fx(allocated, [conversion]).pnl, -250);
  const pending = { ...account, deposits: 26000,
    fundingHistory: [...account.fundingHistory!, { date: "2025-01-03", amount: 1000, provisional: true }],
    cashHistory: [...account.cashHistory!, { date: "2025-01-03", currency: "USD", amount: 50, type: "Unclassified cash (provisional)" }] };
  near(fx(pending, [conversion]).pnl, -250);
  deepStrictEqual(accountFxInputs([{ ...account, fundingSource: "bucket_cash" }], [conversion]), []);
  deepStrictEqual(accountFxInputs([{ ...account, cashHistory: undefined }], [conversion]), []);
});

Deno.test("CSV conversions keep fees and internal transfers out of currency principal", () => {
  const ledger = buildTrading212Ledger([
    { Action: "Deposit", ID: "d", "Time (UTC)": "2025-01-01 12:00:00", "Gross Total": "20", "Currency (Gross Total)": "EUR" },
    { Action: "Deposit", ID: "internal", "Time (UTC)": "2025-01-01 12:00:00", "Gross Total": "5", "Currency (Gross Total)": "EUR" },
    { Action: "Currency conversion", ID: "fx", "Time (UTC)": "2025-01-02 12:00:00",
      "Currency conversion from amount": "20", "Currency (Currency conversion from amount)": "EUR",
      "Currency conversion to amount": "25", "Currency (Currency conversion to amount)": "USD",
      "Currency conversion fee": "-0.10", "Currency (Currency conversion fee)": "USD" },
  ], new Set(["internal"]));
  const csvAccount = { ...account, currency: "EUR", deposits: 20, cashHistoryIncludesTrades: true,
    cashHistory: ledger.cashHistory, fundingHistory: ledger.fundingHistory };
  near(fx(csvAccount).funding, 0);
  near(fx(csvAccount).conversions, 0);
  near(ledger.cashHistory.filter(event => event.kind === "fee").reduce((sum, event) => sum + event.amount, 0), -.1);
  deepStrictEqual(ledger.cash, { EUR: 5, USD: 24.9 });
});

Deno.test("alltime sums stock performance and FX independently of account cash and valuation", async () => {
  const stock = { integrationId: 1, integrationKind: "ibkr", account: "A", ticker: "STOCK", assetCategory: "STK",
    currency: "USD", amount: 10, averageUnitPrice: 100, currentPrice: 110, totalInput: 1000, totalNow: 1100,
    unrealizedPnl: 100, realizedPnl: 0, dailyPnl: 0, dailyPnlPercentage: 0, dailyPnlBaseline: 1100,
    openedAt: new Date("2025-01-02") };
  const buy = { ...conversion, ticker: "STOCK", currency: "USD", assetCategory: "STK", quantity: 10, price: 100,
    commission: { currency: "USD", amount: 0 } };
  const request: typeof fetch = () => Promise.resolve(Response.json({ base: "USD", quote: "CZK", rate: 20 }));
  const funded = { ...account, totalValue: 23040, cash: 1000, ledgerCash: { CZK: 1000 }, deposits: 26000,
    positionValue: 22040, reportedComponents: [{ currency: "USD", cost: 1000, pnl: 100 }],
    fundingHistory: [{ date: "2025-01-01", amount: 26000 }],
    cashHistory: [{ date: "2025-01-01", currency: "CZK", amount: 26000, type: "Deposit" }] };
  const report = (await buildIntegratedAllTimeReport({ positions: [stock], orders: [conversion, buy],
    accountPerformances: [funded], request }))!;
  near(report.fx[0].pnl, -250);
  near(report.total.change!, -150);
  deepStrictEqual(report.accountAdjustments, [{ label: "Currency gain/loss", amount: -250 }]);
  // Changing live cash/valuation must not change either performance component.
  const changed = (await buildIntegratedAllTimeReport({ positions: [stock], orders: [conversion, buy],
    accountPerformances: [{ ...funded, cash: 3000, totalValue: 25040 }], request }))!;
  equal(changed.fx[0].pnl, report.fx[0].pnl);
  equal(changed.total.change, report.total.change);
  equal(changed.totalReturnPercentage, report.totalReturnPercentage);
  const history = new Map([[JSON.stringify(["STOCK", "USD"]), {
    symbol: "STOCK", currency: "USD", splits: [], bars: [
      { date: "2025-01-02", close: 100 }, { date: "2025-01-03", close: 110 },
    ],
  }]]);
  const historicalRates = new Map([["CZK", [{ date: "2024-12-31", factor: .05 }]]]);
  const args = { positions: [stock], orders: [conversion, buy], transactionBuckets: new Map<string, string>(),
    bucketName: null, now: new Date("2025-01-03"), accountPerformances: [funded] };
  const points = buildHistoricalReportSeries(args, history, rates, historicalRates, "alltime");
  near(points.at(-1)!.gain, report.total.change!);
  near(points.at(-2)!.gain, -250);
  // Prove that these paths do not even read account NAV or idle cash.
  const noBalances = { ...funded };
  Object.defineProperties(noBalances, {
    totalValue: { get() { throw new Error("alltime read account value"); } },
    cash: { get() { throw new Error("alltime read idle cash"); } },
    pnl: { get() { throw new Error("alltime read account P/L"); } },
  });
  const independent = { ...args, accountPerformances: [noBalances] };
  deepStrictEqual(buildHistoricalReportSeries(independent, history, rates, historicalRates, "alltime"), points);
  near((await buildReportSnapshot({ ...independent, request }, "alltime")).value, -150);
});

Deno.test("Trading 212 cross-currency sales cancel explicit conversions and never double-count open FX", async () => {
  const t212 = { id: 6, kind: "t212", userId: 1, credentials: {}, createdAt: new Date(), updatedAt: new Date() } as const;
  const ledger = buildTrading212Ledger([
    { Action: "Deposit", ID: "d1", "Time (UTC)": "2026-05-01 10:00:00", "Gross Total": "1000", "Currency (Gross Total)": "EUR" },
    { Action: "Currency conversion", ID: "fx1", "Time (UTC)": "2026-05-02 10:00:00",
      "Currency conversion from amount": "1000", "Currency (Currency conversion from amount)": "EUR",
      "Currency conversion to amount": "1150", "Currency (Currency conversion to amount)": "USD" },
    { Action: "Market buy", ID: "EOF1", "Time (UTC)": "2026-05-02 10:05:00", ISIN: "US1", "No. of shares": "1",
      "Gross Total": "1150", "Currency (Gross Total)": "USD" },
    { Action: "Market sell", ID: "EOF2", "Time (UTC)": "2026-05-02 10:10:00", ISIN: "US1", "No. of shares": "1",
      "Gross Total": "1000", "Currency (Gross Total)": "EUR" },
    { Action: "Currency conversion", ID: "fx2", "Time (UTC)": "2026-05-02 10:15:00",
      "Currency conversion from amount": "1000", "Currency (Currency conversion from amount)": "EUR",
      "Currency conversion to amount": "1150", "Currency (Currency conversion to amount)": "USD" },
    { Action: "Market buy", ID: "EOF3", "Time (UTC)": "2026-05-02 10:20:00", ISIN: "US2", "No. of shares": "1",
      "Gross Total": "1150", "Currency (Gross Total)": "USD" },
  ], new Set());
  const orders = [
    toTrading212Order(t212, {
      order: { side: "BUY", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
      fill: { id: 1, filledAt: "2026-05-02T10:05:00Z", type: "TRADE", quantity: 1, price: 1150,
        walletImpact: { currency: "USD", netValue: 1150, fxRate: 1, taxes: [] } },
    })!,
    toTrading212Order(t212, {
      order: { side: "SELL", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
      fill: { id: 2, filledAt: "2026-05-02T10:10:00Z", type: "TRADE", quantity: -1, price: 1150,
        walletImpact: { currency: "EUR", netValue: 1000, fxRate: 1.15, realisedProfitLoss: 0, taxes: [] } },
    })!,
    toTrading212Order(t212, {
      order: { side: "BUY", instrument: { ticker: "STX_US_EQ", currency: "USD", isin: "US2" } },
      fill: { id: 3, filledAt: "2026-05-02T10:20:00Z", type: "TRADE", quantity: 1, price: 1150,
        walletImpact: { currency: "USD", netValue: 1150, fxRate: 1, taxes: [] } },
    })!,
  ];
  // Today EUR/USD dropped from 1.15 to 1.00; STX stayed flat at $1,150.
  // T212 live walletImpact reports STX in EUR with +150 EUR FX impact already baked in.
  const positions = [toTrading212Position(t212, {
    instrument: { ticker: "STX_US_EQ", currency: "USD", isin: "US2" },
    quantity: 1, averagePricePaid: 1150, currentPrice: 1150,
    walletImpact: { currency: "EUR", totalCost: 1000, currentValue: 1150, unrealizedProfitLoss: 150, fxImpact: 150 },
  })!];
  const t212Account: IntegrationAccountPerformance = {
    ...account, integrationId: 6, currency: "EUR", deposits: 1000, withdrawals: 0, netContributions: 1000,
    totalValue: 1150, positionValue: 1150, investmentValue: 1150, cash: 0, ledgerCash: { EUR: 0, USD: 0 }, pnl: 150,
    cashHistoryIncludesTrades: true, cashHistory: ledger.cashHistory,
    fundingHistory: ledger.fundingHistory.map(({ date, amount }) => ({ date, amount })),
  };
  const request: typeof fetch = () => Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: 1 }));
  const report = (await buildIntegratedAllTimeReport({
    positions, orders, accountPerformances: [t212Account], currency: "EUR", request,
  }))!;
  // First EUR->USD conversion was unwound by selling MU into EUR; only the second $1,150 remains exposed.
  near(report.fx[0].pnl, 150);
  near(report.total.change!, 150);
  near(report.totalReturnPercentage!, 15);

  const histories = new Map([
    [JSON.stringify(["MU", "USD"]), { symbol: "MU", currency: "USD", splits: [], bars: [
      { date: "2026-05-02", close: 1150 }, { date: "2026-05-03", close: 1150 },
    ] }],
    [JSON.stringify(["STX", "USD"]), { symbol: "STX", currency: "USD", splits: [], bars: [
      { date: "2026-05-02", close: 1150 }, { date: "2026-05-03", close: 1150 },
    ] }],
  ]);
  const eurRates = new Map([["USD", 1], ["EUR", 1]]);
  const historicalRates = new Map([["EUR", [{ date: "2026-05-01", factor: 1.15 }, { date: "2026-05-03", factor: 1 }]]]);
  const chartArgs = {
    positions, orders, transactionBuckets: new Map<string, string>(), bucketName: null,
    accountPerformances: [t212Account], now: new Date("2026-05-03"),
  };
  const series = buildHistoricalReportSeries(chartArgs, histories, eurRates, historicalRates, "alltime");
  near(series.at(-1)!.gain, 150);
  near(series.at(-1)!.fx!, 150);
  const allTimeSeries = buildAllTimeSeries(chartArgs, histories, eurRates);
  near(allTimeSeries.at(-1)!.gain, 150);
});

Deno.test("bucket-only cross-currency wallet sales record realized P/L in the sell wallet currency", () => {
  const t212 = { id: 6, kind: "t212", userId: 1, credentials: {}, createdAt: new Date(), updatedAt: new Date() } as const;
  const orders = [
    toTrading212Order(t212, {
      order: { side: "BUY", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
      fill: { id: 1, filledAt: "2026-05-02T10:05:00Z", type: "TRADE", quantity: 1, price: 100,
        walletImpact: { currency: "USD", netValue: 100, fxRate: 1, taxes: [] } },
    })!,
    toTrading212Order(t212, {
      order: { side: "SELL", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
      fill: { id: 2, filledAt: "2026-05-02T10:10:00Z", type: "TRADE", quantity: -1, price: 87.5,
        walletImpact: { currency: "EUR", netValue: 70, fxRate: 1.25, realisedProfitLoss: -10, taxes: [] } },
    })!,
  ];
  const histories = new Map([[JSON.stringify(["MU", "USD"]), { symbol: "MU", currency: "USD", splits: [], bars: [
    { date: "2026-05-02", close: 87.5 },
  ] }]]);
  const series = buildHistoricalReportSeries(
    { positions: [], orders, transactionBuckets: new Map(), bucketName: null, now: new Date("2026-05-02") },
    histories,
    new Map([["USD", 1], ["EUR", 1.25]]),
    new Map([["EUR", [{ date: "2026-05-01", factor: 1.25 }]]]),
    "alltime",
  );
  near(series.at(-1)!.gain, -12.5);
});

Deno.test("conservation of money holds across arbitrary multi-currency Trading 212 trade and FX sequences", async () => {
  const t212 = { id: 6, kind: "t212", userId: 1, credentials: {}, createdAt: new Date(), updatedAt: new Date() } as const;
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 20; trial++) {
    const csvRows: Record<string, string>[] = [
      { Action: "Deposit", ID: "d0", "Time (UTC)": "2026-01-01 09:00:00", "Gross Total": "10000", "Currency (Gross Total)": "EUR" },
    ];
    const orders: IntegrationOrder[] = [];
    let eurCash = 10000, usdCash = 0, fillId = 1;
    const fifoLots: { qty: number; price: number }[] = [];
    const openShares = () => fifoLots.reduce((sum, lot) => sum + lot.qty, 0);
    const openCostUsd = () => fifoLots.reduce((sum, lot) => sum + lot.qty * lot.price, 0);
    let price = 100, rate = 1.15;
    const priceBars: { date: string; close: number }[] = [];
    const rateRows: { date: string; factor: number }[] = [{ date: "2026-01-01", factor: rate }];
    for (let day = 2; day <= 12; day++) {
      const date = `2026-01-${String(day).padStart(2, "0")}`;
      price = Math.round((price * (0.9 + rand() * 0.2)) * 100) / 100;
      rate = Math.round((rate * (0.95 + rand() * 0.1)) * 10000) / 10000;
      priceBars.push({ date, close: price });
      rateRows.push({ date, factor: rate });
      const op = Math.floor(rand() * 5);
      if (op === 0 && eurCash >= 500) {
        const eur = 500, usd = eur * rate;
        eurCash -= eur; usdCash += usd;
        csvRows.push({ Action: "Currency conversion", ID: `fx-${day}`, "Time (UTC)": `${date} 10:00:00`,
          "Currency conversion from amount": String(eur), "Currency (Currency conversion from amount)": "EUR",
          "Currency conversion to amount": String(usd), "Currency (Currency conversion to amount)": "USD" });
      } else if (op === 1 && usdCash >= 500) {
        const usd = 500, eur = usd / rate;
        usdCash -= usd; eurCash += eur;
        csvRows.push({ Action: "Currency conversion", ID: `fx-${day}`, "Time (UTC)": `${date} 10:00:00`,
          "Currency conversion from amount": String(usd), "Currency (Currency conversion from amount)": "USD",
          "Currency conversion to amount": String(eur), "Currency (Currency conversion to amount)": "EUR" });
      } else if (op === 2 && eurCash >= 400) {
        const buyEur = 400, buyUsd = buyEur * rate, qty = buyUsd / price;
        eurCash -= buyEur; fifoLots.push({ qty, price });
        csvRows.push({ Action: "Market buy", ID: `EOF${fillId}`, "Time (UTC)": `${date} 11:00:00`, ISIN: "US1",
          "No. of shares": String(qty), "Gross Total": String(buyEur), "Currency (Gross Total)": "EUR" });
        orders.push(toTrading212Order(t212, {
          order: { side: "BUY", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
          fill: { id: fillId++, filledAt: `${date}T11:00:00Z`, type: "TRADE", quantity: qty, price,
            walletImpact: { currency: "EUR", netValue: buyEur, fxRate: rate, taxes: [] } },
        })!);
      } else if (op === 3 && usdCash >= 400) {
        const buyUsd = 400, qty = buyUsd / price;
        usdCash -= buyUsd; fifoLots.push({ qty, price });
        csvRows.push({ Action: "Market buy", ID: `EOF${fillId}`, "Time (UTC)": `${date} 11:00:00`, ISIN: "US1",
          "No. of shares": String(qty), "Gross Total": String(buyUsd), "Currency (Gross Total)": "USD" });
        orders.push(toTrading212Order(t212, {
          order: { side: "BUY", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
          fill: { id: fillId++, filledAt: `${date}T11:00:00Z`, type: "TRADE", quantity: qty, price,
            walletImpact: { currency: "USD", netValue: buyUsd, fxRate: 1, taxes: [] } },
        })!);
      } else if (op === 4 && openShares() > 0.5) {
        const qty = openShares() / 2, sellUsd = qty * price, inEur = rand() < 0.5;
        const walletCurrency = inEur ? "EUR" : "USD";
        const netValue = inEur ? sellUsd / rate : sellUsd;
        let left = qty;
        while (left > 1e-12 && fifoLots.length) {
          const take = Math.min(left, fifoLots[0].qty);
          fifoLots[0].qty -= take; left -= take;
          if (fifoLots[0].qty <= 1e-12) fifoLots.shift();
        }
        if (inEur) eurCash += netValue; else usdCash += netValue;
        csvRows.push({ Action: "Market sell", ID: `EOF${fillId}`, "Time (UTC)": `${date} 12:00:00`, ISIN: "US1",
          "No. of shares": String(qty), "Gross Total": String(netValue), "Currency (Gross Total)": walletCurrency });
        orders.push(toTrading212Order(t212, {
          order: { side: "SELL", instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" } },
          fill: { id: fillId++, filledAt: `${date}T12:00:00Z`, type: "TRADE", quantity: -qty, price,
            walletImpact: { currency: walletCurrency, netValue, fxRate: inEur ? rate : 1, realisedProfitLoss: 0, taxes: [] } },
        })!);
      }
    }
    if (!orders.length) continue;
    const ledger = buildTrading212Ledger(csvRows, new Set());
    const shares = openShares();
    const avgPrice = shares > 0 ? openCostUsd() / shares : 0;
    const positions = shares > 1e-7 ? [toTrading212Position(t212, {
      instrument: { ticker: "MU_US_EQ", currency: "USD", isin: "US1" },
      quantity: shares, averagePricePaid: avgPrice, currentPrice: price,
      walletImpact: { currency: "EUR", totalCost: 99999, currentValue: shares * price / rate, unrealizedProfitLoss: -55555, fxImpact: 1234 },
    })!] : [];
    const t212Account: IntegrationAccountPerformance = {
      ...account, integrationId: 6, currency: "EUR", deposits: 10000, withdrawals: 0, netContributions: 10000,
      totalValue: eurCash + (usdCash + shares * price) / rate, positionValue: shares * price / rate,
      investmentValue: shares * price / rate, cash: eurCash + usdCash / rate,
      ledgerCash: { EUR: eurCash, USD: usdCash }, pnl: 0, cashHistoryIncludesTrades: true,
      cashHistory: ledger.cashHistory, fundingHistory: ledger.fundingHistory.map(({ date, amount }) => ({ date, amount })),
    };
    const expectedPnlUsd = eurCash * rate + usdCash + shares * price - 10000 * rate;
    const request: typeof fetch = () => Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: 1 / rate }));
    const report = (await buildIntegratedAllTimeReport({
      positions, orders, accountPerformances: [t212Account], currency: "USD", request,
    }))!;
    ok(Math.abs(report.total.change! - expectedPnlUsd) < 1e-6, `trial ${trial} live: ${report.total.change} != ${expectedPnlUsd}`);
    const histories = new Map([[JSON.stringify(["MU", "USD"]), { symbol: "MU", currency: "USD", splits: [], bars: priceBars }]]);
    const series = buildHistoricalReportSeries(
      { positions, orders, transactionBuckets: new Map(), bucketName: null, accountPerformances: [t212Account], now: new Date("2026-01-12") },
      histories, new Map([["USD", 1], ["EUR", rate]]), new Map([["EUR", rateRows]]), "alltime",
    );
    ok(Math.abs(series.at(-1)!.gain! - expectedPnlUsd) < 1e-6, `trial ${trial} hist: ${series.at(-1)!.gain} != ${expectedPnlUsd}`);
  }
});

Deno.test("incremental daily FX and funding trackers match naive per-day recomputation across randomized multi-currency flows", () => {
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const days: string[] = [];
  for (let d = 1; d <= 90; d++) {
    days.push(new Date(Date.UTC(2026, 0, d)).toISOString().slice(0, 10));
  }
  const currencies = ["EUR", "CZK", "USD"] as const;

  for (let trial = 0; trial < 15; trial++) {
    const fundingHistory: { date: string; amount: number; allocation?: boolean }[] = [];
    const cashHistory: { date: string; currency: string; amount: number; type: string; kind?: "funding" | "fx" }[] = [];
    const fxOrders: IntegrationOrder[] = [];
    let balance = 0;

    for (let i = 0; i < days.length; i++) {
      const date = days[i];
      const r = rand();
      if (r < 0.18 || i === 0) {
        const cur = currencies[Math.floor(rand() * currencies.length)];
        const amt = Math.round((100 + rand() * 900) * 100) / 100;
        fundingHistory.push({ date, amount: amt });
        cashHistory.push({ date, currency: cur, amount: amt, type: "Deposit", kind: "funding" });
        balance += amt;
      } else if (r < 0.25 && balance > 250) {
        const cur = currencies[Math.floor(rand() * currencies.length)];
        const amt = Math.round((50 + rand() * 150) * 100) / 100;
        fundingHistory.push({ date, amount: -amt });
        cashHistory.push({ date, currency: cur, amount: -amt, type: "Withdrawal", kind: "funding" });
        balance -= amt;
      }
      if (rand() < 0.22) {
        const qty = Math.round((50 + rand() * 300) * 100) / 100;
        const dir = rand() < 0.5 ? 1 : -1;
        fxOrders.push({
          integrationId: 1,
          integrationKind: "ibkr",
          account: "A",
          ticker: rand() < 0.5 ? "EUR.USD" : "USD.CZK",
          currency: "USD",
          assetCategory: "CASH",
          quantity: dir * qty,
          price: 1.05 + rand() * 0.2,
          date: new Date(`${date}T12:00:00Z`),
        });
      }
    }

    const deposits = fundingHistory.filter((f) => f.allocation || f.amount > 0).reduce((s, f) => s + f.amount, 0);
    const withdrawals = -fundingHistory.filter((f) => !f.allocation && f.amount < 0).reduce((s, f) => s + f.amount, 0);
    const acc: IntegrationAccountPerformance = {
      ...account,
      deposits,
      withdrawals,
      fundingHistory,
      cashHistory,
    };

    const fastFx = createDailyFxTracker([acc], fxOrders);
    const fastFunding = createDailyFundingTracker([acc]);

    for (let i = 0; i < days.length; i++) {
      const date = days[i];
      const dayRates = new Map([
        ["USD", 1],
        ["EUR", 1.05 + Math.sin(i / 7 + trial) * 0.08],
        ["CZK", 0.042 + Math.cos(i / 5 + trial) * 0.004],
      ]);
      const expectedFx = accountFxPnlAtDate([acc], fxOrders, dayRates, date).reduce((s, x) => s + x.pnl, 0);
      const actualFx = fastFx(date, dayRates);
      ok(Math.abs(actualFx - expectedFx) < 1e-9, `trial ${trial} ${date} fx: ${actualFx} != ${expectedFx}`);

      const dated = datedFxAccounts([acc], date);
      const expectedFunding = accountFunding(dated, new Set([1]), dayRates);
      const topups = accountTopups(dated);
      const expectedDeposits = topups.reduce((s, t) => s + t.deposits * dayRates.get(t.currency)!, 0);
      const expectedWithdrawals = topups.reduce((s, t) => s + t.withdrawals * dayRates.get(t.currency)!, 0);
      const actualFunding = fastFunding(date, dayRates);
      ok(Math.abs(actualFunding.deposits - expectedDeposits) < 1e-9, `trial ${trial} ${date} deposits`);
      ok(Math.abs(actualFunding.withdrawals - expectedWithdrawals) < 1e-9, `trial ${trial} ${date} withdrawals`);
      ok(
        Math.abs((actualFunding.contributedCapital ?? 0) - (expectedFunding.contributedCapital ?? 0)) < 1e-9,
        `trial ${trial} ${date} capital: ${actualFunding.contributedCapital} != ${expectedFunding.contributedCapital}`,
      );
    }
  }
});
