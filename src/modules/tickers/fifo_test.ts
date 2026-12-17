import { equal, match, ok } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { createBucket, moveTransactionToBucket } from "../database/bucket.ts";
import { createIntegration } from "../database/integration.ts";
import { ensureSchema } from "../database/setup.ts";
import { toTrading212Order, toTrading212Position } from "../integrations/trading212/adapter.ts";
import type { IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import { ensureWebSchema } from "../web/auth.ts";
import { analyzeTickerTrades, loadUserTickerContext } from "../web/portfolio.ts";
import { loadAllTimeDataset } from "./alltime_chart.ts";
import { applyFifoPositionCostBasis, readSplitsByTicker } from "./fifo.ts";
import { buildHistoricalReportSeries } from "./historical_report.ts";
import {
  buildIntegratedAllTimeReport,
  buildIntegratedPerformanceList,
  buildIntegratedSoldPerformanceList,
  buildIntegratedSoldPerformances,
  getOrderTransactionKey,
} from "./portfolio.ts";
import { fetchPortfolioView } from "./portfolio_view.ts";

const near = (actual: number | null | undefined, expected: number, epsilon = 1e-6) => {
  ok(typeof actual === "number" && Number.isFinite(actual), `expected finite number, got ${actual}`);
  ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} to be within ${epsilon} of ${expected}`);
};

function required<T>(value: T | null | undefined): T {
  ok(value !== null && value !== undefined);
  return value;
}

function makeOrder(
  quantity: number,
  price: number,
  date: string,
  extra: Partial<IntegrationOrder> = {},
): IntegrationOrder {
  return {
    integrationId: 1,
    integrationKind: "ibkr",
    account: "U1",
    ticker: "ACME",
    date: new Date(`${date}T12:00:00Z`),
    quantity,
    price,
    currency: "USD",
    assetCategory: "STK",
    ...extra,
  };
}

function makeAverageCostPosition(
  amount: number,
  averageUnitPrice: number,
  currentPrice: number,
  extra: Partial<IntegrationPortfolioPosition> = {},
): IntegrationPortfolioPosition {
  const totalInput = amount * averageUnitPrice;
  const totalNow = amount * currentPrice;
  return {
    integrationId: 1,
    integrationKind: "ibkr",
    account: "U1",
    ticker: "ACME",
    amount,
    averageUnitPrice,
    currentPrice,
    currency: "USD",
    assetCategory: "STK",
    totalInput,
    totalNow,
    unrealizedPnl: totalNow - totalInput,
    realizedPnl: null,
    dailyPnl: null,
    dailyPnlPercentage: null,
    dailyPnlBaseline: null,
    openedAt: new Date("2026-01-01T12:00:00Z"),
    ...extra,
  };
}

Deno.test("FIFO partial sale: buy 1x$5, buy 4x$6, sell 4x$6 -> $1 realized profit and 1x$6 left at 0%", async () => {
  const orders = [
    makeOrder(1, 5, "2026-01-01"),
    makeOrder(4, 6, "2026-01-02"),
    makeOrder(-4, 6, "2026-01-03"),
  ];
  // Broker reports average cost (1*5 + 4*6) / 5 = $5.80 for the 1 remaining share.
  const brokerPosition = makeAverageCostPosition(1, 5.8, 6);

  const [fifoPosition] = applyFifoPositionCostBasis([brokerPosition], orders);
  near(fifoPosition.averageUnitPrice, 6);
  near(fifoPosition.totalInput, 6);
  near(fifoPosition.totalNow, 6);
  near(fifoPosition.unrealizedPnl, 0);
  equal(fifoPosition.openedAt?.toISOString().slice(0, 10), "2026-01-02");

  const sold = buildIntegratedSoldPerformances(orders);
  equal(sold.length, 1);
  near(sold[0].cost, 23);
  near(sold[0].proceeds, 24);
  near(sold[0].realizedPnl, 1);
  near(sold[0].realizedPercentageChange, (1 / 23) * 100);

  const perfText = await buildIntegratedPerformanceList({
    positions: [fifoPosition],
    formatTicker: (ticker) => ticker,
  });
  match(perfText, /ACME 0\.00% \$0\.00/);

  const soldText = await buildIntegratedSoldPerformanceList({
    orders,
    formatTicker: (ticker) => ticker,
  });
  match(soldText, /ACME \+4\.35% \+\$1\.00/);

  const alltime = required(await buildIntegratedAllTimeReport({
    positions: [fifoPosition],
    orders,
  }));
  near(alltime.total.change, 1);

  const histories = new Map([[
    JSON.stringify(["ACME", "USD"]),
    {
      symbol: "ACME",
      currency: "USD",
      splits: [],
      bars: [
        { date: "2026-01-01", close: 5 },
        { date: "2026-01-02", close: 6 },
        { date: "2026-01-03", close: 6 },
      ],
    },
  ]]);
  const rates = new Map([["USD", 1]]);
  const histArgs = {
    positions: [fifoPosition],
    orders,
    transactionBuckets: new Map<string, string>(),
    bucketName: null,
    now: new Date("2026-01-03T12:00:00Z"),
  };
  const perfSeries = buildHistoricalReportSeries(histArgs, histories, rates, new Map(), "perf");
  near(perfSeries.at(-1)?.gain, 0);
  near(perfSeries.at(-1)?.percentage, 0);
  const alltimeSeries = buildHistoricalReportSeries(histArgs, histories, rates, new Map(), "alltime");
  near(alltimeSeries.at(-1)?.gain, 1);

  const analysis = analyzeTickerTrades(orders, {
    currency: "USD",
    rates,
    currentUnitValue: 6,
    through: "2026-01-03",
  });
  near(analysis.trades[0].pnl, 1);
  near(analysis.trades[0].returnPct, 20);
  near(analysis.trades[1].pnl, 0);
  near(analysis.trades[1].returnPct, 0);
  near(analysis.trades[2].pnl, 1);
  near(analysis.trades[2].returnPct, (1 / 23) * 100);
  near(analysis.realized?.shares, 4);
  near(analysis.realized?.averageBuyPrice, 5.75);
  near(analysis.realized?.averageSellPrice, 6);
  near(analysis.realized?.cost, 23);
  near(analysis.realized?.proceeds, 24);
  near(analysis.realized?.pnl, 1);
  near(analysis.realized?.returnPct, (1 / 23) * 100);
});

Deno.test("Trading 212 walletImpact uses FIFO instead of broker average-cost realisedProfitLoss and totalCost", async () => {
  const integration = {
    id: 7,
    kind: "t212",
    userId: 1,
    credentials: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  } as const;

  const orders = [
    required(toTrading212Order(integration, {
      order: { side: "BUY", instrument: { ticker: "ACME_US_EQ", currency: "USD" } },
      fill: {
        id: 1,
        filledAt: "2026-01-01T12:00:00Z",
        type: "TRADE",
        quantity: 1,
        price: 5,
        walletImpact: { currency: "EUR", netValue: 5, fxRate: 1, taxes: [] },
      },
    })),
    required(toTrading212Order(integration, {
      order: { side: "BUY", instrument: { ticker: "ACME_US_EQ", currency: "USD" } },
      fill: {
        id: 2,
        filledAt: "2026-01-02T12:00:00Z",
        type: "TRADE",
        quantity: 4,
        price: 6,
        walletImpact: { currency: "EUR", netValue: 24, fxRate: 1, taxes: [] },
      },
    })),
    required(toTrading212Order(integration, {
      order: { side: "SELL", instrument: { ticker: "ACME_US_EQ", currency: "USD" } },
      fill: {
        id: 3,
        filledAt: "2026-01-03T12:00:00Z",
        type: "TRADE",
        quantity: 4,
        price: 6,
        walletImpact: {
          currency: "EUR",
          netValue: 24,
          fxRate: 1,
          // Trading 212 reports average-cost realized P/L: 4 * (6 - 5.8) = 0.80.
          realisedProfitLoss: 0.8,
          taxes: [],
        },
      },
    })),
  ];
  const brokerPosition = required(toTrading212Position(integration, {
    instrument: { ticker: "ACME_US_EQ", currency: "USD" },
    quantity: 1,
    averagePricePaid: 5.8,
    currentPrice: 6,
    createdAt: "2026-01-01T12:00:00Z",
    walletImpact: {
      currency: "EUR",
      totalCost: 5.8,
      currentValue: 6,
      unrealizedProfitLoss: 0.2,
    },
  }));

  const sold = buildIntegratedSoldPerformances(orders);
  equal(sold[0].currency, "EUR");
  near(sold[0].cost, 23);
  near(sold[0].proceeds, 24);
  near(sold[0].realizedPnl, 1);

  const [fifoPosition] = applyFifoPositionCostBasis([brokerPosition], orders);
  near(fifoPosition.averageUnitPrice, 6);
  near(fifoPosition.totalInput, 6);
  near(fifoPosition.unrealizedPnl, 0);
  near(fifoPosition.brokerValuations?.[0].totalInput, 6);
  near(fifoPosition.brokerValuations?.[0].unrealizedPnl, 0);
  equal(fifoPosition.openedAt?.toISOString().slice(0, 10), "2026-01-02");

  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    ensureWebSchema(db);
    db.exec("INSERT INTO users (user_id, currency) VALUES (1, 'EUR')");
    const created = required(createIntegration({
      database: db,
      userId: 1,
      kind: "t212",
      credentials: { apiKey: "k", secretKey: "s" },
    }).data);
    const dbOrders = orders.map((order) => ({ ...order, integrationId: created.id }));
    const dbPosition = { ...brokerPosition, integrationId: created.id };
    const view: typeof fetchPortfolioView = (d, id, bucket, opts) =>
      fetchPortfolioView(d, id, bucket, opts, {
        portfolio: async () => [dbPosition],
        orders: async () => dbOrders,
        history: async () => dbOrders,
      });
    const ctx = await loadUserTickerContext(db, 1, "ACME", {
      view,
      request: () => Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: 1 })),
      chart: loadAllTimeDataset,
      rsuQuotes: async () => new Map(),
    });
    near(ctx?.position?.averagePrice, 6);
    near(ctx?.position?.cost, 6);
    near(ctx?.position?.pnl, 0);
    near(ctx?.position?.returnPct, 0);
    near(ctx?.realized?.cost, 23);
    near(ctx?.realized?.proceeds, 24);
    near(ctx?.realized?.pnl, 1);
    near(ctx?.realized?.returnPct, (1 / 23) * 100);
  } finally {
    db.close();
  }
});

Deno.test("FIFO handles post-sale buys, full close reset, splits, buckets, and unreconciled history", async () => {
  // Partial sale followed by another buy keeps FIFO basis: [1@$6, 1@$10] -> avg $8.
  const followUpOrders = [
    makeOrder(1, 5, "2026-01-01"),
    makeOrder(4, 6, "2026-01-02"),
    makeOrder(-4, 6, "2026-01-03"),
    makeOrder(1, 10, "2026-01-04"),
  ];
  const [followUp] = applyFifoPositionCostBasis([makeAverageCostPosition(2, 7.9, 10)], followUpOrders);
  near(followUp.totalInput, 16);
  near(followUp.averageUnitPrice, 8);
  near(followUp.unrealizedPnl, 4);

  // Full close resets position: no partial sale in current holding, so broker cost is preserved.
  const fullCloseOrders = [
    makeOrder(1, 5, "2026-01-01"),
    makeOrder(-1, 7, "2026-01-02"),
    makeOrder(2, 10, "2026-01-03"),
  ];
  const [fullClose] = applyFifoPositionCostBasis([makeAverageCostPosition(2, 10.25, 11)], fullCloseOrders);
  near(fullClose.totalInput, 20.5);
  near(fullClose.averageUnitPrice, 10.25);

  // Unreconciled history (missing older buy) safely preserves broker cost basis.
  const incompleteOrders = [
    makeOrder(2, 6, "2026-01-02"),
    makeOrder(-1, 6, "2026-01-03"),
  ];
  const [unreconciled] = applyFifoPositionCostBasis([makeAverageCostPosition(5, 5.5, 6)], incompleteOrders);
  near(unreconciled.totalInput, 27.5);
  near(unreconciled.averageUnitPrice, 5.5);

  // Stock split between buys and partial sale reconciles via yahoo_splits.
  const db = new Database(":memory:");
  try {
    ensureSchema(db);
    db.exec(`
      INSERT INTO users (user_id) VALUES (1);
      CREATE TABLE yahoo_splits (symbol TEXT NOT NULL, date TEXT NOT NULL, ratio REAL NOT NULL, PRIMARY KEY(symbol, date));
      INSERT INTO yahoo_splits (symbol, date, ratio) VALUES ('SPLT', '2026-01-03', 10);
    `);
    const splitOrders = [
      makeOrder(1, 50, "2026-01-01", { ticker: "SPLT" }),
      makeOrder(4, 60, "2026-01-02", { ticker: "SPLT" }),
      makeOrder(-40, 6, "2026-01-04", { ticker: "SPLT" }),
    ];
    const splitPos = makeAverageCostPosition(10, 5.8, 6, { ticker: "SPLT" });
    const splitsByTicker = readSplitsByTicker(db, [splitPos]);
    const [afterSplit] = applyFifoPositionCostBasis([splitPos], splitOrders, { splitsByTicker });
    near(afterSplit.totalInput, 60);
    near(afterSplit.averageUnitPrice, 6);
    near(afterSplit.unrealizedPnl, 0);

    // Excluded bucket subtracts from FIFO live position so unbucketed remainder stays FIFO.
    createIntegration({ database: db, userId: 1, kind: "ibkr", credentials: {} });
    await createBucket({ database: db, userId: 1, name: "Side" });
    const bucketOrders = [
      makeOrder(1, 5, "2026-01-01"),
      makeOrder(2, 6, "2026-01-02"),
      makeOrder(2, 7, "2026-01-03"),
      makeOrder(-2, 8, "2026-01-04"),
    ];
    await moveTransactionToBucket({
      database: db,
      userId: 1,
      bucketName: "Side",
      transactionKey: getOrderTransactionKey(bucketOrders[2]),
    });
    const view = await fetchPortfolioView(db, 1, null, { history: true }, {
      portfolio: async () => [makeAverageCostPosition(3, 6.2, 6)],
      orders: async () => bucketOrders,
      history: async () => bucketOrders,
    });
    equal(view.positions.length, 1);
    near(view.positions[0].amount, 1);
    near(view.positions[0].totalInput, 6);
    near(view.positions[0].averageUnitPrice, 6);
    near(view.positions[0].unrealizedPnl, 0);
  } finally {
    db.close();
  }
});

Deno.test("FIFO realized + unrealized conserves money across randomized buy/sell sequences with fees and EUR wallets", () => {
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const t212 = {
    id: 2,
    kind: "t212",
    userId: 1,
    credentials: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  } as const;

  for (let trial = 0; trial < 40; trial++) {
    const useWallet = trial % 2 === 1;
    const orders: IntegrationOrder[] = [];
    let held = 0;
    let totalBuySpend = 0;
    let totalSellProceeds = 0;
    let price = 10 + rand() * 50;
    let fx = 0.8 + rand() * 0.4;

    for (let day = 1; day <= 15; day++) {
      const date = `2026-01-${String(day).padStart(2, "0")}`;
      price = Math.round(Math.max(1, price * (0.85 + rand() * 0.3)) * 100) / 100;
      fx = Math.round(Math.max(0.5, fx * (0.95 + rand() * 0.1)) * 10000) / 10000;
      const buy = held < 1 || rand() < 0.6;
      if (buy) {
        const qty = Math.floor(1 + rand() * 5);
        const fee = Math.round(rand() * 200) / 100;
        if (useWallet) {
          const netValue = (qty * price) / fx + fee;
          totalBuySpend += netValue;
          orders.push(required(toTrading212Order(t212, {
            order: { side: "BUY", instrument: { ticker: "ACME_US_EQ", currency: "USD" } },
            fill: {
              id: day,
              filledAt: `${date}T12:00:00Z`,
              type: "TRADE",
              quantity: qty,
              price,
              walletImpact: {
                currency: "EUR",
                netValue,
                fxRate: fx,
                taxes: fee ? [{ name: "CURRENCY_CONVERSION_FEE", quantity: -fee, currency: "EUR" }] : [],
              },
            },
          })));
        } else {
          totalBuySpend += qty * price + fee;
          orders.push(makeOrder(qty, price, date, {
            commission: { amount: -fee, currency: "USD" },
          }));
        }
        held += qty;
      } else {
        const qty = Math.max(1, Math.min(held, Math.floor(1 + rand() * held)));
        const fee = Math.round(rand() * 200) / 100;
        if (useWallet) {
          const netValue = Math.max(0.01, (qty * price) / fx - fee);
          totalSellProceeds += netValue;
          orders.push(required(toTrading212Order(t212, {
            order: { side: "SELL", instrument: { ticker: "ACME_US_EQ", currency: "USD" } },
            fill: {
              id: day,
              filledAt: `${date}T12:00:00Z`,
              type: "TRADE",
              quantity: qty,
              price,
              walletImpact: {
                currency: "EUR",
                netValue,
                fxRate: fx,
                realisedProfitLoss: -9999,
                taxes: fee ? [{ name: "CURRENCY_CONVERSION_FEE", quantity: -fee, currency: "EUR" }] : [],
              },
            },
          })));
        } else {
          totalSellProceeds += qty * price - fee;
          orders.push(makeOrder(-qty, price, date, {
            commission: { amount: -fee, currency: "USD" },
          }));
        }
        held -= qty;
      }
    }

    const sold = buildIntegratedSoldPerformances(orders);
    const realized = sold.reduce((sum, item) => sum + item.realizedPnl, 0);
    let unrealized = 0;
    let openValue = 0;
    if (held > 0) {
      const livePos = useWallet
        ? required(toTrading212Position(t212, {
          instrument: { ticker: "ACME_US_EQ", currency: "USD" },
          quantity: held,
          averagePricePaid: 999,
          currentPrice: price,
          walletImpact: {
            currency: "EUR",
            totalCost: 99999,
            currentValue: (held * price) / fx,
            unrealizedProfitLoss: -99999,
          },
        }))
        : makeAverageCostPosition(held, 999, price);
      const hasSells = orders.some((order) => order.quantity < 0);
      if (hasSells) {
        const [fifo] = applyFifoPositionCostBasis([livePos], orders);
        const walletVal = fifo.brokerValuations?.[0];
        if (useWallet ? walletVal?.totalInput !== 99999 : fifo.totalInput !== held * 999) {
          openValue = required(useWallet ? walletVal?.totalNow : fifo.totalNow);
          unrealized = required(useWallet ? walletVal?.unrealizedPnl : fifo.unrealizedPnl);
          near(realized + unrealized, totalSellProceeds + openValue - totalBuySpend, 1e-6);
        }
      }
    } else {
      near(realized, totalSellProceeds - totalBuySpend, 1e-6);
    }
  }
});
