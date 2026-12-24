import { deepStrictEqual as assertEquals, ok as assert } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { ensureSchema } from "../database/setup.ts";
import { ensureWebSchema } from "./auth.ts";
import {
  attachNextDayCloses,
  clearEarningsCache,
  detectSharpPriceMoves,
  mergeEarningsSources,
  parseGoogleFinanceEarnings,
  parseYahooQuoteEarnings,
  resolveGoogleFinanceQuotes,
} from "./earnings.ts";
import { clearMarketCaches } from "./market.ts";
import { createWebHttpHandler } from "./server.ts";

function buildGoogleHtml(rows: unknown[]): string {
  return `<html><script>AF_initDataCallback({key: 'ds:9', hash: '1', data:${JSON.stringify([rows])}, sideChannel: {}});</script></html>`;
}

function buildYahooHtml(symbol: string, quoteSummaryResult: Record<string, unknown>): string {
  const encoded = encodeURIComponent(symbol);
  const body = JSON.stringify({ quoteSummary: { result: [quoteSummaryResult] } });
  return `<html><script data-url="https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encoded}?modules=calendarEvents,earnings">${JSON.stringify({ body })}</script></html>`;
}

Deno.test("resolveGoogleFinanceQuotes maps global suffixes and exchange names", () => {
  assertEquals(resolveGoogleFinanceQuotes("ADBE", "NasdaqGS"), ["ADBE:NASDAQ"]);
  assertEquals(resolveGoogleFinanceQuotes("ORCL", "NYSE"), ["ORCL:NYSE"]);
  assertEquals(resolveGoogleFinanceQuotes("BRK-B", "NYSE"), ["BRK.B:NYSE"]);
  assertEquals(resolveGoogleFinanceQuotes("SAP.DE", "XETRA"), ["SAP:ETR"]);
  assertEquals(resolveGoogleFinanceQuotes("ASML.AS"), ["ASML:AMS"]);
  assertEquals(resolveGoogleFinanceQuotes("AZN.L"), ["AZN:LON"]);
  assertEquals(resolveGoogleFinanceQuotes("MC.PA"), ["MC:EPA"]);
  assertEquals(resolveGoogleFinanceQuotes("9988.HK"), ["9988:HKG"]);
  assertEquals(resolveGoogleFinanceQuotes("7203.T"), ["7203:TYO"]);
  assertEquals(resolveGoogleFinanceQuotes("AAPL"), ["AAPL:NASDAQ", "AAPL:NYSE"]);
});

Deno.test("parseGoogleFinanceEarnings parses reported, confirmed, and protobuf-dict estimated rows", () => {
  const html = buildGoogleHtml([
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2026,
      4,
      null,
      null,
      null,
      null,
      [6865999872, null, null, null, null, null, null, null, 6826871210, 6.38, 6.33, 0.00573, 0.00808, 1, null, null, "USD", [2026, 11, 30]],
      2,
      [1796853600],
      2,
    ],
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2027,
      1,
      null,
      null,
      null,
      null,
      [{ "9": 7072289940, "11": 6.77, "17": "USD", "18": [2027, 2, 28] }],
      4,
      [1804798800],
      1,
    ],
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2027,
      2,
      null,
      null,
      null,
      null,
      [null, null, null, null, null, null, null, null, 7189430250, null, 6.76],
      0,
      null,
      0,
    ],
  ]);

  const rows = parseGoogleFinanceEarnings(html);
  assertEquals(rows.length, 3);
  assertEquals(rows[0].status, "reported");
  assertEquals(rows[0].liveFlag, true);
  assertEquals(rows[0].callAt, 1796853600 * 1000);
  assertEquals(rows[0].epsActual, 6.38);
  assertEquals(rows[0].epsEstimate, 6.33);
  assertEquals(Number(rows[0].epsSurprisePct?.toFixed(3)), 0.808);
  assertEquals(rows[0].revenueActual, 6865999872);
  assertEquals(rows[0].currency, "USD");

  assertEquals(rows[1].status, "estimated");
  assertEquals(rows[1].epsEstimate, 6.77);
  assertEquals(rows[1].revenueEstimate, 7072289940);
  assertEquals(rows[1].callAt, 1804798800 * 1000);

  assertEquals(rows[2].status, null);
});

Deno.test("mergeEarningsSources builds AMC reporting-day timeline with historical release offset", () => {
  const nowMs = Date.parse("2026-12-09T22:15:00Z");
  const schedule = {
    pre: { start: Date.parse("2026-12-09T09:00:00Z"), end: Date.parse("2026-12-09T14:30:00Z") },
    regular: { start: Date.parse("2026-12-09T14:30:00Z"), end: Date.parse("2026-12-09T21:00:00Z") },
    post: { start: Date.parse("2026-12-09T21:00:00Z"), end: Date.parse("2026-12-10T01:00:00Z") },
  };

  const googleRows = parseGoogleFinanceEarnings(buildGoogleHtml([
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2026,
      4,
      null,
      null,
      null,
      null,
      [6865999872, null, null, null, null, null, null, null, 6826871210, 6.38, 6.33, 0.00573, 0.00808, 1, null, null, "USD"],
      2,
      [Date.parse("2026-12-09T22:00:00Z") / 1000],
      2,
    ],
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2027,
      1,
      null,
      null,
      null,
      null,
      [{ "9": 7072289940, "11": 6.77, "17": "USD" }],
      4,
      [Date.parse("2027-03-11T21:00:00Z") / 1000],
      1,
    ],
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2026,
      3,
      null,
      null,
      null,
      null,
      [6760000000, null, null, null, null, null, null, null, 6700749110, 6.13, 6.09, 0.0088, 0.0071, 1, null, null, "USD"],
      5,
      [Date.parse("2026-09-10T21:00:00Z") / 1000],
      1,
    ],
  ]));

  const yahoo = parseYahooQuoteEarnings(
    buildYahooHtml("ADBE", {
      calendarEvents: {
        earnings: {
          earningsDate: [{ raw: Date.parse("2026-12-09T21:00:00Z") / 1000, fmt: "2026-12-09" }],
          earningsCallDate: [{ raw: Date.parse("2026-12-09T22:00:00Z") / 1000, fmt: "2026-12-09" }],
          isEarningsDateEstimate: false,
          earningsAverage: { raw: 6.33 },
          revenueAverage: { raw: 6828054380 },
        },
      },
      earnings: {
        financialCurrency: "USD",
        earningsChart: {
          quarterly: [
            {
              fiscalQuarter: "3Q2026",
              actual: { raw: 6.13 },
              estimate: { raw: 6.09 },
              surprisePct: "0.71",
              reportedDate: { raw: Date.parse("2026-09-10T20:05:00Z") / 1000, fmt: "2026-09-10" },
            },
            {
              fiscalQuarter: "2Q2026",
              actual: { raw: 5.96 },
              estimate: { raw: 5.81 },
              surprisePct: "2.50",
              reportedDate: { raw: Date.parse("2026-06-11T20:05:00Z") / 1000, fmt: "2026-06-11" },
            },
          ],
        },
      },
    }),
    "ADBE",
  );

  const merged = mergeEarningsSources({
    symbol: "ADBE",
    timezone: "America/New_York",
    schedule,
    googleRows,
    yahoo,
    nowMs,
  });

  assertEquals(merged.sources, ["google", "yahoo"]);
  assert(merged.recent);
  assertEquals(merged.recent.isToday, true);
  assertEquals(merged.recent.daysAgo, 0);
  assertEquals(merged.recent.finished, false);
  assertEquals(merged.recent.released, true);
  assertEquals(merged.recent.expectedReleaseAt, Date.parse("2026-12-09T21:05:00Z"));
  assertEquals(merged.recent.releaseIsEstimatedTime, true);
  assertEquals(merged.recent.callStartAt, Date.parse("2026-12-09T22:00:00Z"));
  assertEquals(merged.recent.phases.map((p) => p.key), ["release", "call"]);
  assertEquals(merged.recent.phases[0].start, Date.parse("2026-12-09T21:00:00Z"));
  assertEquals(merged.recent.phases[0].end, Date.parse("2026-12-09T22:00:00Z"));
  assertEquals(merged.recent.phases[1].end, Date.parse("2026-12-09T23:00:00Z"));
  assertEquals(merged.next?.quarter, "Q1 2027");
  assertEquals(merged.next?.status, "estimated");
  assertEquals(merged.history.length, 3);
});

Deno.test("parseYahooQuoteEarnings and mergeEarningsSources display calendar quarters consistently for shifted and calendar fiscal years", () => {
  const yahooNvda = parseYahooQuoteEarnings(
    buildYahooHtml("NVDA", {
      calendarEvents: {
        earnings: {
          earningsDate: [{ raw: Date.parse("2027-02-24T21:00:00Z") / 1000, fmt: "2027-02-24" }],
          isEarningsDateEstimate: true,
          earningsAverage: { raw: 2.87 },
          revenueAverage: { raw: 130445035360 },
        },
      },
      earnings: {
        financialCurrency: "USD",
        earningsChart: {
          currentQuarterEstimateDate: "4Q",
          currentQuarterEstimateYear: 2026,
          currentCalendarQuarter: "4Q2026",
          currentFiscalQuarter: "4Q2027",
          currentPeriodEndDate: { raw: Date.parse("2027-01-31T00:00:00Z") / 1000, fmt: "2027-01-31" },
          quarterly: [
            {
              date: "4Q2025",
              fiscalQuarter: "4Q2026",
              calendarQuarter: "4Q2025",
              actual: { raw: 1.62 },
              estimate: { raw: 1.54 },
              surprisePct: "5.32",
              reportedDate: { raw: Date.parse("2026-02-25T21:31:00Z") / 1000, fmt: "2026-02-25" },
            },
            {
              date: "1Q2026",
              fiscalQuarter: "1Q2027",
              calendarQuarter: "1Q2026",
              actual: { raw: 1.87 },
              estimate: { raw: 1.77 },
              surprisePct: "5.54",
              reportedDate: { raw: Date.parse("2026-05-20T20:20:00Z") / 1000, fmt: "2026-05-20" },
            },
            {
              date: "2Q2026",
              fiscalQuarter: "2Q2027",
              calendarQuarter: "2Q2026",
              actual: { raw: 2.22 },
              estimate: { raw: 2.09 },
              surprisePct: "6.16",
              reportedDate: { raw: Date.parse("2026-08-26T20:20:00Z") / 1000, fmt: "2026-08-26" },
            },
            {
              date: "3Q2026",
              fiscalQuarter: "3Q2027",
              calendarQuarter: "3Q2026",
              actual: { raw: 2.68 },
              estimate: { raw: 2.48 },
              surprisePct: "8.28",
              reportedDate: { raw: Date.parse("2026-11-17T21:20:00Z") / 1000, fmt: "2026-11-17" },
            },
          ],
        },
      },
    }),
    "NVDA",
  );

  assert(yahooNvda);
  assertEquals(yahooNvda.nextQuarter, "Q4 2026");
  assertEquals(yahooNvda.nextFiscalYear, 2027);
  assertEquals(yahooNvda.nextFiscalQuarter, 4);

  const mergedNvda = mergeEarningsSources({
    symbol: "NVDA",
    timezone: "America/New_York",
    googleRows: [],
    yahoo: yahooNvda,
    nowMs: Date.parse("2026-12-24T17:00:00Z"),
  });

  assertEquals(mergedNvda.next?.quarter, "Q4 2026");
  assertEquals(
    mergedNvda.history.map((r) => r.quarter),
    ["Q3 2026", "Q2 2026", "Q1 2026", "Q4 2025"],
  );

  const googleNvda = parseGoogleFinanceEarnings(buildGoogleHtml([
    [
      "/m/09jcvs",
      ["NVDA", "NASDAQ"],
      "NVIDIA Corp",
      2027,
      3,
      null,
      null,
      null,
      null,
      [57000000000, null, null, null, null, null, null, null, 55000000000, 2.68, 2.48, 0.036, 0.0828, 1, null, null, "USD", [2026, 10, 31]],
      2,
      [Date.parse("2026-11-17T22:00:00Z") / 1000],
      1,
    ],
    [
      "/m/09jcvs",
      ["NVDA", "NASDAQ"],
      "NVIDIA Corp",
      2027,
      4,
      null,
      null,
      null,
      null,
      [{ "9": 130445035360, "11": 2.87, "17": "USD", "18": [2027, 1, 31] }],
      4,
      [Date.parse("2027-02-24T22:00:00Z") / 1000],
      1,
    ],
  ]));

  const mergedGoogleOnly = mergeEarningsSources({
    symbol: "NVDA",
    timezone: "America/New_York",
    googleRows: googleNvda,
    yahoo: null,
    nowMs: Date.parse("2026-12-24T17:00:00Z"),
  });
  assertEquals(mergedGoogleOnly.next?.quarter, "Q4 2026");
  assertEquals(mergedGoogleOnly.history.map((r) => r.quarter), ["Q3 2026"]);

  const yahooMeta = parseYahooQuoteEarnings(
    buildYahooHtml("META", {
      earnings: {
        financialCurrency: "USD",
        earningsChart: {
          currentQuarterEstimateDate: "4Q",
          currentQuarterEstimateYear: 2026,
          currentCalendarQuarter: "4Q2026",
          currentFiscalQuarter: "4Q2026",
          quarterly: [
            {
              date: "3Q2026",
              fiscalQuarter: "3Q2026",
              calendarQuarter: "3Q2026",
              actual: { raw: 6.03 },
              estimate: { raw: 5.25 },
              surprisePct: "14.86",
              reportedDate: { raw: Date.parse("2026-10-21T20:05:00Z") / 1000, fmt: "2026-10-21" },
            },
          ],
        },
      },
    }),
    "META",
  );
  assert(yahooMeta);
  assertEquals(yahooMeta.nextQuarter, "Q4 2026");
  assertEquals(yahooMeta.quarterly[0].quarter, "Q3 2026");
});

Deno.test("mergeEarningsSources keeps finished reporting timeline for past 5 days and drops older ones", () => {
  const googleRows = parseGoogleFinanceEarnings(buildGoogleHtml([
    [
      "/m/07zm31w",
      ["ADBE", "NASDAQ"],
      "Adobe Inc",
      2026,
      4,
      null,
      null,
      null,
      null,
      [6865999872, null, null, null, null, null, null, null, 6826871210, 6.38, 6.33, 0.00573, 0.00808, 1, null, null, "USD"],
      2,
      [Date.parse("2026-12-09T22:00:00Z") / 1000],
      1,
    ],
  ]));

  const within5Days = mergeEarningsSources({
    symbol: "ADBE",
    timezone: "America/New_York",
    googleRows,
    yahoo: null,
    nowMs: Date.parse("2026-12-14T16:00:00Z"),
  });
  assert(within5Days.recent);
  assertEquals(within5Days.recent.isToday, false);
  assertEquals(within5Days.recent.daysAgo, 5);
  assertEquals(within5Days.recent.finished, true);

  const after6Days = mergeEarningsSources({
    symbol: "ADBE",
    timezone: "America/New_York",
    googleRows,
    yahoo: null,
    nowMs: Date.parse("2026-12-15T16:00:00Z"),
  });
  assertEquals(after6Days.recent, null);
});

Deno.test("mergeEarningsSources builds BMO reporting-day timeline with exact release timestamp", () => {
  const nowMs = Date.parse("2026-12-09T13:30:00Z");
  const schedule = {
    pre: { start: Date.parse("2026-12-09T09:00:00Z"), end: Date.parse("2026-12-09T14:30:00Z") },
    regular: { start: Date.parse("2026-12-09T14:30:00Z"), end: Date.parse("2026-12-09T21:00:00Z") },
    post: { start: Date.parse("2026-12-09T21:00:00Z"), end: Date.parse("2026-12-10T01:00:00Z") },
  };
  const googleRows = parseGoogleFinanceEarnings(buildGoogleHtml([
    [
      "/g/11h3tnbv0n",
      ["CHWY", "NYSE"],
      "Chewy Inc",
      2027,
      3,
      null,
      null,
      null,
      null,
      [3375100000, null, null, null, null, null, null, null, 3342788940, 0.39, 0.385, 0.0097, 0.0127, 1, null, null, "USD"],
      2,
      [Date.parse("2026-12-09T13:00:00Z") / 1000],
      1,
    ],
  ]));
  const yahoo = parseYahooQuoteEarnings(
    buildYahooHtml("CHWY", {
      earnings: {
        financialCurrency: "USD",
        earningsChart: {
          quarterly: [
            {
              fiscalQuarter: "3Q2027",
              actual: { raw: 0.39 },
              estimate: { raw: 0.385 },
              surprisePct: "1.27",
              reportedDate: { raw: Date.parse("2026-12-09T12:05:00Z") / 1000, fmt: "2026-12-09" },
            },
          ],
        },
      },
    }),
    "CHWY",
  );

  const merged = mergeEarningsSources({
    symbol: "CHWY",
    timezone: "America/New_York",
    schedule,
    googleRows,
    yahoo,
    nowMs,
  });

  assert(merged.recent);
  assertEquals(merged.recent.expectedReleaseAt, Date.parse("2026-12-09T12:05:00Z"));
  assertEquals(merged.recent.releaseIsEstimatedTime, false);
  assertEquals(merged.recent.phases.map((p) => p.label), ["Results release", "Earnings call"]);
  assertEquals(merged.recent.phases[0].start, Date.parse("2026-12-09T11:45:00Z"));
  assertEquals(merged.recent.phases[1].start, Date.parse("2026-12-09T13:00:00Z"));
  assertEquals(merged.recent.phases[1].end, Date.parse("2026-12-09T14:00:00Z"));
});

Deno.test("detectSharpPriceMoves merges consecutive same-direction shocks and ignores noise outside window", () => {
  const base = Date.parse("2026-12-09T20:40:00Z");
  const M = 60_000;
  const bars = [
    { time: base + 0 * M, close: 200.0 },
    { time: base + 2 * M, close: 200.2 },
    { time: base + 4 * M, close: 200.1 },
    { time: base + 6 * M, close: 200.3 },
    { time: base + 8 * M, close: 200.2 },
    { time: base + 10 * M, close: 205.0 }, // sharp move BEFORE reporting window -> ignored
    { time: base + 18 * M, close: 208.9 },
    { time: base + 20 * M, close: 208.8 }, // 21:00 window start
    { time: base + 22 * M, close: 208.9 },
    { time: base + 24 * M, close: 199.0 }, // -4.74%
    { time: base + 26 * M, close: 193.0 }, // -3.02% -> merged with previous into -7.61%
    { time: base + 28 * M, close: 193.1 },
    { time: base + 30 * M, close: 195.9 }, // +1.45%
    { time: base + 32 * M, close: 196.0 },
  ];

  const moves = detectSharpPriceMoves(bars, base + 20 * M, base + 140 * M);
  assertEquals(moves.length, 2);
  assertEquals(moves[0].direction, "down");
  assertEquals(moves[0].time, base + 24 * M);
  assertEquals(moves[0].endTime, base + 26 * M);
  assertEquals(moves[0].fromPrice, 208.9);
  assertEquals(moves[0].toPrice, 193.0);
  assertEquals(Number(moves[0].pct.toFixed(2)), -7.61);

  assertEquals(moves[1].direction, "up");
  assertEquals(moves[1].time, base + 30 * M);
  assertEquals(Number(moves[1].pct.toFixed(2)), 1.45);
});

Deno.test("attachNextDayCloses computes next trading day close or falls back to current price before close", () => {
  const dailyBars = [
    { date: "2026-09-01", close: 100 },
    { date: "2026-09-02", close: 110 },
    { date: "2026-09-03", close: 121 },
    { date: "2026-12-09", close: 316.37 },
    { date: "2026-12-10", close: 325.0 },
  ];
  const base = {
    fiscalYear: 2026,
    fiscalQuarter: 4,
    dateEnd: null,
    releaseAt: null,
    callAt: null,
    status: "reported" as const,
    currency: "USD",
    epsActual: 3.91,
    epsEstimate: 3.83,
    epsSurprisePct: 2.14,
    revenueActual: null,
    revenueEstimate: null,
    revenueSurprisePct: null,
    nextClosePrice: null,
    nextCloseChangePct: null,
    nextCloseIsCurrent: false,
  };
  const out = attachNextDayCloses({
    reports: [
      { ...base, quarter: "Q4 2026", date: "2026-12-09", timing: "amc" },
      { ...base, quarter: "Q3 2026", date: "2026-09-02", timing: "amc" },
      { ...base, quarter: "Q3 2026 BMO", date: "2026-09-02", timing: "bmo" },
    ],
    dailyBars,
    timezone: "America/New_York",
    currentPrice: 326.27,
    marketStatus: {
      state: "REGULAR",
      isOpenNow: true,
      isRegularOpen: true,
      isExtendedHours: false,
      label: "Market Open",
      detail: "",
      timezone: "America/New_York",
      timezoneShort: "EST",
      nextTransitionAt: null,
      nextTransitionLabel: null,
      nextRegularOpenAt: null,
      nextRegularCloseAt: null,
      schedule: { pre: null, regular: null, post: null },
    },
    nowMs: Date.parse("2026-12-10T17:00:00Z"),
  });

  // Dec 9 AMC while Dec 10 regular session is still open -> uses current live price
  assertEquals(out[0].nextClosePrice, 326.27);
  assertEquals(out[0].nextCloseIsCurrent, true);
  assertEquals(Number(out[0].nextCloseChangePct?.toFixed(2)), 3.13);

  // Sep 2 AMC -> Sep 3 close vs Sep 2 close (+10%)
  assertEquals(out[1].nextClosePrice, 121);
  assertEquals(out[1].nextCloseIsCurrent, false);
  assertEquals(Number(out[1].nextCloseChangePct?.toFixed(2)), 10);

  // Sep 2 BMO -> Sep 3 close vs Sep 1 close (+21%)
  assertEquals(out[2].nextClosePrice, 121);
  assertEquals(out[2].nextCloseIsCurrent, false);
  assertEquals(Number(out[2].nextCloseChangePct?.toFixed(2)), 21);
});

Deno.test("GET /api/ticker/:symbol/earnings returns merged earnings and reporting-day sharp moves", async () => {
  clearMarketCaches();
  clearEarningsCache();
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureWebSchema(db);
  const nowMs = Date.parse("2026-12-09T22:10:00Z");
  const t0 = Date.parse("2026-12-09T20:56:00Z") / 1000;

  const mockFetch: typeof fetch = (input) => {
    const url = String(input);
    if (url.includes("/v8/finance/chart/ADBE")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: "ADBE",
                    longName: "Adobe Inc.",
                    fullExchangeName: "NasdaqGS",
                    instrumentType: "EQUITY",
                    currency: "USD",
                    exchangeTimezoneName: "America/New_York",
                    regularMarketPrice: 208.1,
                    previousClose: 220.58,
                    currentTradingPeriod: {
                      pre: { start: Date.parse("2026-12-09T09:00:00Z") / 1000, end: Date.parse("2026-12-09T14:30:00Z") / 1000 },
                      regular: { start: Date.parse("2026-12-09T14:30:00Z") / 1000, end: Date.parse("2026-12-09T21:00:00Z") / 1000 },
                      post: { start: Date.parse("2026-12-09T21:00:00Z") / 1000, end: Date.parse("2026-12-10T01:00:00Z") / 1000 },
                    },
                  },
                  timestamp: [t0, t0 + 120, t0 + 240, t0 + 360, t0 + 480, t0 + 600],
                  indicators: {
                    quote: [{
                      open: [208.2, 208.3, 208.5, 208.9, 199.0, 193.0],
                      high: [208.3, 208.4, 208.6, 208.9, 199.0, 193.5],
                      low: [208.1, 208.2, 208.4, 198.5, 192.8, 192.9],
                      close: [208.2, 208.3, 208.5, 208.9, 199.0, 193.0],
                      volume: [1000, 1000, 1000, 5000, 8000, 4000],
                    }],
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url.includes("google.com/finance/quote/ADBE%3ANASDAQ")) {
      return Promise.resolve(
        new Response(
          buildGoogleHtml([
            [
              "/m/07zm31w",
              ["ADBE", "NASDAQ"],
              "Adobe Inc",
              2026,
              4,
              null,
              null,
              null,
              null,
              [6865999872, null, null, null, null, null, null, null, 6826871210, 6.38, 6.33, 0.00573, 0.00808, 1, null, null, "USD"],
              2,
              [Date.parse("2026-12-09T22:00:00Z") / 1000],
              2,
            ],
          ]),
          { status: 200, headers: { "Content-Type": "text/html" } },
        ),
      );
    }
    if (url.includes("finance.yahoo.com/quote/ADBE/")) {
      return Promise.resolve(
        new Response(
          buildYahooHtml("ADBE", {
            calendarEvents: {
              earnings: {
                earningsDate: [{ raw: Date.parse("2026-12-09T21:00:00Z") / 1000, fmt: "2026-12-09" }],
                earningsCallDate: [{ raw: Date.parse("2026-12-09T22:00:00Z") / 1000, fmt: "2026-12-09" }],
                isEarningsDateEstimate: false,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "text/html" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };

  const handler = createWebHttpHandler(db, { forcedUserId: 123, request: mockFetch, now: () => nowMs });

  const res = await handler(new Request("http://localhost:3000/api/ticker/ADBE/earnings"));
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.symbol, "ADBE");
  assertEquals(body.sources, ["google", "yahoo"]);
  assert(body.recent);
  assertEquals(body.recent.released, true);
  assertEquals(body.recent.sharpMoves.length, 1);
  assertEquals(body.recent.sharpMoves[0].direction, "down");
  assertEquals(Number(body.recent.sharpMoves[0].pct.toFixed(2)), -7.61);

  const conidRes = await handler(new Request("http://localhost:3000/api/ticker/CONID:12345/earnings"));
  assertEquals(conidRes.status, 200);
  const conidBody = await conidRes.json();
  assertEquals(conidBody.recent, null);
  assertEquals(conidBody.history, []);

  db.close();
});
