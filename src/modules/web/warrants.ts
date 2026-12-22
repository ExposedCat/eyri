import { logFetch } from "../../utils/fetch_logging.ts";
import type { Database } from "../database/setup.ts";
import type { IntegrationPortfolioPosition } from "../integrations/types.ts";
import { MORGAN_STANLEY_PREFIX, morganStanleyIsin } from "../market_data/morgan_stanley.ts";
import {
  readCachedVontobelHistory,
  readCachedVontobelQuote,
  VONTOBEL_PREFIX,
  vontobelIsin,
} from "../market_data/vontobel.ts";
import { parseIbLocalDateTime } from "./ibkr_market.ts";
import {
  computeMarketSession,
  downsampleSparkline,
  type TickerBar,
  type TickerChartData,
  type TickerRange,
  type TickerSnapshot,
} from "./market.ts";

type PricePoint = { time: number; close: number };
type Issuer = "vontobel" | "morgan_stanley";

const TIMEZONE = "Europe/Berlin";
const HEADERS = { "User-Agent": "Mozilla/5.0 Eyri/1.0", Accept: "application/json" };
const DAILY_RANGE_DAYS: Partial<Record<TickerRange, number>> = { "1m": 31, "3m": 92, "6m": 183, "1y": 366, "5y": 1827 };
const cache = new Map<string, { expiresAt: number; promise: Promise<PricePoint[]> }>();

export function warrantChartSymbol(position: Pick<IntegrationPortfolioPosition, "ticker" | "currency" | "isin" | "assetCategory">) {
  const vontobel = vontobelIsin(position);
  if (vontobel) return VONTOBEL_PREFIX + vontobel;
  const morganStanley = morganStanleyIsin(position);
  return morganStanley ? MORGAN_STANLEY_PREFIX + morganStanley : null;
}

function parseWarrantSymbol(symbol: string): { issuer: Issuer; isin: string } | null {
  if (symbol.startsWith(VONTOBEL_PREFIX)) return { issuer: "vontobel", isin: symbol.slice(VONTOBEL_PREFIX.length) };
  if (symbol.startsWith(MORGAN_STANLEY_PREFIX)) return { issuer: "morgan_stanley", isin: symbol.slice(MORGAN_STANLEY_PREFIX.length) };
  return null;
}

export const isWarrantSymbol = (symbol: string) => parseWarrantSymbol(symbol) !== null;

async function getJson(url: string, label: string, request: typeof fetch) {
  return await logFetch(label, async () => {
    const response = await request(url, { headers: HEADERS, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 404 ? "The issuer has no prices for this warrant." : `Warrant price feed returned HTTP ${response.status}.`,
      );
    }
    return await response.json();
  });
}

async function fetchVontobelPoints(isin: string, detail: number, request: typeof fetch): Promise<PricePoint[]> {
  const data = await getJson(
    `https://markets.vontobel.com/api/v1/charts/products/${isin}/detail/${detail}?c=de-de`,
    `Web Vontobel chart ${isin} ${detail}`,
    request,
  );
  const series = data?.payload?.series?.find((item: { isProduct?: boolean; priceIdentifier?: string }) =>
    item.isProduct === true && item.priceIdentifier === isin
  );
  return (series?.points ?? [])
    .filter((point: { timestamp?: unknown; bid?: unknown }) =>
      Number.isFinite(point.timestamp) && Number.isFinite(point.bid) && (point.bid as number) > 0
    )
    .map((point: { timestamp: number; bid: number }) => ({ time: point.timestamp, close: point.bid }));
}

async function fetchMorganStanleyPoints(isin: string, daily: boolean, request: typeof fetch): Promise<PricePoint[]> {
  const data = await getJson(
    `https://zertifikate.morganstanley.com/de-DE/UnitedChart/ProductChartData?friendlyId=${isin}&period=${daily ? "FiveYears" : "OneWeek"}`,
    `Web Morgan Stanley chart ${isin} ${daily ? "daily" : "week"}`,
    request,
  );
  if (data?.IsNormalized !== false) return [];
  const series = (data.Diagrams ?? []).find((item: { Name?: string }) => item.Name === data.ProductName);
  return (series?.Data ?? [])
    .filter((point: unknown) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]) && point[1] > 0)
    .map((point: [number, number]) => ({ time: point[0], close: point[1] }));
}

function loadPoints(issuer: Issuer, isin: string, kind: "day" | "week" | "daily", request: typeof fetch, nowMs: number) {
  const key = `${issuer}:${isin}:${issuer === "morgan_stanley" && kind !== "daily" ? "week" : kind}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt > nowMs) return hit.promise;
  const detail = { day: 1, week: 2, daily: 6 }[kind];
  const promise = (issuer === "vontobel"
    ? fetchVontobelPoints(isin, detail, request)
    : fetchMorganStanleyPoints(isin, kind === "daily", request))
    .then((points) => points.sort((first, second) => first.time - second.time));
  promise.then((points) => {
    if (!points.length && cache.get(key)?.promise === promise) cache.delete(key);
  }, () => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
  });
  const intradayTtl = () => {
    const status = tradingStatus(nowMs);
    if (status.state !== "CLOSED") return 20_000;
    const untilOpen = status.nextTransitionAt !== null ? status.nextTransitionAt - nowMs : 10 * 60_000;
    return Math.min(10 * 60_000, Math.max(20_000, untilOpen));
  };
  cache.set(key, { expiresAt: nowMs + (kind === "daily" ? 10 * 60_000 : intradayTtl()), promise });
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return promise;
}

const berlinDate = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" });

function tradingStatus(nowMs: number) {
  const today = berlinDate.format(new Date(nowMs)).replaceAll("-", "");
  const start = parseIbLocalDateTime(today, "0800", TIMEZONE)!;
  const end = parseIbLocalDateTime(today, "2200", TIMEZONE)!;
  return computeMarketSession({
    instrumentType: "EQUITY",
    timezone: TIMEZONE,
    currentTradingPeriod: { regular: { start: start / 1000, end: end / 1000 } },
    nowMs,
  });
}

function cachedVontobelPoints(db: Database, isin: string): { time: number; close: number; date: string }[] {
  const history = readCachedVontobelHistory(db, isin);
  const quote = readCachedVontobelQuote(db, isin);
  const byDate = new Map<string, { time: number; close: number; date: string }>();
  for (const bar of history?.bars ?? []) {
    if (bar.close > 0) byDate.set(bar.date, { time: Date.parse(bar.date), close: bar.close, date: bar.date });
  }
  if (quote && quote.bid > 0) {
    const date = quote.timestamp.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      byDate.set(date, { time: Date.parse(quote.timestamp), close: quote.bid, date });
    }
  }
  return [...byDate.values()].sort((first, second) => first.date.localeCompare(second.date));
}

export async function fetchWarrantChart(
  symbol: string,
  range: TickerRange,
  request: typeof fetch = fetch,
  nowMs = Date.now(),
  db?: Database,
): Promise<TickerChartData> {
  const parsed = parseWarrantSymbol(symbol);
  if (!parsed) throw new Error("Unsupported warrant symbol.");
  const requestedIntraday = range === "1d" || range === "5d";
  let recent: PricePoint[] = [];
  let points: PricePoint[] | null = null;
  let liveError: unknown;
  try {
    [recent, points] = await Promise.all([
      loadPoints(parsed.issuer, parsed.isin, "day", request, nowMs),
      range === "1d" ? null : loadPoints(parsed.issuer, parsed.isin, requestedIntraday ? "week" : "daily", request, nowMs),
    ]);
  } catch (error) {
    liveError = error;
  }

  let intraday = requestedIntraday;
  let warning: string | undefined;
  let recentDated: { time: number; close: number; date: string }[];
  let dated: { time: number; close: number; date: string }[];

  if (!recent.length) {
    const cached = parsed.issuer === "vontobel" && db ? cachedVontobelPoints(db, parsed.isin) : [];
    if (!cached.length) {
      if (liveError) throw liveError;
      throw new Error("The issuer has no prices for this warrant.");
    }
    intraday = false;
    recentDated = cached;
    dated = cached;
    warning = `Using cached Vontobel prices (through ${cached.at(-1)!.date}); issuer feed unavailable.`;
  } else {
    const withDates = (list: PricePoint[], daily: boolean) =>
      list.map((point) => ({
        ...point,
        date: daily ? new Date(point.time).toISOString().slice(0, 10) : berlinDate.format(new Date(point.time)),
      }));
    recentDated = withDates(recent, false);
    const latestLive = recentDated.at(-1)!;
    dated = points === null ? recentDated : withDates(points, !intraday);
    if (points !== null && intraday) {
      const lastTime = dated.at(-1)?.time ?? 0;
      for (const point of recentDated) {
        if (point.time > lastTime) dated.push(point);
      }
    } else if (!intraday) {
      if (dated.at(-1)?.date === latestLive.date) dated.pop();
      if ((dated.at(-1)?.date ?? "") < latestLive.date) dated.push(latestLive);
    }
  }
  const latest = recentDated.at(-1)!;
  const dates = [...new Set(dated.map((point) => point.date))];
  let selected = dated;
  if (intraday) {
    const keep = new Set(dates.slice(range === "1d" ? -1 : -5));
    selected = dated.filter((point) => keep.has(point.date));
  } else if (range === "1d" || range === "5d") {
    selected = dated.slice(range === "1d" ? -2 : -5);
  } else if (range === "ytd") {
    selected = dated.filter((point) => point.date >= `${new Date(nowMs).getUTCFullYear()}-01-01`);
  } else if (DAILY_RANGE_DAYS[range]) {
    const cutoff = new Date(nowMs - DAILY_RANGE_DAYS[range]! * 86_400_000).toISOString().slice(0, 10);
    selected = dated.filter((point) => point.date >= cutoff);
  }
  if (!selected.length) selected = dated.slice(-2);

  const bars: TickerBar[] = selected.map((point) => ({
    time: point.time,
    date: point.date,
    open: point.close,
    high: point.close,
    low: point.close,
    close: point.close,
    volume: null,
    session: "regular",
  }));
  const price = latest.close;
  const previousClose = recentDated.findLast((point) => point.date < latest.date)?.close ?? null;
  const change = previousClose ? price - previousClose : null;
  const changePct = previousClose && change !== null ? (change / previousClose) * 100 : null;
  const extreme = (pick: (first: TickerBar, second: TickerBar) => boolean) => {
    const bar = bars.reduce((best, current) => (pick(current, best) ? current : best));
    return { time: bar.time, date: bar.date, price: bar.close };
  };
  const today = recentDated.filter((point) => point.date === latest.date).map((point) => point.close);
  const periodOpen = range === "1d" ? previousClose : bars[0].close;

  return {
    symbol,
    name: parsed.issuer === "vontobel" ? "Vontobel warrant" : "Morgan Stanley warrant",
    exchange: `${parsed.isin} · Issuer bid`,
    instrumentType: "WARRANT",
    currency: "EUR",
    timezone: TIMEZONE,
    range,
    interval: intraday ? "intraday" : "1d",
    intraday,
    price,
    previousClose,
    change,
    changePct,
    regularPrice: price,
    regularChange: change,
    regularChangePct: changePct,
    extended: null,
    stats: {
      open: today[0] ?? null,
      dayHigh: intraday ? Math.max(...today) : null,
      dayLow: intraday ? Math.min(...today) : null,
      volume: null,
      fiftyTwoWeekHigh: null,
      fiftyTwoWeekLow: null,
      periodOpen,
      periodClose: price,
      periodChange: periodOpen !== null ? price - periodOpen : null,
      periodChangePct: periodOpen ? ((price - periodOpen) / periodOpen) * 100 : null,
      periodHigh: extreme((first, second) => first.close > second.close),
      periodLow: extreme((first, second) => first.close < second.close),
    },
    marketStatus: tradingStatus(nowMs),
    bars,
    dividends: [],
    splits: [],
    ...(warning ? { warning } : {}),
  };
}

export async function fetchWarrantSnapshot(
  symbol: string,
  request: typeof fetch = fetch,
  nowMs = Date.now(),
  db?: Database,
): Promise<TickerSnapshot> {
  const chart = await fetchWarrantChart(symbol, "1d", request, nowMs, db);
  return {
    symbol,
    name: chart.name,
    exchange: chart.exchange,
    currency: chart.currency,
    instrumentType: chart.instrumentType,
    price: chart.regularPrice,
    previousClose: chart.previousClose,
    change: chart.regularChange,
    changePct: chart.regularChangePct,
    extended: null,
    marketStatus: chart.marketStatus,
    sparkline: downsampleSparkline(chart.bars.map((bar) => bar.close)),
  };
}
