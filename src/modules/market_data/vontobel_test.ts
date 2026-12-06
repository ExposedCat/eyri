import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { Database } from "@db/sqlite";
import {
  fetchVontobelHistory,
  fetchVontobelQuote,
  enrichPortfolioWithVontobelQuotes,
  VontobelHistoryCache,
  VontobelQuoteCache,
  vontobelIsin,
} from "./vontobel.ts";
import { YahooHistoryCache } from "./yahoo.ts";
import { saveYahooMapping } from "./mappings.ts";
import { HistoricalDataError } from "./errors.ts";
import {
  buildAllTimeSeries,
  instrumentKey,
  loadAllTimeDataset,
} from "../tickers/alltime_chart.ts";
import type { IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import { buildIntegratedPerformanceList, buildIntegratedTickerList } from "../tickers/portfolio.ts";

const isin = "DE000VY8GR55";
const ticker = "VY8GR5";
const clock = () => new Date("2026-10-07T20:00:00Z");
const point = (date: string, bid: number) => ({
  timestamp: Date.parse(date),
  bid,
});
function market(
  calls: URL[],
  points = [
    point("2026-06-24", 2.03),
    point("2026-10-05", 0.48),
    point("2026-10-06", 0.41),
  ],
  issuer = "Vontobel Financial Products GmbH",
) {
  const request: typeof fetch = (input) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.hostname !== "markets.vontobel.com") {
      throw new Error("Unexpected provider");
    }
    if (url.pathname.includes("productdetailpage")) {
      return Promise.resolve(Response.json({
        isSuccess: true,
        payload: {
          data: { isin, currency: "EUR", issuer, productType: 3 },
          priceFactor: 1,
          lifeCycle: [{ type: 6, occurrence: "2028-01-21T12:00:00" }],
        },
      }));
    }
    return Promise.resolve(Response.json({
      isSuccess: true,
      payload: {
        series: [
          {
            isProduct: false,
            priceIdentifier: "991",
            points: [point("2026-06-24", 9999)],
          },
          {
            isProduct: true,
            priceIdentifier: isin,
            points: [...points].reverse(),
          },
        ],
      },
    }));
  };
  return request;
}

Deno.test("Vontobel WKNs derive checksum ISINs; ticker suffixes, ISINs and currency are validated", () => {
  for (const value of [ticker, " vy8gr5 ", "VY8GR5.F", "VY8GR5.DE", isin]) {
    equal(vontobelIsin({ ticker: value, currency: "EUR" }), isin);
  }
  equal(vontobelIsin({ ticker: "VY8GTE", currency: "EUR" }), "DE000VY8GTE6");
  equal(vontobelIsin({ ticker: "broker-local", isin, currency: "EUR" }), isin);
  for (
    const value of [
      "VOD",
      "MU",
      "DE000VY8GR56",
      "VY8GR5.US",
      "+MU.21JAN2028.C2500",
    ]
  ) {
    equal(vontobelIsin({ ticker: value, currency: "EUR" }), undefined);
  }
  equal(vontobelIsin({ ticker, currency: "USD" }), undefined);
  equal(
    vontobelIsin({ ticker, isin: "US5951121038", currency: "EUR" }),
    undefined,
  );
});

const latestQuote = (bid = .50) => ({
  isSuccess: true,
  payload: {
    data: {
      isin,
      currency: "EUR",
      issuer: "Vontobel Financial Products GmbH",
      productType: 3,
    },
    priceFactor: 1,
    price: {
      bid,
      ask: .51,
      latest: .51,
      currency: "EUR",
      isPercentPrice: false,
      latestTimestamp: "2026-10-07T19:56:36Z",
    },
  },
});

Deno.test("live warrant cache persists across restarts, retries refreshes, and keeps the last valid bid during outages", async () => {
  const dir = await Deno.makeTempDir();
  let db = new Database(`${dir}/quotes.sqlite`);
  let calls = 0;
  let response = latestQuote();
  let offline = false;
  const request: typeof fetch = async () => {
    calls++;
    if (offline) throw new Error("Network unavailable");
    return Response.json(response);
  };
  try {
    const cache = new VontobelQuoteCache(db);
    const [first, shared] = await Promise.all([
      cache.get(isin, request), cache.get(isin, request),
    ]);
    deepStrictEqual(first, shared);
    equal(calls, 1);
    equal(first.bid, .50);
    equal(first.cached, undefined);

    db.close();
    db = new Database(`${dir}/quotes.sqlite`);
    const restarted = new VontobelQuoteCache(db);
    offline = true;
    const stale = await restarted.get(isin, request);
    equal(stale.bid, .50);
    equal(stale.cached, true);
    equal(stale.timestamp, first.timestamp);
    await rejects(restarted.get("DE000VY8GTE6", request), /Network unavailable/);

    // Invalid refreshes must not overwrite the saved bid.
    offline = false;
    response = latestQuote(-1);
    equal((await restarted.get(isin, request)).bid, .50);
    offline = true;
    equal((await restarted.get(isin, request)).bid, .50);

    offline = false;
    response = latestQuote(0);
    response.payload.price.latestTimestamp = "2026-10-29T12:00:00Z";
    const fresh = await restarted.get(isin, request);
    equal(fresh.bid, 0);
    equal(fresh.cached, undefined);
    offline = true;
    const cachedZero = await restarted.get(isin, request);
    equal(cachedZero.bid, 0);
    equal(cachedZero.cached, true);
    equal(cachedZero.timestamp, fresh.timestamp);
    equal(calls, 7);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cached warrant quotes retain currency validation and cannot seed the cache with invalid prices", async () => {
  const db = new Database(":memory:");
  const cache = new VontobelQuoteCache(db);
  const holding = {
    ticker, isin, assetCategory: "WAR", currency: "EUR", amount: 2, totalInput: 1,
  } as IntegrationPortfolioPosition;
  try {
    await rejects(enrichPortfolioWithVontobelQuotes([holding], async () =>
      Response.json(latestQuote(-1)), cache), /Vontobel bid quote unavailable/);
    equal((db.prepare("SELECT COUNT(*) AS n FROM vontobel_quotes").get() as { n: number }).n, 0);
    await enrichPortfolioWithVontobelQuotes([holding], async () => Response.json(latestQuote()), cache);
    await rejects(enrichPortfolioWithVontobelQuotes([{ ...holding, currency: "USD" }],
      async () => new Response(null, { status: 503 }), cache), /Vontobel bid quote unavailable/);
  } finally {
    db.close();
  }
});

Deno.test("the first live-quote outage reuses preexisting daily warrant bids and recovers to live prices", async () => {
  for (const bid of [.41, 0]) {
    const db = new Database(":memory:");
    const offline: typeof fetch = async () => new Response(null, { status: 503 });
    const holding = {
      ticker, isin, assetCategory: "WAR", currency: "EUR", amount: 10, totalInput: 3,
    } as IntegrationPortfolioPosition;
    try {
      // Seed only the history tables, as deployed versions before live caching did.
      await new VontobelHistoryCache(db, market([], [
        point("2026-06-24", 2.03),
        point("2026-10-03", .48),
        point("2026-10-06", bid),
      ]), clock).get(isin, "2026-06-24");
      const cache = new VontobelQuoteCache(db);
      const [cached] = await enrichPortfolioWithVontobelQuotes([holding], offline, cache);
      equal(cached.currentPrice, bid);
      equal(cached.totalNow, bid * 10);
      equal(cached.unrealizedPnl, bid * 10 - 3);
      equal(cached.currentPriceCached, true);
      equal(cached.currentPriceSource, "vontobel_daily_bid");
      equal(cached.currentPriceAsOf, "2026-10-06");
      await rejects(enrichPortfolioWithVontobelQuotes([{ ...holding, currency: "USD" }],
        offline, cache), /Vontobel bid quote unavailable/);
      await rejects(cache.get("DE000VY8GTE6", offline), /HTTP 503/);

      // Finalized daily bids work even when the provisional history was removed.
      db.exec("DELETE FROM vontobel_recent");
      const stable = await cache.get(isin, offline);
      equal(stable.bid, .48);
      equal(stable.timestamp, "2026-10-03");
      equal(stable.cached, true);

      const [fresh] = await enrichPortfolioWithVontobelQuotes([cached],
        async () => Response.json(latestQuote()), cache);
      equal(fresh.currentPrice, .50);
      equal(fresh.currentPriceCached, false);
      equal(fresh.currentPriceSource, "vontobel_bid");
      equal(fresh.currentPriceAsOf, "2026-10-07T19:56:36Z");
      // Saved live ticks take precedence over the daily-history fallback.
      const saved = await cache.get(isin, offline);
      equal(saved.bid, .50);
      equal(saved.timestamp, fresh.currentPriceAsOf);
    } finally {
      db.close();
    }
  }
});

Deno.test("live Vontobel bid replaces the lower IBKR mark in native EUR and retains broker cost including fees", async () => {
  const holding: IntegrationPortfolioPosition = {
    integrationId: 7,
    integrationKind: "ibkr",
    account: "one",
    ticker,
    assetCategory: "WAR",
    currency: "EUR",
    amount: 1042,
    currentPrice: .4343,
    averageUnitPrice: .49383875,
    totalInput: 514.5799775,
    totalNow: 452.54,
    unrealizedPnl: -62.04,
    realizedPnl: null,
    dailyPnl: null,
    dailyPnlPercentage: null,
    dailyPnlBaseline: null,
    openedAt: new Date("2026-10-07"),
  };
  const source = structuredClone(holding);
  let requests = 0;
  const request: typeof fetch = async (input) => {
    requests++;
    ok(String(input).includes(`productdetailpage/${isin}`));
    return Response.json(latestQuote());
  };
  const [updated, secondAccount] = await enrichPortfolioWithVontobelQuotes([
    holding,
    { ...holding, integrationId: 8 },
  ], request);
  equal(requests, 1);
  equal(updated.currency, "EUR");
  equal(updated.currentPrice, .50);
  equal(secondAccount.currentPrice, .50);
  equal(updated.totalNow, 521);
  equal(updated.totalInput, 514.5799775);
  equal(updated.averageUnitPrice, .49383875);
  ok(Math.abs(updated.unrealizedPnl! - 6.4200225) < 1e-9);
  equal(updated.currentPriceSource, "vontobel_bid");
  equal(updated.currentPriceAsOf, "2026-10-07T19:56:36Z");
  const fx: typeof fetch = async () =>
    Response.json({ base: "USD", quote: "EUR", rate: .88972 });
  const report = await buildIntegratedPerformanceList({
    positions: [updated],
    request: fx,
    formatTicker: (t) => t,
  });
  ok(report.includes("VY8GR5 +1.25% +$7.22"));
  const detailed = await buildIntegratedTickerList({
    positions: [updated],
    request: fx,
    formatTicker: (t) => t,
  });
  ok(detailed.includes("$0.56 x 1042.00 ($0.56 +$0.01)"));
  deepStrictEqual(holding, source);
});

Deno.test("live warrant bids preserve zero and unknown costs, skip other instruments, and reject unavailable or mismatched quotes", async () => {
  const base = {
    ticker,
    assetCategory: "WAR",
    currency: "EUR",
    amount: 2,
    totalInput: null,
    currentPrice: .4343,
  } as IntegrationPortfolioPosition;
  const [zero] = await enrichPortfolioWithVontobelQuotes(
    [base],
    async () => Response.json(latestQuote(0)),
  );
  equal(zero.currentPrice, 0);
  equal(zero.totalNow, 0);
  equal(zero.unrealizedPnl, null);
  const skipped = [
    { ...base, assetCategory: "STK" },
    { ...base, ticker: "+MU.21JAN2028.C2500", assetCategory: "OPT" },
    { ...base, ticker: "OTHER" },
    { ...base, amount: 0 },
  ];
  deepStrictEqual(
    await enrichPortfolioWithVontobelQuotes(skipped, () => {
      throw new Error("No quote request expected");
    }),
    skipped,
  );
  await rejects(
    enrichPortfolioWithVontobelQuotes([base], async () =>
      new Response(null, { status: 503 })),
    /Vontobel bid quote unavailable/,
  );
  for (
    const change of [
      { bid: -1 },
      { bid: null },
      { currency: "USD" },
      { latestTimestamp: "invalid" },
      { isPercentPrice: true },
    ]
  ) {
    const payload = latestQuote();
    Object.assign(payload.payload.price, change);
    await rejects(
      fetchVontobelQuote(isin, async () => Response.json(payload)),
      /Invalid Vontobel bid quote/,
    );
  }
  const wrongCurrency = { ...base, currency: "USD", isin };
  await rejects(
    enrichPortfolioWithVontobelQuotes([wrongCurrency], async () =>
      Response.json(latestQuote())),
    /Vontobel bid quote unavailable/,
  );
});

Deno.test("Vontobel missing snapshot bid uses the dedicated latest bid and its timestamp", async () => {
  for (const missing of [undefined, null]) {
    const snapshot = latestQuote();
    Object.assign(snapshot.payload.price, { bid: missing });
    const calls: string[] = [];
    const request: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      return Response.json(path.includes("productdetailpage") ? snapshot : {
        bid: .28,
        ask: .29,
        latest: .285,
        latestTimestamp: "2026-10-14T15:32:34.493+00:00",
      });
    };
    const [holding] = await enrichPortfolioWithVontobelQuotes([{
      ticker, assetCategory: "WAR", currency: "EUR", amount: 100,
      totalInput: 30,
    } as IntegrationPortfolioPosition], request);
    equal(holding.currentPrice, .28);
    ok(Math.abs(holding.totalNow! - 28) < 1e-10);
    ok(Math.abs(holding.unrealizedPnl! + 2) < 1e-10);
    equal(holding.currentPriceSource, "vontobel_bid");
    equal(holding.currentPriceAsOf, "2026-10-14T15:32:34.493+00:00");
    deepStrictEqual(calls, [
      `/api/v1/productdetailpage/${isin}`, `/api/v1/prices/${isin}/latest`,
    ]);
  }
});

Deno.test("Vontobel latest-bid fallback preserves zero and rejects absent, invalid or failed quotes", async () => {
  const snapshot = latestQuote();
  Reflect.deleteProperty(snapshot.payload.price, "bid");
  const quote = (latest: unknown, status = 200): typeof fetch => async (input) =>
    String(input).includes("productdetailpage")
      ? Response.json(snapshot)
      : Response.json(latest, { status });
  const timestamp = "2026-10-14T15:32:34Z";
  equal((await fetchVontobelQuote(isin, quote({ bid: 0, latestTimestamp: timestamp }))).bid, 0);
  for (const latest of [
    { ask: .29, latest: .28, latestTimestamp: timestamp },
    { bid: -1, latestTimestamp: timestamp },
    { bid: ".28", latestTimestamp: timestamp },
    { bid: .28, latestTimestamp: "bad" },
    { bid: .28 }, null,
  ]) {
    await rejects(fetchVontobelQuote(isin, quote(latest)), /Invalid Vontobel bid quote/);
  }
  await rejects(fetchVontobelQuote(isin, quote({}, 503)), /HTTP 503/);
});

Deno.test("Vontobel fallback never bypasses issuer, currency, unit or invalid-bid checks", async () => {
  for (const change of ["issuer", "currency", "unit", "negative"] as const) {
    const snapshot = latestQuote();
    Reflect.deleteProperty(snapshot.payload.price, "bid");
    if (change === "issuer") snapshot.payload.data.issuer = "Other issuer";
    if (change === "currency") snapshot.payload.price.currency = "USD";
    if (change === "unit") snapshot.payload.price.isPercentPrice = true;
    if (change === "negative") snapshot.payload.price.bid = -1;
    let calls = 0;
    await rejects(fetchVontobelQuote(isin, async () => {
      calls++;
      return Response.json(snapshot);
    }));
    equal(calls, 1);
  }
});

Deno.test("Vontobel history selects warrant bids, sorts UTC day labels and accepts zero", async () => {
  const history = await fetchVontobelHistory(
    isin,
    "EUR",
    market([], [point("2026-06-24", 2.03), point("2026-06-25", 0)]),
  );
  deepStrictEqual(history, {
    symbol: "VONTOBEL:" + isin,
    currency: "EUR",
    instrumentType: "WARRANT",
    priceBasis: "BID",
    splits: [],
    bars: [{ date: "2026-06-24", close: 2.03 }, {
      date: "2026-06-25",
      close: 0,
    }],
  });
  for (
    const points of [[], [point("2026-06-24", -1)], [
      point("2026-06-24", 1),
      point("2026-06-24", 2),
    ], [{ timestamp: Date.parse("2026-06-24T12:00Z"), bid: 1 }]]
  ) {
    await rejects(fetchVontobelHistory(isin, "EUR", market([], points)));
  }
  await rejects(
    fetchVontobelHistory("DE000VY8GTE6", "EUR", market([])),
    /No Vontobel daily/,
  );
  await rejects(
    fetchVontobelHistory(
      isin,
      "EUR",
      () => Promise.resolve(new Response("", { status: 503 })),
    ),
    /HTTP 503/,
  );
  await rejects(
    fetchVontobelHistory(
      isin,
      "EUR",
      () => Promise.resolve(Response.json({ isSuccess: false })),
    ),
    /Invalid Vontobel/,
  );
});

Deno.test("Vontobel prices persist across restarts, share fetches, refresh recent bids and preserve finalized bids", async () => {
  const db = new Database(":memory:");
  const calls: URL[] = [];
  let now = clock();
  const points = [
    point("2026-06-24", 2.03),
    point("2026-10-05", 0.48),
    point("2026-10-06", 0.41),
  ];
  const request = market(calls, points);
  try {
    let cache = new VontobelHistoryCache(db, request, () => now);
    const [a, b] = await Promise.all([
      cache.get(isin, "2026-06-20"),
      cache.get(isin, "2026-06-20"),
    ]);
    deepStrictEqual(a, b);
    equal(calls.length, 2);
    cache = new VontobelHistoryCache(db, request, () => now);
    deepStrictEqual(await cache.get(isin, "2026-06-20"), a);
    equal(calls.length, 2);
    now = new Date(+now + 6 * 60_000);
    points[0].bid = 999;
    points[2].bid = 0.42;
    const updated = await cache.get(isin, "2026-06-20");
    equal(calls.length, 3);
    equal(updated.bars[0].close, 2.03);
    equal(updated.bars.at(-1)!.close, 0.42);
    now = new Date(+now + 6 * 60_000);
    deepStrictEqual((await cache.get(isin, "2026-06-20", "2026-07-01")).bars, [{
      date: "2026-06-24",
      close: 2.03,
    }]);
    equal(calls.length, 3);
  } finally {
    db.close();
  }
});

Deno.test("chart resolution automatically routes Vontobel warrants, checks purchase coverage and currency, and honors global overrides", async () => {
  const db = new Database(":memory:");
  const calls: URL[] = [];
  try {
    const cache = new YahooHistoryCache(db, market(calls), clock);
    const instrument = { ticker, currency: "EUR" };
    equal(await cache.resolve(instrument, "2026-06-24"), "VONTOBEL:" + isin);
    const history = await cache.get("VONTOBEL:" + isin, "2026-06-20");
    equal(history.bars[0].close, 2.03);
    equal(calls.length, 2);
    const restarted = new YahooHistoryCache(db, market(calls), clock);
    equal(
      await restarted.resolve(instrument, "2026-06-24"),
      "VONTOBEL:" + isin,
    );
    equal(calls.length, 2);
    await rejects(
      cache.resolve(instrument, "2026-06-23"),
      /Vontobel warrant history unavailable/,
    );
    await rejects(
      cache.resolve({ ...instrument, isin, currency: "USD" }),
      /Vontobel warrant history unavailable/,
    );
    saveYahooMapping(db, ticker, "CUSTOM");
    const overridden = new YahooHistoryCache(db, (input) => {
      ok(String(input).includes("finance.yahoo.com/v8/finance/chart/CUSTOM"));
      return Promise.resolve(
        Response.json({
          chart: {
            result: [{
              meta: { currency: "EUR", exchangeTimezoneName: "Europe/Berlin" },
              timestamp: [Date.parse("2026-10-06") / 1000],
              indicators: { quote: [{ close: [1] }] },
            }],
          },
        }),
      );
    }, clock);
    equal(await overridden.resolve(instrument), "CUSTOM");
  } finally {
    db.close();
  }
});

Deno.test("Vontobel failures do not persist coverage or recommend a Yahoo mapping", async () => {
  const db = new Database(":memory:");
  try {
    const cache = new YahooHistoryCache(
      db,
      market([], [], "Other Bank"),
      clock,
    );
    await rejects(
      cache.resolve({ ticker, currency: "EUR", assetCategory: "WAR" }),
      /Vontobel warrant history unavailable/,
    );
    equal(
      (db.prepare("SELECT COUNT(*) AS n FROM vontobel_coverage").get() as {
        n: number;
      }).n,
      0,
    );
    const error = new HistoricalDataError([{
      ticker,
      symbol: "VONTOBEL:" + isin,
    }]);
    equal(
      error.commands[0],
      "VY8GR5: Vontobel warrant history unavailable (DE000VY8GR55).",
    );
  } finally {
    db.close();
  }
});

Deno.test("six-character stock lookalikes can still resolve through Yahoo after issuer verification fails", async () => {
  const db = new Database(":memory:");
  try {
    const cache = new YahooHistoryCache(db, (input) => {
      const url = new URL(String(input));
      if (url.hostname === "markets.vontobel.com") {
        return Promise.resolve(new Response("", { status: 404 }));
      }
      return Promise.resolve(Response.json({
        chart: {
          result: [{
            meta: { currency: "EUR", exchangeTimezoneName: "Europe/Berlin" },
            timestamp: [Date.parse("2026-10-06") / 1000],
            indicators: { quote: [{ close: [12] }] },
          }],
        },
      }));
    }, clock);
    for (const instrument of [
      { ticker: "VABCDE", currency: "EUR", assetCategory: "STK" },
      { ticker: "BD4BJ2", currency: "EUR" },
    ]) {
      equal(await cache.resolve(instrument), instrument.ticker);
    }
  } finally {
    db.close();
  }
});

Deno.test("expired Vontobel warrants retain their finalized history indefinitely without network access", async () => {
  const db = new Database(":memory:");
  try {
    const request: typeof fetch = async (input, init) => {
      const response = await market([])(input, init);
      const data = await response.json();
      if (String(input).includes("productdetailpage")) {
        data.payload.lifeCycle[0].occurrence = "2026-10-06T12:00:00";
      }
      return Response.json(data);
    };
    const now = () => new Date("2026-10-10T20:00:00Z");
    const first = await new VontobelHistoryCache(db, request, now).get(
      isin,
      "2026-06-20",
    );
    const offline: typeof fetch = () => Promise.reject(new Error("No network"));
    const cached = await new VontobelHistoryCache(
      db,
      offline,
      () => new Date("2027-01-01"),
    ).get(isin, "2026-06-20");
    deepStrictEqual(cached, first);
  } finally {
    db.close();
  }
});

Deno.test("a Vontobel outage leaves price gaps and recovers after a known sale", async () => {
  const db = new Database(":memory:");
  try {
    const cache = new YahooHistoryCache(db, market([], []), clock);
    const order = { integrationId: 1, integrationKind: "ibkr" as const, account: "one", ticker, currency: "EUR", assetCategory: "WAR", quantity: 1, price: 2, date: new Date("2026-06-24") };
    const dataset = await loadAllTimeDataset(db, {
      positions: [], orders: [order, { ...order, quantity: -1, price: 3, date: new Date("2026-06-25") }],
      transactionBuckets: new Map(), bucketName: null, now: clock(),
    }, 1, "Test", cache, async input => Response.json(new URL(String(input)).pathname === "/v2/rates"
      ? [{ base: "USD", quote: "EUR", date: "2026-06-24", rate: 1 }]
      : { base: "USD", quote: "EUR", rate: 1 }));
    equal(dataset.points.find(point => point.date === "2026-06-24")!.gain, null);
    equal(dataset.points.at(-1)!.gain, 1);
    ok(dataset.notes!.some(note => /VY8GR5.*Vontobel.*gaps/.test(note)));
    equal((db.prepare("SELECT COUNT(*) AS n FROM vontobel_coverage").get() as { n: number }).n, 0);
  } finally { db.close(); }
});

Deno.test("warrant chart uses bids per warrant with EUR conversion and preserves the live broker endpoint", async () => {
  const order: IntegrationOrder = {
    integrationId: 1,
    integrationKind: "ibkr",
    account: "one",
    ticker,
    currency: "EUR",
    assetCategory: "WAR",
    quantity: 10,
    price: 2,
    date: new Date("2026-06-24"),
  };
  const history = await fetchVontobelHistory(
    isin,
    "EUR",
    market([], [point("2026-06-24", 2.03), point("2026-06-25", 3)]),
  );
  const series = buildAllTimeSeries(
    {
      orders: [order],
      positions: [{
        integrationId: 1,
        integrationKind: "ibkr",
        account: "one",
        ticker,
        currency: "EUR",
        assetCategory: "WAR",
        amount: 10,
        averageUnitPrice: 2,
        currentPrice: 4,
        totalInput: 20,
        totalNow: 40,
        unrealizedPnl: 20,
        realizedPnl: null,
        dailyPnl: null,
        dailyPnlPercentage: null,
        dailyPnlBaseline: null,
        openedAt: order.date,
      }],
      transactionBuckets: new Map(),
      bucketName: null,
      now: new Date("2026-06-26"),
    },
    new Map([[instrumentKey(order), history]]),
    new Map([["EUR", 1.1]]),
  );
  equal(series.find((p) => p.date === "2026-06-25")!.percentage, null);
  ok(Math.abs(series.find((p) => p.date === "2026-06-25")!.gain - 11) < 1e-9);
  equal(series.at(-1)!.percentage, null);
  equal(series.at(-1)!.gain, 22);
});

Deno.test("newer non-V Vontobel warrants get the issuer bid; other issuers keep the broker price", async () => {
  const bdIsin = "DE000BD4BJ27";
  for (const value of ["BD4BJ2", " bd4bj2 ", "BD4BJ2.DE", bdIsin]) {
    equal(vontobelIsin({ ticker: value, currency: "EUR", assetCategory: "WAR" }), bdIsin);
  }
  // Missing classification permits a candidate; known stocks are not guessed.
  equal(vontobelIsin({ ticker: "BD4BJ2", currency: "EUR" }), bdIsin);
  equal(vontobelIsin({ ticker: "BD4BJ2", currency: "EUR", assetCategory: "STK" }), undefined);
  equal(vontobelIsin({ ticker: "MN03RW", currency: "EUR", assetCategory: "WAR" }), undefined);
  equal(vontobelIsin({ ticker: "BD4BJ2", currency: "USD", assetCategory: "WAR" }), undefined);
  equal(vontobelIsin({ ticker: "DE000BD4BJ28", currency: "EUR", assetCategory: "WAR" }), undefined);

  // Applied Materials C500: IB Gateway's mark was 8.61; the issuer bid is 6.84.
  const holding = {
    integrationId: 7,
    integrationKind: "ibkr",
    account: "one",
    ticker: "BD4BJ2",
    assetCategory: "WAR",
    currency: "EUR",
    amount: 13,
    currentPrice: 8.61,
    averageUnitPrice: 7.63,
    totalInput: 99.19,
    totalNow: 111.93,
    unrealizedPnl: 12.74,
    realizedPnl: null,
    dailyPnl: null,
    dailyPnlPercentage: null,
    dailyPnlBaseline: null,
    openedAt: null,
  } as IntegrationPortfolioPosition;
  const quote = latestQuote(6.84);
  quote.payload.data.isin = bdIsin;
  const [priced] = await enrichPortfolioWithVontobelQuotes([holding], async (input) => {
    ok(String(input).includes(`productdetailpage/${bdIsin}`));
    return Response.json(quote);
  });
  equal(priced.currentPrice, 6.84);
  ok(Math.abs(priced.totalNow! - 88.92) < 1e-9);
  ok(priced.unrealizedPnl! < 0);
  equal(priced.currentPriceSource, "vontobel_bid");

  // A guessed WKN from another issuer is not a Vontobel product.
  const other = { ...holding, ticker: "HS7ABC" };
  deepStrictEqual(
    await enrichPortfolioWithVontobelQuotes([other], async () =>
      new Response(null, { status: 404 })),
    [other],
  );
  // A real Vontobel product without a quote still fails instead of using the broker mark.
  await rejects(
    enrichPortfolioWithVontobelQuotes([holding], async () =>
      new Response(null, { status: 503 })),
    /Vontobel bid quote unavailable/,
  );
});

Deno.test("BD warrant histories resolve without broker classification and persist across restarts", async () => {
  const warrants = [
    ["BD0DVQ", "DE000BD0DVQ9"],
    ["BD1JA6", "DE000BD1JA62"],
    ["BD1Z2U", "DE000BD1Z2U0"],
    ["BD2HSF", "DE000BD2HSF5"],
    ["BD3G1A", "DE000BD3G1A5"],
    ["BD4BJ2", "DE000BD4BJ27"],
  ];
  const db = new Database(":memory:");
  const calls: URL[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const productIsin = url.pathname.split("/").find((part) => part.startsWith("DE000"))!;
    const response = await market(calls)(input, init);
    const data = await response.json();
    if (url.pathname.includes("productdetailpage")) {
      data.payload.data.isin = productIsin;
    } else {
      data.payload.series[1].priceIdentifier = productIsin;
    }
    return Response.json(data);
  };
  try {
    const cache = new YahooHistoryCache(db, request, clock);
    for (const [ticker, isin] of warrants) {
      for (const assetCategory of [undefined, null, "", "WAR", "WARRANT"]) {
        equal(
          await cache.resolve({ ticker, currency: "EUR", assetCategory }, "2026-06-24"),
          "VONTOBEL:" + isin,
        );
      }
      const history = await cache.get("VONTOBEL:" + isin, "2026-06-24");
      equal(history.priceBasis, "BID");
      equal(history.currency, "EUR");
      equal(history.bars[0].close, 2.03);
    }
    equal(calls.length, warrants.length * 2);
    const restarted = new YahooHistoryCache(db, () => {
      throw new Error("Unexpected network request");
    }, clock);
    for (const [ticker, isin] of warrants) {
      equal(await restarted.resolve({ ticker, currency: "EUR" }, "2026-06-24"), "VONTOBEL:" + isin);
    }
    // Unclassified alphabetic stocks and explicitly classified stocks are not guessed.
    equal(vontobelIsin({ ticker: "ABCDEF", currency: "EUR" }), undefined);
    equal(vontobelIsin({ ticker: "BD4BJ2", currency: "EUR", assetCategory: "STK" }), undefined);
  } finally {
    db.close();
  }
});

Deno.test("Vontobel history cache serves cached bars during weekend outages and recovers cleanly", async () => {
  const db = new Database(":memory:");
  let now = clock();
  let empty = false;
  const points = [
    point("2026-06-24", 2.03),
    point("2026-10-05", 0.48),
    point("2026-10-06", 0.41),
  ];
  const request: typeof fetch = (input, init) => {
    const url = String(input);
    if (empty && url.includes("charts/products/")) {
      return Promise.resolve(Response.json({
        isSuccess: true,
        payload: { time: { from: 0, to: 0 }, series: [], lines: [], performances: {} },
      }));
    }
    return market([], points)(input, init);
  };
  try {
    const cache = new VontobelHistoryCache(db, request, () => now);
    const fresh = await cache.get(isin, "2026-06-20");
    equal(fresh.cached, undefined);
    equal(fresh.bars.length, 3);

    empty = true;
    now = new Date(+now + 6 * 60_000);
    const fallback = await cache.get(isin, "2026-06-20");
    equal(fallback.cached, true);
    equal(fallback.cachedAsOf, "2026-10-06");
    deepStrictEqual(fallback.bars, fresh.bars);

    empty = false;
    points[2].bid = 0.44;
    const recovered = await cache.get(isin, "2026-06-20");
    equal(recovered.cached, undefined);
    equal(recovered.bars.at(-1)!.close, 0.44);
  } finally {
    db.close();
  }
});

Deno.test("Vontobel 204 No Content on latest price falls back cleanly without SyntaxError", async () => {
  const db = new Database(":memory:");
  let outage = false;
  const request: typeof fetch = (input) => {
    const url = String(input);
    if (url.includes("prices/")) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(Response.json({
      isSuccess: true,
      payload: {
        data: { isin, issuer: "Vontobel Financial Products GmbH", productType: 3, currency: "EUR" },
        priceFactor: 1,
        price: outage
          ? { currency: "EUR", isPercentPrice: false }
          : { currency: "EUR", isPercentPrice: false, bid: 0.41, latestTimestamp: "2026-10-06T19:00:00Z" },
      },
    }));
  };
  try {
    const cache = new VontobelQuoteCache(db);
    const live = await cache.get(isin, request);
    equal(live.bid, 0.41);
    equal(live.cached, undefined);

    outage = true;
    const cached = await cache.get(isin, request);
    equal(cached.bid, 0.41);
    equal(cached.cached, true);
    await rejects(fetchVontobelQuote(isin, request), /Vontobel returned no data/);
  } finally {
    db.close();
  }
});
