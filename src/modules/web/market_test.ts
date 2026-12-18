import { deepStrictEqual as assertEquals, ok as assert, rejects } from "node:assert/strict";
import {
  clearMarketCaches,
  computeMarketSession,
  fetchTickerChart,
  fetchTickerHoldings,
  fetchTickerSnapshot,
  instrumentName,
  searchTickers,
} from "./market.ts";
import {
  buildMarketStatusFromIbHours,
  parseIbHoursString,
} from "./ibkr_market.ts";

Deno.test("computeMarketSession detects PRE, REGULAR, POST, CLOSED, weekend rollover, and 24/7 crypto", () => {
  // Friday Nov 27, 2026 in New York (EST, UTC-5):
  // Pre: 04:00-09:30 EST -> 09:00-14:30 UTC
  // Regular: 09:30-16:00 EST -> 14:30-21:00 UTC
  // Post: 16:00-20:00 EST -> 21:00-01:00 UTC (Nov 28)
  const periods = {
    pre: {
      start: Date.UTC(2026, 10, 27, 9, 0, 0) / 1000,
      end: Date.UTC(2026, 10, 27, 14, 30, 0) / 1000,
    },
    regular: {
      start: Date.UTC(2026, 10, 27, 14, 30, 0) / 1000,
      end: Date.UTC(2026, 10, 27, 21, 0, 0) / 1000,
    },
    post: {
      start: Date.UTC(2026, 10, 27, 21, 0, 0) / 1000,
      end: Date.UTC(2026, 10, 28, 1, 0, 0) / 1000,
    },
  };

  // Pre-market at 08:00 EST (13:00 UTC)
  const preStatus = computeMarketSession({
    instrumentType: "EQUITY",
    timezone: "America/New_York",
    currentTradingPeriod: periods,
    nowMs: Date.UTC(2026, 10, 27, 13, 0, 0),
  });
  assertEquals(preStatus.state, "PRE");
  assertEquals(preStatus.isOpenNow, true);
  assertEquals(preStatus.isRegularOpen, false);
  assertEquals(preStatus.isExtendedHours, true);
  assertEquals(preStatus.nextRegularOpenAt, Date.UTC(2026, 10, 27, 14, 30, 0));

  // Regular open at 11:00 EST (16:00 UTC)
  const regStatus = computeMarketSession({
    instrumentType: "EQUITY",
    timezone: "America/New_York",
    currentTradingPeriod: periods,
    nowMs: Date.UTC(2026, 10, 27, 16, 0, 0),
  });
  assertEquals(regStatus.state, "REGULAR");
  assertEquals(regStatus.isRegularOpen, true);
  assertEquals(regStatus.nextRegularCloseAt, Date.UTC(2026, 10, 27, 21, 0, 0));

  // After-hours at 17:30 EST (22:30 UTC)
  const postStatus = computeMarketSession({
    instrumentType: "EQUITY",
    timezone: "America/New_York",
    currentTradingPeriod: periods,
    nowMs: Date.UTC(2026, 10, 27, 22, 30, 0),
  });
  assertEquals(postStatus.state, "POST");
  assertEquals(postStatus.isExtendedHours, true);
  assertEquals(postStatus.nextTransitionAt, Date.UTC(2026, 10, 28, 1, 0, 0));

  // Closed on Friday night 22:00 EST (Saturday 03:00 UTC) -> rolls over to Monday Nov 30 09:30 EST (14:30 UTC)
  const closedStatus = computeMarketSession({
    instrumentType: "EQUITY",
    timezone: "America/New_York",
    currentTradingPeriod: periods,
    nowMs: Date.UTC(2026, 10, 28, 3, 0, 0),
  });
  assertEquals(closedStatus.state, "CLOSED");
  assertEquals(closedStatus.isOpenNow, false);
  assertEquals(closedStatus.nextRegularOpenAt, Date.UTC(2026, 10, 30, 14, 30, 0));

  // Crypto is 24/7
  const cryptoStatus = computeMarketSession({
    instrumentType: "CRYPTOCURRENCY",
    timezone: "UTC",
    nowMs: Date.UTC(2026, 10, 28, 3, 0, 0),
  });
  assertEquals(cryptoStatus.state, "OPEN_24_7");
  assertEquals(cryptoStatus.isOpenNow, true);
});

Deno.test("fetchTickerChart extracts intraday pre/regular/post sessions, key points, dividends, and splits", async () => {
  clearMarketCaches();
  const preStart = Date.UTC(2026, 10, 27, 9, 0, 0) / 1000;
  const regStart = Date.UTC(2026, 10, 27, 14, 30, 0) / 1000;
  const regEnd = Date.UTC(2026, 10, 27, 21, 0, 0) / 1000;
  const postEnd = Date.UTC(2026, 10, 28, 1, 0, 0) / 1000;

  const mockFetch = ((_url: string | URL | Request) => {
    const payload = {
      chart: {
        result: [{
          meta: {
            symbol: "NVDA",
            shortName: "NVIDIA Corporation",
            fullExchangeName: "NasdaqGS",
            instrumentType: "EQUITY",
            currency: "USD",
            exchangeTimezoneName: "America/New_York",
            regularMarketPrice: 145.5,
            previousClose: 140.0,
            regularMarketOpen: 141.0,
            regularMarketDayHigh: 147.0,
            regularMarketDayLow: 140.5,
            regularMarketVolume: 42_000_000,
            fiftyTwoWeekHigh: 152.0,
            fiftyTwoWeekLow: 85.0,
            postMarketPrice: 146.2,
            postMarketTime: regEnd + 600,
            currentTradingPeriod: {
              pre: { start: preStart, end: regStart },
              regular: { start: regStart, end: regEnd },
              post: { start: regEnd, end: postEnd },
            },
            tradingPeriods: {
              pre: [[{ start: preStart, end: regStart }]],
              regular: [[{ start: regStart, end: regEnd }]],
              post: [[{ start: regEnd, end: postEnd }]],
            },
          },
          timestamp: [preStart + 1800, regStart + 300, regStart + 3600, regEnd + 600],
          indicators: {
            quote: [{
              open: [140.2, 141.0, 144.0, 145.5],
              high: [141.0, 147.0, 146.0, 146.4],
              low: [139.8, 140.5, 143.5, 145.2],
              close: [140.8, 144.5, 145.5, 146.2],
              volume: [100_000, 5_000_000, 3_000_000, 250_000],
            }],
          },
          events: {
            dividends: { d1: { date: regStart, amount: 0.01 } },
            splits: { s1: { date: regStart, numerator: 10, denominator: 1, splitRatio: "10:1" } },
          },
        }],
      },
    };
    return Promise.resolve(new Response(JSON.stringify(payload), { status: 200 }));
  }) as typeof fetch;

  const chart = await fetchTickerChart("nvda", "1d", mockFetch, (regEnd + 900) * 1000);
  assertEquals(chart.symbol, "NVDA");
  assertEquals(chart.marketStatus.state, "POST");
  assertEquals(chart.bars.length, 4);
  assertEquals(chart.bars.map((b) => b.session), ["pre", "regular", "regular", "post"]);
  assertEquals(chart.stats.periodHigh?.price, 147.0);
  assertEquals(chart.stats.periodLow?.price, 139.8);
  assertEquals(chart.extended?.session, "post");
  assertEquals(chart.extended?.price, 146.2);
  assertEquals(chart.dividends.length, 1);
  assertEquals(chart.splits[0]?.label, "10:1");
});

Deno.test("searchTickers filters and returns normalized results", async () => {
  clearMarketCaches();
  const mockFetch = (() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          quotes: [
            { symbol: "AAPL", shortname: "Apple Inc.", exchDisp: "NASDAQ", quoteType: "EQUITY" },
            { symbol: "VWCE.DE", longname: "Vanguard FTSE All-World", exchange: "GER", quoteType: "ETF" },
            { symbol: "NEWS_ITEM", quoteType: "STORY" },
          ],
        }),
        { status: 200 },
      ),
    )) as typeof fetch;

  const results = await searchTickers("aapl", mockFetch);
  assertEquals(results.length, 2);
  assertEquals(results[0].symbol, "AAPL");
  assertEquals(results[1].symbol, "VWCE.DE");
  assert(results.every((r) => r.quoteType !== "STORY"));
});

Deno.test("an intraday chart and snapshot share a request and include a newer timestamped quote", async () => {
  clearMarketCaches();
  const start = Date.parse("2026-11-27T14:30:00Z") / 1000;
  const now = (start + 90) * 1000;
  let quoteTime = start + 75;
  let requests = 0;
  const request = (() => {
    requests++;
    return Promise.resolve(Response.json({
      chart: {
        result: [{
          meta: {
            symbol: "AAPL",
            regularMarketPrice: 103,
            regularMarketTime: quoteTime,
            previousClose: 100,
            currentTradingPeriod: { regular: { start, end: start + 3600 } },
          },
          timestamp: [start, start + 60],
          indicators: { quote: [{ close: [100, 101] }] },
        }],
      },
    }));
  }) as typeof fetch;

  const [chart, snapshot] = await Promise.all([
    fetchTickerChart("AAPL", "1d", request, now),
    fetchTickerSnapshot("AAPL", request, now),
  ]);
  assertEquals(requests, 1);
  assertEquals(chart.bars.map(({ time, close }) => [time, close]), [
    [start * 1000, 100],
    [(start + 60) * 1000, 101],
    [(start + 75) * 1000, 103],
  ]);
  assertEquals(chart.bars.at(-1)?.volume, null);
  assertEquals(snapshot.sparkline, [100, 101, 103]);

  quoteTime = start + 60;
  const withOlderQuote = await fetchTickerChart("AAPL", "1d", request, now + 20_000);
  assertEquals(withOlderQuote.bars.map(({ close }) => close), [100, 101]);
});

Deno.test("IBKR tradingHours / liquidHours parser handles Black Friday early close and weekend rollover", () => {
  const tradingHours =
    "20261127:0400-20261127:1700;20261128:CLOSED;20261129:CLOSED;20261130:0400-20261130:2000";
  const liquidHours =
    "20261127:0930-20261127:1300;20261128:CLOSED;20261129:CLOSED;20261130:0930-20261130:1600";

  const parsed = parseIbHoursString(liquidHours, "America/New_York");
  assertEquals(parsed.length, 2);
  // Black Friday Nov 27, 2026: 09:30-13:00 EST = 14:30-18:00 UTC
  assertEquals(parsed[0].start, Date.UTC(2026, 10, 27, 14, 30, 0));
  assertEquals(parsed[0].end, Date.UTC(2026, 10, 27, 18, 0, 0));

  // At 14:00 EST (19:00 UTC) on Black Friday -> POST (after early 13:00 close, before 17:00 extended end)
  const postRes = buildMarketStatusFromIbHours({
    tradingHours,
    liquidHours,
    timeZoneId: "US/Eastern",
    nowMs: Date.UTC(2026, 10, 27, 19, 0, 0),
  });
  assertEquals(postRes.status.state, "POST");
  assertEquals(postRes.status.nextTransitionAt, Date.UTC(2026, 10, 27, 22, 0, 0));

  // At 18:00 EST (23:00 UTC) on Black Friday -> CLOSED, next regular open Monday Nov 30 09:30 EST (14:30 UTC)
  const closedRes = buildMarketStatusFromIbHours({
    tradingHours,
    liquidHours,
    timeZoneId: "US/Eastern",
    nowMs: Date.UTC(2026, 10, 27, 23, 0, 0),
  });
  assertEquals(closedRes.status.state, "CLOSED");
  assertEquals(closedRes.status.nextRegularOpenAt, Date.UTC(2026, 10, 30, 14, 30, 0));
});

Deno.test("instrument names prefer the long name without a fund's share class", () => {
  assertEquals(instrumentName("State Street SPDR S&P 500 UCITS ETF USD Accumulation UnHedged", "SSGA SPDR ETFS EUROPE I PLC SS"), "State Street SPDR S&P 500 UCITS ETF");
  assertEquals(instrumentName("iShares Edge MSCI USA Momentum Factor UCITS ETF USD (Acc)", "x"), "iShares Edge MSCI USA Momentum Factor UCITS ETF");
  assertEquals(instrumentName("Micron Technology, Inc.", "Micron Technology, Inc."), "Micron Technology, Inc.");
  assertEquals(instrumentName(undefined, "VANGUARD FUNDS PLC"), "VANGUARD FUNDS PLC");
  assertEquals(instrumentName(undefined, undefined), null);
});

Deno.test("ETF holdings use the matching embedded summary and cache valid weights, including empty results", async () => {
  clearMarketCaches();
  const summary = (symbol: string, rows: unknown[]) =>
    `<script type="application/json" data-sveltekit-fetched data-url="https://query1.finance.yahoo.com/v10/finance/quoteSummary/${symbol}?formatted=true&amp;modules=topHoldings">${JSON.stringify({
      body: JSON.stringify({ quoteSummary: { result: [{ topHoldings: { holdings: rows } }] } }),
    })}</script>`;
  const html = summary("OTHER", [
    { symbol: "WRONG", holdingPercent: { raw: 1 } },
  ]) + summary("CSPX.L", [
    { symbol: "AAA", holdingName: "A & A", holdingPercent: { raw: 0.0625 } },
    { symbol: "BBB", holdingPercent: { raw: 0.125 } },
    { holdingName: "Futures", holdingPercent: { raw: -0.02 } },
    { symbol: "INVALID", holdingPercent: { fmt: "20%" } },
  ]);
  const calls: string[] = [];
  const request: typeof fetch = (url) => {
    calls.push(String(url));
    const body = String(url).endsWith("/CSPX.L/") ? html : summary("EMPTY", []);
    return Promise.resolve(new Response(body));
  };
  const expected = { complete: false, holdings: [
    { symbol: "BBB", name: "BBB", weightPct: 12.5 },
    { symbol: "AAA", name: "A & A", weightPct: 6.25 },
    { symbol: "", name: "Futures", weightPct: -2 },
  ] };
  assertEquals(await Promise.all([
    fetchTickerHoldings("cspx.l", request, 0),
    fetchTickerHoldings("CSPX.L", request, 1),
  ]), [expected, expected]);
  assertEquals(await fetchTickerHoldings("EMPTY", request, 0), { holdings: [], complete: false });
  assertEquals(await fetchTickerHoldings("EMPTY", request, 1), { holdings: [], complete: false });
  assertEquals(calls, [
    "https://finance.yahoo.com/quote/CSPX.L/",
    "https://finance.yahoo.com/quote/EMPTY/",
  ]);

  await rejects(fetchTickerHoldings("CSPX.L", () => Promise.resolve(new Response(null, { status: 503 })), 900_000), /503/);
  assertEquals(await fetchTickerHoldings("CSPX.L", request, 900_001), expected);
});

Deno.test("VanEck UCITS holdings use the full issuer list and fall back when the issuer returns the wrong fund", async () => {
  clearMarketCaches();
  const stocks = Array.from({ length: 25 }, (_, index) => ({
    AssetClass: "Stock", Label: `TEST${index} US`, HoldingName: `Test ${index}`, Weight: String(index),
  }));
  const data = {
    Ticker: "UCTSMH", IsTopTen: false, TotalAmount: "25",
    Holdings: [...stocks, { AssetClass: "Cash", Label: "--", HoldingName: "Other/Cash", Weight: "0.01" }],
  };
  const request: typeof fetch = (input) => {
    const url = new URL(String(input));
    assertEquals(url.hostname, "www.vaneck.com");
    assertEquals(url.searchParams.get("ticker"), "UCTSMH");
    return Promise.resolve(Response.json({ data }));
  };
  const result = await fetchTickerHoldings("SMH.L", request, 0);
  assertEquals(result.complete, true);
  assertEquals(result.holdings.length, 25);
  assertEquals(result.holdings[0], { symbol: "TEST24", name: "Test 24", weightPct: 24 });
  assertEquals(await fetchTickerHoldings("SMGB.L", request, 0), result);

  const fallback: typeof fetch = (input) => {
    const url = new URL(String(input));
    if (url.hostname === "www.vaneck.com") return Promise.resolve(Response.json({ data: { ...data, Ticker: "SMH" } }));
    assertEquals(url.href, "https://finance.yahoo.com/quote/SMH.L/");
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  assertEquals(await fetchTickerHoldings("SMH.L", fallback, 900_000), { holdings: [], complete: false });
});

Deno.test("iShares Momentum holdings use the issuer's equity count and percentage weights", async () => {
  clearMarketCaches();
  const columns = {
    assetClass: { value: ["Equity", "Cash", "Equity", "Futures"] },
    ticker: { value: ["AAA", "USD", "BBB", "ESZ6"] },
    issueName: { value: ["A & A", "US Dollar", "B & B", "Futures"] },
    holdingPercent: { value: [2.4, 0.1, 4.7, 0] },
  };
  const response = (dataPointsByNameMap: unknown) => Response.json({
    productId: 285208,
    componentsByNameMap: {
      holdings: { containersByNameMap: { all: { hasData: true, dataPointsByNameMap } } },
    },
  });
  const request: typeof fetch = (input) => {
    const url = new URL(String(input));
    assertEquals(url.hostname, "www.ishares.com");
    assertEquals(url.searchParams.get("portfolioId"), "285208");
    assertEquals(url.searchParams.get("component"), "holdings.all");
    return Promise.resolve(response(columns));
  };
  const result = await fetchTickerHoldings("IUMO.L", request, 0);
  assertEquals(result, {
    complete: true,
    holdings: [
      { symbol: "BBB", name: "B & B", weightPct: 4.7 },
      { symbol: "AAA", name: "A & A", weightPct: 2.4 },
    ],
  });
  assertEquals(await fetchTickerHoldings("QDVA.DE", request, 0), result);

  const fallback: typeof fetch = (input) => {
    const url = new URL(String(input));
    if (url.hostname === "www.ishares.com") {
      return Promise.resolve(response({ ...columns, holdingPercent: { value: [2.4] } }));
    }
    assertEquals(url.href, "https://finance.yahoo.com/quote/IUMO.L/");
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  assertEquals(await fetchTickerHoldings("IUMO.L", fallback, 900_000), { holdings: [], complete: false });
});

Deno.test("pre-market, regular, and after-hours use current price, previous after-hours close, and per-bracket delta", async () => {
  clearMarketCaches();
  const prevPreStart = Date.UTC(2026, 11, 17, 9, 0, 0) / 1000;
  const prevRegStart = Date.UTC(2026, 11, 17, 14, 30, 0) / 1000;
  const prevRegEnd = Date.UTC(2026, 11, 17, 21, 0, 0) / 1000;
  const prevPostEnd = Date.UTC(2026, 11, 18, 1, 0, 0) / 1000;
  const preStart = Date.UTC(2026, 11, 18, 9, 0, 0) / 1000;
  const regStart = Date.UTC(2026, 11, 18, 14, 30, 0) / 1000;
  const regEnd = Date.UTC(2026, 11, 18, 21, 0, 0) / 1000;
  const postEnd = Date.UTC(2026, 11, 19, 1, 0, 0) / 1000;
  const nowPreMs = Date.UTC(2026, 11, 18, 11, 50, 0);

  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    const range = url.searchParams.get("range");
    const is5d = range === "5d";
    const is1mo = range === "1mo";
    const payload = {
      chart: {
        result: [{
          meta: {
            symbol: "ANT",
            longName: "Anthropic, PBC",
            fullExchangeName: "NasdaqGS",
            instrumentType: "EQUITY",
            currency: "USD",
            exchangeTimezoneName: "America/New_York",
            hasPrePostMarketData: true,
            regularMarketPrice: 137.5,
            regularMarketTime: prevRegEnd + 1,
            previousClose: 131.4,
            chartPreviousClose: is5d ? 121.64 : 131.4,
            currentTradingPeriod: {
              pre: { start: preStart, end: regStart },
              regular: { start: regStart, end: regEnd },
              post: { start: regEnd, end: postEnd },
            },
            tradingPeriods: {
              pre: is5d
                ? [[{ start: prevPreStart, end: prevRegStart }], [{ start: preStart, end: regStart }]]
                : [[{ start: preStart, end: regStart }]],
              regular: is5d
                ? [[{ start: prevRegStart, end: prevRegEnd }], [{ start: regStart, end: regEnd }]]
                : [[{ start: regStart, end: regEnd }]],
              post: is5d
                ? [[{ start: prevRegEnd, end: prevPostEnd }], [{ start: regEnd, end: postEnd }]]
                : [[{ start: regEnd, end: postEnd }]],
            },
          },
          timestamp: is5d
            ? [prevPreStart + 900, prevRegEnd - 900, prevPostEnd - 900, preStart, preStart + 10_200]
            : is1mo
            ? [prevRegEnd]
            : [preStart, preStart + 10_200],
          indicators: {
            quote: [{
              open: is5d
                ? [135.0, 137.0, 138.62, 139.09, 139.8]
                : is1mo
                ? [132.0]
                : [139.09, 139.8],
              high: is5d
                ? [135.5, 137.6, 138.7, 139.4, 140.2]
                : is1mo
                ? [138.0]
                : [139.4, 140.2],
              low: is5d
                ? [134.8, 136.8, 138.2, 139.0, 139.7]
                : is1mo
                ? [131.5]
                : [139.0, 139.7],
              close: is5d
                ? [135.4, 137.5, 138.36, 139.39, 140.13]
                : is1mo
                ? [137.5]
                : [139.39, 140.13],
              volume: is5d ? [10_000, 50_000, 5_000, 12_000, 20_000] : is1mo ? [1_000_000] : [12_000, 20_000],
            }],
          },
        }],
      },
    };
    return Promise.resolve(Response.json(payload));
  }) as typeof fetch;

  const [chart1d, chart5d, chart1m, snapshot] = await Promise.all([
    fetchTickerChart("ANT", "1d", mockFetch, nowPreMs),
    fetchTickerChart("ANT", "5d", mockFetch, nowPreMs),
    fetchTickerChart("ANT", "1m", mockFetch, nowPreMs),
    fetchTickerSnapshot("ANT", mockFetch, nowPreMs),
  ]);

  // Current price is always live pre-market (140.13); day change is from yesterday's after-hours close (138.36).
  assertEquals(chart1d.marketStatus.state, "PRE");
  assertEquals(chart1d.price, 140.13);
  assertEquals(chart1d.previousClose, 138.36);
  assertEquals(chart1d.stats.periodOpen, 138.36);
  assert(Math.abs((chart1d.change ?? 0) - 1.77) < 1e-9);
  assert(Math.abs((chart1d.changePct ?? 0) - (1.77 / 138.36) * 100) < 1e-9);

  // Current bracket pill is Pre-market: move from pre-market open (139.09) to current price (140.13).
  assertEquals(chart1d.sessionChange?.session, "pre");
  assertEquals(chart1d.sessionChange?.open, 139.09);
  assert(Math.abs((chart1d.sessionChange?.change ?? 0) - 1.04) < 1e-9);
  assert(Math.abs((chart1d.sessionChange?.changePct ?? 0) - (1.04 / 139.09) * 100) < 1e-9);

  // 5d, 1m (non-intraday overlay), and snapshot all stay consistent with 1d.
  for (const item of [chart5d, chart1m, snapshot]) {
    assertEquals(item.price, 140.13);
    assertEquals(item.previousClose, 138.36);
    assert(Math.abs((item.change ?? 0) - 1.77) < 1e-9);
    assertEquals(item.sessionChange?.session, "pre");
    assert(Math.abs((item.sessionChange?.change ?? 0) - 1.04) < 1e-9);
  }

  // Regular session: bracket switches to Regular (open -> current), left change still uses yesterday's AH close (138.36).
  clearMarketCaches();
  const nowRegMs = Date.UTC(2026, 11, 18, 16, 0, 0);
  const regFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    const is5d = url.searchParams.get("range") === "5d";
    return Promise.resolve(Response.json({
      chart: {
        result: [{
          meta: {
            symbol: "ANT",
            instrumentType: "EQUITY",
            currency: "USD",
            exchangeTimezoneName: "America/New_York",
            hasPrePostMarketData: true,
            regularMarketPrice: 142.0,
            regularMarketOpen: 140.5,
            regularMarketTime: nowRegMs / 1000,
            previousClose: 137.5,
            currentTradingPeriod: {
              pre: { start: preStart, end: regStart },
              regular: { start: regStart, end: regEnd },
              post: { start: regEnd, end: postEnd },
            },
            tradingPeriods: {
              pre: [[{ start: preStart, end: regStart }]],
              regular: [[{ start: regStart, end: regEnd }]],
              post: is5d ? [[{ start: prevRegEnd, end: prevPostEnd }], [{ start: regEnd, end: postEnd }]] : [[{ start: regEnd, end: postEnd }]],
            },
          },
          timestamp: is5d ? [prevPostEnd - 900, regStart, regStart + 3600] : [regStart, regStart + 3600],
          indicators: {
            quote: [{
              open: is5d ? [138.6, 140.5, 141.2] : [140.5, 141.2],
              close: is5d ? [138.36, 141.0, 142.0] : [141.0, 142.0],
            }],
          },
        }],
      },
    }));
  }) as typeof fetch;

  const regChart = await fetchTickerChart("ANT", "1d", regFetch, nowRegMs);
  assertEquals(regChart.marketStatus.state, "REGULAR");
  assertEquals(regChart.price, 142.0);
  assertEquals(regChart.previousClose, 138.36);
  assert(Math.abs((regChart.change ?? 0) - 3.64) < 1e-9);
  assertEquals(regChart.sessionChange?.session, "regular");
  assertEquals(regChart.sessionChange?.open, 140.5);
  assert(Math.abs((regChart.sessionChange?.change ?? 0) - 1.5) < 1e-9);

  // If today's pre-market has not printed a bar yet on 5d, yesterday's pre-market bar must not leak in.
  clearMarketCaches();
  const noTodayPreFetch = (() =>
    Promise.resolve(Response.json({
      chart: {
        result: [{
          meta: {
            symbol: "ANT",
            instrumentType: "EQUITY",
            currency: "USD",
            exchangeTimezoneName: "America/New_York",
            regularMarketPrice: 137.5,
            regularMarketTime: prevRegEnd + 1,
            previousClose: 131.4,
            currentTradingPeriod: {
              pre: { start: preStart, end: regStart },
              regular: { start: regStart, end: regEnd },
              post: { start: regEnd, end: postEnd },
            },
            tradingPeriods: {
              pre: [[{ start: prevPreStart, end: prevRegStart }], [{ start: preStart, end: regStart }]],
              regular: [[{ start: regStart, end: regEnd }]],
              post: [[{ start: regEnd, end: postEnd }]],
            },
          },
          timestamp: [prevPreStart + 900],
          indicators: { quote: [{ close: [135.4] }] },
        }],
      },
    }))) as typeof fetch;

  const emptyPre5d = await fetchTickerChart("ANT", "5d", noTodayPreFetch, nowPreMs);
  assertEquals(emptyPre5d.extended, null);
  assertEquals(emptyPre5d.sessionChange, null);
  assertEquals(emptyPre5d.previousClose, 137.5);
});
