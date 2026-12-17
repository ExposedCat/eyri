import { deepStrictEqual, equal, throws } from "node:assert/strict";
import { Database } from "@db/sqlite";
import type { Integration } from "../../database/integration.ts";
import type { IntegrationPortfolioPosition } from "../types.ts";
import { enrichContractIdentity, ibkrAdapter, readDailyPnl, syncIbkrExecutions } from "./adapter.ts";
import { ensureSchema } from "../../database/setup.ts";
import { EventEmitter } from "node:events";
import { EventName, type IBApi } from "@stoqey/ib";
import { ibkrSessions } from "./session.ts";
import { cacheIbkrStockGrants } from "./grants.ts";
import {
  buildAllTimeSeries,
  instrumentKey,
} from "../../tickers/alltime_chart.ts";

const integration: Integration = {
  id: 1,
  userId: 1,
  kind: "ibkr",
  credentials: { instanceUrl: "tcp://localhost:4001", flexQueryId: "test" },
  createdAt: new Date("2026-10-01"),
  updatedAt: new Date("2026-10-01"),
};

Deno.test("IBKR portfolio keeps contract identity during parallel enrichment and ignores other account events", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    reqManagedAccts() {
      this.emit(EventName.error, new Error("farm ready"), 2104, -1);
      this.emit(EventName.managedAccounts, "U1");
    }
    reqAccountUpdates(subscribe: boolean) {
      if (!subscribe) return;
      this.emit(EventName.updatePortfolio, { conId: 123, symbol: "AAPL", secType: "STK", currency: "USD" }, 999, 120, 119880, 100, 19980, 0, "OTHER");
      this.emit(EventName.accountDownloadEnd, "OTHER");
      this.emit(EventName.updatePortfolio, { conId: 123, symbol: "AAPL", secType: "STK", currency: "USD" }, 2, 120, 240, 100, 40, 0, "U1");
      this.emit(EventName.accountDownloadEnd, "U1");
    }
    reqContractDetails(id: number) {
      setTimeout(() => {
        this.emit(EventName.contractDetails, id, { contract: { primaryExch: "NASDAQ" }, secIdList: [{ tag: "ISIN", value: "US0378331005" }] });
        this.emit(EventName.contractDetailsEnd, id);
      }, 0);
    }
    reqPnLSingle(id: number) { this.emit(EventName.pnlSingle, id, 2, 10, 40, 0, 240); }
    cancelPnLSingle() {}
  }
  const api = new Api();
  ibkrSessions.run = async (_config, action) => await action(api as unknown as IBApi);
  try {
    const [position] = await ibkrAdapter.fetchPortfolio(db, integration);
    equal(position.account, "U1");
    equal(position.amount, 2);
    equal(position.exchange, "NASDAQ");
    equal(position.isin, "US0378331005");
    equal(position.dailyPnl, 10);
    equal(position.dailyPnlBaseline, 230);
    deepStrictEqual(api.eventNames(), []);
  } finally { ibkrSessions.run = original; db.close(); }
});

Deno.test("IBKR P/L completes on data or a terminal request error without waiting for the timeout", async () => {
  class Api extends EventEmitter {
    cancelled: number[] = [];
    reqPnLSingle(id: number) {
      this.emit(EventName.error, new Error("farm connected"), 2104, -1);
      if (id === 50_000) this.emit(EventName.pnlSingle, id, 1, 5, 1, 0, 105);
      else this.emit(EventName.error, new Error("unsupported P/L"), 200, id);
    }
    cancelPnLSingle(id: number) { this.cancelled.push(id); }
  }
  const api = new Api();
  const positions = [1, 2].map(conId => ({ conId }) as IntegrationPortfolioPosition & { conId: number });
  const result = await readDailyPnl(api as unknown as IBApi, positions, "U1", 60_000);
  equal(result.get(1)?.dailyPnl, 5);
  equal(result.has(2), false);
  deepStrictEqual(api.cancelled, [50_000, 50_001]);
  deepStrictEqual(api.eventNames(), []);
});

Deno.test("IBKR open option values use per-contract quotes and preserve broker book cost", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqAccountUpdates(subscribe: boolean) {
      if (!subscribe) return;
      this.emit(EventName.updatePortfolio, {
        conId: 123, localSymbol: "NVS   271217C00230000", secType: "OPT", currency: "USD", multiplier: 100,
      }, 1, 2.17, 217, 102, 115, 0, "U1");
      this.emit(EventName.accountDownloadEnd, "U1");
    }
    reqContractDetails(id: number) {
      this.emit(EventName.contractDetails, id, { contract: { primaryExch: "CBOE" } });
      this.emit(EventName.contractDetailsEnd, id);
    }
    reqPnLSingle(id: number) { this.emit(EventName.pnlSingle, id, 1, 5, 115, 0, 217); }
    cancelPnLSingle() {}
  }
  const api = new Api();
  ibkrSessions.run = async (_config, action) => await action(api as unknown as IBApi);
  try {
    const [position] = await ibkrAdapter.fetchPortfolio(db, integration);
    equal(position.currentPrice, 217);
    equal(position.totalNow, 217);
    equal(position.averageUnitPrice, 102);
    equal(position.totalInput, 102);
    equal(position.unrealizedPnl, 115);
    equal(position.historicalPriceMultiplier, 100);
    deepStrictEqual(api.eventNames(), []);
  } finally { ibkrSessions.run = original; db.close(); }
});

Deno.test("IBKR P/L waits for usable data after unset updates and preserves partial values", async () => {
  class Api extends EventEmitter {
    cancelled: number[] = [];
    reqPnLSingle(id: number) {
      this.emit(EventName.pnlSingle, id, 1, Number.MAX_VALUE, 0, 0, Number.MAX_VALUE);
      queueMicrotask(() => {
        this.emit(EventName.pnlSingle, id, 1, 5, 0, 0, Number.MAX_VALUE);
        this.emit(EventName.pnlSingle, id, 1, Number.MAX_VALUE, 0, 0, 105);
      });
    }
    cancelPnLSingle(id: number) { this.cancelled.push(id); }
  }
  const api = new Api();
  const result = await readDailyPnl(api as unknown as IBApi, [{ conId: 1 } as IntegrationPortfolioPosition & { conId: number }], "U1", 1000);
  deepStrictEqual(result.get(1), { dailyPnl: 5, marketValue: 105 });
  deepStrictEqual(api.cancelled, [50_000]);
  deepStrictEqual(api.eventNames(), []);
});

Deno.test("IBKR P/L accepts a first response arriving after two seconds", async () => {
  class Api extends EventEmitter {
    timer: ReturnType<typeof setTimeout> | undefined;
    reqPnLSingle(id: number) {
      this.timer = setTimeout(() => this.emit(EventName.pnlSingle, id, 1, 5, 0, 0, 105), 2100);
    }
    cancelPnLSingle() { clearTimeout(this.timer); }
  }
  const api = new Api();
  const result = await readDailyPnl(api as unknown as IBApi, [{ conId: 1 } as IntegrationPortfolioPosition & { conId: number }], "U1");
  deepStrictEqual(result.get(1), { dailyPnl: 5, marketValue: 105 });
  deepStrictEqual(api.eventNames(), []);
});

Deno.test("received IBKR shares use zero investor cost in the main portfolio instead of their broker grant valuation", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqAccountUpdates(subscribe: boolean) {
      if (!subscribe) return;
      this.emit(EventName.updatePortfolio, { conId: 123, symbol: "IBKR", secType: "STK", currency: "USD" }, 2, 120, 240, 100, 40, 0, "U1");
      this.emit(EventName.accountDownloadEnd, "U1");
    }
    reqContractDetails(id: number) {
      this.emit(EventName.contractDetails, id, { contract: { primaryExch: "NASDAQ" }, secIdList: [{ tag: "ISIN", value: "US45841N1072" }] });
      this.emit(EventName.contractDetailsEnd, id);
    }
    reqPnLSingle(id: number) { this.emit(EventName.pnlSingle, id, 2, 10, 40, 0, 240); }
    cancelPnLSingle() {}
  }
  ibkrSessions.run = async (_config, action) => await action(new Api() as unknown as IBApi);
  try {
    cacheIbkrStockGrants(db, integration, "test", { from: new Date("2026-10-01"), to: new Date("2026-10-31") },
      '<FlexQueryResponse><FlexStatement accountId="U1"><StockGrantActivities><StockGrantActivity accountId="U1" symbol="IBKR" currency="USD" reportDate="20261006" quantity="2" /></StockGrantActivities></FlexStatement></FlexQueryResponse>');
    const [position] = await ibkrAdapter.fetchPortfolio(db, integration);
    equal(position.totalInput, 0);
    equal(position.averageUnitPrice, 0);
    equal(position.totalNow, 240);
    equal(position.unrealizedPnl, 240);
    equal(position.openedAt?.toISOString().slice(0, 10), "2026-10-06");
  } finally { ibkrSessions.run = original; db.close(); }
});

Deno.test("IBKR missing P/L remains unavailable and cleans up on deadline or disconnect", async () => {
  class Api extends EventEmitter {
    cancelled = false;
    reqPnLSingle() {}
    cancelPnLSingle() { this.cancelled = true; }
  }
  for (const disconnect of [false, true]) {
    const api = new Api();
    const request = readDailyPnl(api as unknown as IBApi, [{ conId: 1 } as IntegrationPortfolioPosition & { conId: number }], "U1", disconnect ? 60_000 : 1);
    if (disconnect) api.emit(EventName.disconnected);
    equal((await request).size, 0);
    equal(api.cancelled, true);
    deepStrictEqual(api.eventNames(), []);
  }
});

Deno.test("IBKR preserves and caches the actual contract exchange and ISIN for ambiguous symbols", async () => {
  const db = new Database(":memory:");
  let calls = 0;
  class Api extends EventEmitter {
    reqContractDetails(id: number) {
      calls++;
      this.emit(EventName.contractDetails, id, { contract: { primaryExch: "LSEETF" }, secIdList: [{ tag: "ISIN", value: "IE000B9PQW54" }] });
      this.emit(EventName.contractDetailsEnd, id);
    }
  }
  const api = new Api();
  try {
    const first = { ticker: "CURE", assetCategory: "STK", conId: 583966268 } as IntegrationPortfolioPosition & { conId: number };
    await enrichContractIdentity(db, api as unknown as IBApi, [first], 100);
    equal(first.exchange, "LSEETF");
    equal(first.isin, "IE000B9PQW54");
    const second = { ticker: "CURE", assetCategory: "STK", conId: 583966268 } as IntegrationPortfolioPosition & { conId: number };
    await enrichContractIdentity(db, api as unknown as IBApi, [second], 100);
    equal(second.exchange, "LSEETF");
    equal(calls, 1);
    equal(api.listenerCount(EventName.contractDetails), 0);
  } finally { db.close(); }
});

async function setup() {
  const db = new Database(":memory:");
  await ibkrAdapter.fetchOrderHistory(db, integration);
  return db;
}

function flex(db: Database, id: string, date: string, quantity: number) {
  db.prepare(`INSERT INTO ibkr_flex_trades
    (integration_id,query_id,trade_key,ticker,date,quantity,price,currency,asset_category,synced_at)
    VALUES (1,'test',?,'VY8GTE',?,?,0.5,'EUR','WAR','2026-10-07')`).run(
    id,
    date,
    quantity,
  );
}
function execution(db: Database, id: string, date: string, quantity: number) {
  db.prepare(`INSERT INTO ibkr_executions
    (integration_id,exec_id,account,ticker,date,quantity,price,currency,asset_category,synced_at)
    VALUES (1,?,'account','VY8GTE',?,?,0.5,'EUR','WAR','2026-10-07')`).run(
    id,
    date,
    quantity,
  );
}

Deno.test("IBKR migrates stored executions and preserves broker contract multipliers on refresh", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    multiplier: number | undefined = 100;
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqExecutions(id: number) {
      this.emit(EventName.execDetails, id,
        { localSymbol: "NVS   271217C00230000", secType: "OPT", currency: "USD", multiplier: this.multiplier },
        { execId: "option-sale", acctNumber: "U1", time: "20261106 12:00:00", shares: 1, side: "SLD", price: 2.17 });
      this.emit(EventName.execDetailsEnd, id);
    }
  }
  const api = new Api();
  ibkrSessions.run = async (_config, action) => await action(api as unknown as IBApi);
  try {
    ensureSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    db.prepare("INSERT INTO integrations(id,user_id,kind,credentials_json) VALUES (1,1,'ibkr',?)")
      .run(JSON.stringify(integration.credentials));
    // Exercise an existing database whose execution table predates multipliers.
    db.exec(`CREATE TABLE ibkr_executions (
      integration_id INTEGER NOT NULL, exec_id TEXT NOT NULL, account TEXT,
      ticker TEXT NOT NULL, date TEXT NOT NULL, quantity REAL NOT NULL, price REAL,
      currency TEXT, asset_category TEXT, synced_at TEXT NOT NULL,
      PRIMARY KEY (integration_id, exec_id))`);
    execution(db, "legacy", "2026-10-07", 1);
    for (const multiplier of [100, 10, undefined]) {
      api.multiplier = multiplier;
      await syncIbkrExecutions(db);
      const orders = await ibkrAdapter.fetchOrderHistory(db, integration);
      equal(orders.length, 2);
      equal(orders[0].contractMultiplier, undefined);
      equal(orders[1].contractMultiplier, multiplier ?? 10);
      equal(orders[1].price, 2.17 * (multiplier ?? 10));
      equal(orders[1].historicalPriceMultiplier, multiplier ?? 10);
      equal(orders[1].quantity, -1);
    }
    deepStrictEqual(api.eventNames(), []);
  } finally { ibkrSessions.run = original; db.close(); }
});

Deno.test("IBKR execution sync captures CommissionReport callbacks and preserves known commissions", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    emitCommission = true;
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqExecutions(id: number) {
      this.emit(EventName.execDetails, id,
        { symbol: "SMH", secType: "STK", currency: "USD" },
        { execId: "smh-1", acctNumber: "U1", time: "20261127 16:00:00", shares: 18, side: "BOT", price: 78.45 });
      this.emit(EventName.execDetails, id,
        { symbol: "SMH", secType: "STK", currency: "USD" },
        { execId: "smh-2", acctNumber: "U1", time: "20261127 16:00:01", shares: 1, side: "BOT", price: 78.44 });
      this.emit(EventName.execDetailsEnd, id);
      if (this.emitCommission) {
        queueMicrotask(() => {
          this.emit(EventName.commissionReport, { execId: "smh-1", commission: 4, currency: "USD" });
          this.emit(EventName.commissionReport, { execId: "smh-2", commission: Number.MAX_VALUE, currency: "USD" });
        });
      }
    }
  }
  const api = new Api();
  ibkrSessions.run = async (_config, action) => await action(api as unknown as IBApi);
  try {
    ensureSchema(db);
    db.exec("INSERT INTO users(user_id) VALUES (1)");
    db.prepare("INSERT INTO integrations(id,user_id,kind,credentials_json) VALUES (1,1,'ibkr',?)")
      .run(JSON.stringify(integration.credentials));
    await syncIbkrExecutions(db);
    let orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    equal(orders.length, 2);
    deepStrictEqual(orders[0].commission, { amount: -4, currency: "USD" });
    equal(orders[1].commission, undefined);

    // A later sync without CommissionReport must preserve previously saved commissions.
    api.emitCommission = false;
    await syncIbkrExecutions(db);
    orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    deepStrictEqual(orders[0].commission, { amount: -4, currency: "USD" });
    deepStrictEqual(api.eventNames(), []);
  } finally { ibkrSessions.run = original; db.close(); }
});

Deno.test("IBKR preserves separate identical Flex warrant purchases and the chart matches the full holding", async () => {
  const db = await setup();
  try {
    flex(db, "fill-1", "2026-10-01", 100);
    flex(db, "fill-2", "2026-10-01", 100);
    const orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    equal(orders.length, 2);
    equal(orders.reduce((sum, order) => sum + order.quantity, 0), 200);
    const series = buildAllTimeSeries(
      {
        orders,
        positions: [{
          integrationId: 1,
          integrationKind: "ibkr",
          account: "account",
          ticker: "VY8GTE",
          currency: "EUR",
          assetCategory: "WAR",
          amount: 200,
          currentPrice: 0.6,
          averageUnitPrice: 0.5,
          totalInput: 100,
          totalNow: 120,
          unrealizedPnl: 20,
          realizedPnl: null,
          dailyPnl: null,
          dailyPnlPercentage: null,
          dailyPnlBaseline: null,
          openedAt: new Date("2026-10-01"),
        }],
        transactionBuckets: new Map(),
        bucketName: null,
        now: new Date("2026-10-07"),
      },
      new Map([[instrumentKey(orders[0]), {
        symbol: "VONTOBEL:DE000VY8GTE6",
        currency: "EUR",
        splits: [],
        bars: [{ date: "2026-10-01", close: 0.5 }, {
          date: "2026-10-06",
          close: 0.6,
        }],
      }]]),
      new Map([["EUR", 1]]),
    );
    equal(series.at(-1)!.percentage, null);
    equal(series.at(-1)!.gain, 20);
  } finally {
    db.close();
  }
});

Deno.test("IBKR preserves identical recent executions while excluding execution rows covered by Flex", async () => {
  const db = await setup();
  try {
    flex(db, "old-1", "2026-10-01", 100);
    flex(db, "old-2", "2026-10-01", 100);
    execution(db, "already-in-flex-1", "2026-10-01", 100);
    execution(db, "already-in-flex-2", "2026-10-01", 100);
    execution(db, "new-1", "2026-10-07", 100);
    execution(db, "new-2", "2026-10-07", 100);
    const orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    equal(orders.length, 4);
    equal(orders.reduce((sum, order) => sum + order.quantity, 0), 400);
    deepStrictEqual(
      orders.map((order) => order.date.toISOString().slice(0, 10)),
      ["2026-10-01", "2026-10-01", "2026-10-07", "2026-10-07"],
    );
  } finally {
    db.close();
  }
});

Deno.test("IBKR chart history refreshes intraday round trips even when the holding quantity is unchanged", async () => {
  const db = await setup();
  const original = ibkrSessions.run, clock = Date.now;
  let now = Date.parse("2026-10-07T12:00:00Z"), requests = 0;
  Date.now = () => now;
  class Api extends EventEmitter {
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqExecutions(id: number) {
      requests++;
      for (const [execId, side, price] of [["buy", "BOT", .5], ["sell", "SLD", .6]] as const) {
        this.emit(EventName.execDetails, id, { localSymbol: "VY8GTE", secType: "WAR", currency: "EUR" },
          { execId, acctNumber: "U1", time: "20261007 11:00:00", shares: 100, side, price });
      }
      this.emit(EventName.execDetailsEnd, id);
    }
  }
  ibkrSessions.run = async (_config, action) => {
    await Promise.resolve();
    return await action(new Api() as unknown as IBApi);
  };
  try {
    flex(db, "old", "2026-10-01", 100);
    const [first, concurrent] = await Promise.all([
      ibkrAdapter.fetchOrderHistory(db, integration, { recent: true }),
      ibkrAdapter.fetchOrderHistory(db, integration, { recent: true }),
    ]);
    equal(requests, 1);
    deepStrictEqual(first, concurrent);
    equal(first.length, 3);
    equal(first.reduce((sum, order) => sum + order.quantity, 0), 100);
    await ibkrAdapter.fetchOrderHistory(db, integration, { recent: true });
    equal(requests, 1);
    now += 15_001;
    await ibkrAdapter.fetchOrderHistory(db, integration, { recent: true });
    equal(requests, 2);
    await ibkrAdapter.fetchOrderHistory(db, integration, { refresh: true });
    equal(requests, 3);
  } finally { ibkrSessions.run = original; Date.now = clock; db.close(); }
});

Deno.test("IBKR preserves identical buys and sells when only execution history is available", async () => {
  const db = await setup();
  try {
    execution(db, "buy-1", "2026-10-06", 100);
    execution(db, "buy-2", "2026-10-06", 100);
    execution(db, "sell-1", "2026-10-07", -100);
    execution(db, "sell-2", "2026-10-07", -100);
    const orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    deepStrictEqual(orders.map((order) => order.quantity), [
      100,
      100,
      -100,
      -100,
    ]);
  } finally {
    db.close();
  }
});

Deno.test("incomplete VY8GTE history reports the actual recorded and live quantities", async () => {
  const db = await setup();
  try {
    execution(db, "first", "2026-10-07", 230);
    execution(db, "second", "2026-10-07", 2300);
    execution(db, "third", "2026-10-07", 720);
    const orders = await ibkrAdapter.fetchOrderHistory(db, integration);
    equal(orders.reduce((sum, order) => sum + order.quantity, 0), 3250);
    throws(() =>
      buildAllTimeSeries(
        {
          orders,
          positions: [{
            integrationId: 1,
            integrationKind: "ibkr",
            account: "account",
            ticker: "VY8GTE",
            currency: "EUR",
            assetCategory: "WAR",
            amount: 3299,
            currentPrice: 0.2828,
            averageUnitPrice: 904.6900484 / 3299,
            totalInput: 904.6900484,
            totalNow: 3299 * 0.2828,
            unrealizedPnl: null,
            realizedPnl: null,
            dailyPnl: null,
            dailyPnlPercentage: null,
            dailyPnlBaseline: null,
            openedAt: null,
          }],
          transactionBuckets: new Map(),
          bucketName: null,
          now: new Date("2026-10-07"),
        },
        new Map([[instrumentKey(orders[0]), {
          symbol: "VONTOBEL:DE000VY8GTE6",
          currency: "EUR",
          splits: [],
          bars: [{ date: "2026-10-06", close: 0.27 }],
        }]]),
        new Map([["EUR", 1]]),
      ), {
      message:
        "Cannot build VY8GTE chart: trade history shows 3250 held, but the broker reports 3299.",
    });
  } finally {
    db.close();
  }
});

Deno.test("IBKR detects DRIP from gateway exchange, preserves it across Flex import, and matches historical dividend payouts", async () => {
  const db = await setup();
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqExecutions(id: number) {
      this.emit(EventName.execDetails, id, { symbol: "IBM", secType: "STK", currency: "USD", exchange: "IBDRIPUS" }, {
        execId: "0000f993.drip1",
        acctNumber: "U1",
        time: "20261211 09:34:41 US/Eastern",
        exchange: "IBDRIPUS",
        shares: 0.0427,
        side: "BOT",
        price: 281.79,
      });
      this.emit(EventName.execDetails, id, { symbol: "IBM", secType: "STK", currency: "USD", exchange: "IBDRIPUS" }, {
        execId: "0000f993.drip2",
        acctNumber: "U1",
        time: "20261211 10:00:41 US/Eastern",
        exchange: "IBDRIPUS",
        shares: 0.0001,
        side: "BOT",
        price: 275.415,
      });
      this.emit(EventName.commissionReport, { execId: "0000f993.drip1", commission: 0.012033, currency: "USD" });
      this.emit(EventName.commissionReport, { execId: "0000f993.drip2", commission: -0.011818, currency: "USD" });
      this.emit(EventName.execDetailsEnd, id);
    }
  }
  ibkrSessions.run = async (_config, action) => {
    await Promise.resolve();
    return await action(new Api() as unknown as IBApi);
  };
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ibkr_funding_batches (
      integration_id INTEGER NOT NULL, query_id TEXT NOT NULL, from_date TEXT NOT NULL,
      to_date TEXT NOT NULL, payload TEXT NOT NULL, fetched_at REAL NOT NULL,
      PRIMARY KEY (integration_id, query_id, from_date, to_date))`);
    db.prepare("INSERT INTO ibkr_funding_batches VALUES (?,?,?,?,?,?)").run(
      1,
      "test",
      "2026-01-01T00:00:00.000Z",
      "2026-12-10T00:00:00.000Z",
      JSON.stringify({
        accountId: "U1",
        currency: "USD",
        openedAt: "2026-01-01T00:00:00.000Z",
        from: "2026-01-01T00:00:00.000Z",
        through: "2026-12-10T00:00:00.000Z",
        deposits: 0,
        withdrawals: 0,
        cashHistory: [
          { date: "2026-09-10", currency: "USD", amount: 17.14, type: "Dividends", reference: "1001" },
          { date: "2026-09-10", currency: "USD", amount: -5.14, type: "Withholding Tax", reference: "1002" },
        ],
      }),
      Date.now(),
    );
    db.prepare(`INSERT INTO ibkr_flex_trades
      (integration_id, query_id, trade_key, ticker, date, quantity, price, currency, asset_category, commission, commission_currency, synced_at)
      VALUES (1, 'test', ?, ?, ?, ?, ?, 'USD', 'STK', ?, 'USD', '2026-12-10T00:00:00Z')`)
      .run("ibm-sep-drip", "IBM", "2026-09-11", 0.0507, 236.38, -0.011984618);
    db.prepare(`INSERT INTO ibkr_flex_trades
      (integration_id, query_id, trade_key, ticker, date, quantity, price, currency, asset_category, commission, commission_currency, synced_at)
      VALUES (1, 'test', ?, ?, ?, ?, ?, 'USD', 'STK', ?, 'USD', '2026-12-10T00:00:00Z')`)
      .run("ibm-manual", "IBM", "2026-09-11", 4, 250, -1);

    const liveOrders = await ibkrAdapter.fetchOrderHistory(db, integration, { refresh: true });
    deepStrictEqual(
      liveOrders.map((order) => ({
        date: order.date.toISOString().slice(0, 10),
        quantity: order.quantity,
        reinvestment: Boolean(order.reinvestment),
      })),
      [
        { date: "2026-09-11", quantity: 0.0507, reinvestment: true },
        { date: "2026-09-11", quantity: 4, reinvestment: false },
        { date: "2026-12-11", quantity: 0.0427, reinvestment: true },
        { date: "2026-12-11", quantity: 0.0001, reinvestment: true },
      ],
    );

    db.prepare(`INSERT INTO ibkr_flex_trades
      (integration_id, query_id, trade_key, ticker, date, quantity, price, currency, asset_category, commission, commission_currency, synced_at)
      VALUES (1, 'test', ?, ?, ?, ?, ?, 'USD', 'STK', ?, 'USD', '2026-12-12T00:00:00Z')`)
      .run("ibm-dec-drip-1", "IBM", "2026-12-11", 0.0427, 281.79, -0.012033);
    db.prepare(`INSERT INTO ibkr_flex_trades
      (integration_id, query_id, trade_key, ticker, date, quantity, price, currency, asset_category, commission, commission_currency, synced_at)
      VALUES (1, 'test', ?, ?, ?, ?, ?, 'USD', 'STK', ?, 'USD', '2026-12-12T00:00:00Z')`)
      .run("ibm-dec-drip-2", "IBM", "2026-12-11", 0.0001, 275.415, 0.011818);

    const afterFlexOrders = await ibkrAdapter.fetchOrderHistory(db, integration);
    deepStrictEqual(
      afterFlexOrders.map((order) => ({
        date: order.date.toISOString().slice(0, 10),
        quantity: order.quantity,
        reinvestment: Boolean(order.reinvestment),
      })),
      [
        { date: "2026-09-11", quantity: 0.0507, reinvestment: true },
        { date: "2026-09-11", quantity: 4, reinvestment: false },
        { date: "2026-12-11", quantity: 0.0427, reinvestment: true },
        { date: "2026-12-11", quantity: 0.0001, reinvestment: true },
      ],
    );
  } finally {
    ibkrSessions.run = original;
    db.close();
  }
});

Deno.test("IBKR open holdings use FIFO remaining lot cost after partial sales instead of broker average cost", async () => {
  const db = new Database(":memory:");
  const original = ibkrSessions.run;
  class Api extends EventEmitter {
    reqManagedAccts() { this.emit(EventName.managedAccounts, "U1"); }
    reqAccountUpdates(subscribe: boolean) {
      if (!subscribe) return;
      this.emit(EventName.updatePortfolio, { conId: 500, symbol: "ACME", secType: "STK", currency: "USD" }, 1, 6, 6, 5.8, 0.2, 0.8, "U1");
      this.emit(EventName.accountDownloadEnd, "U1");
    }
    reqContractDetails(id: number) {
      this.emit(EventName.contractDetails, id, { contract: { primaryExch: "NASDAQ" } });
      this.emit(EventName.contractDetailsEnd, id);
    }
    reqPnLSingle(id: number) { this.emit(EventName.pnlSingle, id, 1, 0, 0.2, 0.8, 6); }
    cancelPnLSingle() {}
  }
  ibkrSessions.run = async (_config, action) => await action(new Api() as unknown as IBApi);
  try {
    db.exec(`CREATE TABLE ibkr_flex_trades (
      integration_id INTEGER NOT NULL,
      query_id TEXT NOT NULL,
      trade_key TEXT NOT NULL,
      ticker TEXT NOT NULL,
      date TEXT NOT NULL,
      quantity REAL NOT NULL,
      price REAL,
      currency TEXT NOT NULL,
      asset_category TEXT,
      commission REAL,
      commission_currency TEXT,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (integration_id, query_id, trade_key)
    )`);
    const insert = db.prepare(`INSERT INTO ibkr_flex_trades
      (integration_id, query_id, trade_key, ticker, date, quantity, price, currency, asset_category, commission, commission_currency, synced_at)
      VALUES (1, 'test', ?, 'ACME', ?, ?, ?, 'USD', 'STK', 0, 'USD', '2026-01-04T00:00:00Z')`);
    insert.run("b1", "2026-01-01", 1, 5);
    insert.run("b2", "2026-01-02", 4, 6);
    insert.run("s1", "2026-01-03", -4, 6);

    const [position] = await ibkrAdapter.fetchPortfolio(db, integration);
    equal(position.amount, 1);
    equal(position.averageUnitPrice, 6);
    equal(position.totalInput, 6);
    equal(position.totalNow, 6);
    equal(position.unrealizedPnl, 0);
    equal(position.openedAt?.toISOString().slice(0, 10), "2026-01-02");
  } finally {
    ibkrSessions.run = original;
    db.close();
  }
});
