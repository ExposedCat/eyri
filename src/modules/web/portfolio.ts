import {
  fetchConversionRates,
  fetchHistoricalUsdConversionRates,
  historicalUsdFactor,
} from "../../utils/exchange_rates.ts";
import { getUserBucket, getUserBuckets, readBucketAssignments } from "../database/bucket.ts";
import { getUserIntegrations } from "../database/integration.ts";
import type { Database } from "../database/setup.ts";
import { readUser } from "../database/user.ts";
import { describeIntegration } from "../integrations/description.ts";
import type { IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import { fetchIntegratedIbkrStockQuotes } from "../integrations/ibkr/quotes.ts";
import { conversionFactor } from "../integrations/usd.ts";
import { sharedYahooHistoryCache } from "../market_data/yahoo.ts";
import { dayAfter } from "../market_data/history.ts";
import { formatCachedVontobelWarning } from "../market_data/vontobel.ts";
import { hasTrading212OrderHistory } from "../integrations/trading212/adapter.ts";
import { readTrading212Sync, Trading212ExportPending } from "../integrations/trading212/sync_status.ts";
import {
  adjustOrderForCorporateActions,
  currentStockTicker,
} from "../market_data/corporate_actions.ts";
import { historicalQuoteMultiplier, yahooOptionContract } from "../market_data/options.ts";
import {
  type AllTimeDataset,
  hasChartBenchmarkInputs,
  historyCache,
  loadAllTimeDataset,
  switchChartBenchmarks,
} from "../tickers/alltime_chart.ts";
import { benchmarkForKind, benchmarkWithFundingBasis } from "../tickers/benchmark_capital.ts";
import {
  CHART_BENCHMARKS,
  type ChartBenchmarkIndex,
  loadChartBenchmark,
} from "../tickers/chart_benchmark.ts";
import { withChartGifts } from "../tickers/chart_gifts.ts";
import { readTickerLabelPreferences } from "../tickers/decorations.ts";
import { accountFxInputs, separateWalletFxIntegrationIds } from "../tickers/account_fx.ts";
import { readSplitsByTicker } from "../tickers/fifo.ts";
import {
  fxConversionOrders,
  getElapsedPeriod,
  getOrderTransactionKey,
  isCurrencyConversionOrder,
  isDisplayableOrder,
  isOptionPosition,
  isStockPosition,
  positionPerformancesInCurrency,
  summarizePositionPerformances,
} from "../tickers/portfolio.ts";
import { requireReportNumber } from "../../utils/report_value.ts";
import {
  fetchPortfolioView,
  hasPortfolioViewIntegrations,
} from "../tickers/portfolio_view.ts";
import type { ReportFilter } from "../tickers/performance_command.ts";
import { type ReportRuntime, runReport } from "../mcp/reports.ts";
import { ensureWebSchema } from "./auth.ts";
import { sanitizeSymbol } from "./market.ts";
import { warrantChartSymbol } from "./warrants.ts";

export type WatchlistItem = {
  symbol: string;
  addedAt: number;
};

const EMOJI_PATTERN = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200D|\uFE0F/gu;

export type WebPersonalChartKind = "alltime" | "perf" | "worth";
export type WebBenchmarkOption = "none" | ChartBenchmarkIndex | string;

export const isPresetBenchmark = (value: string): value is ChartBenchmarkIndex => Object.hasOwn(CHART_BENCHMARKS, value);

export type PersonalChartPoint = {
  date: string;
  value: number | null;
  returnPct: number | null;
  benchmarkValue: number | null;
  benchmarkReturnPct: number | null;
  // Currency P/L on cash kept separate from `value`, and the capital behind `returnPct`.
  fx: number | null;
  capital: number | null;
};

export type PersonalChartKeyPoints = {
  peakValue: { date: string; value: number } | null;
  troughValue: { date: string; value: number } | null;
  peakReturn: { date: string; value: number } | null;
  troughReturn: { date: string; value: number } | null;
  maxDrawdown: { pct: number; peakDate: string; troughDate: string } | null;
  bestDay: { date: string; delta: number } | null;
  worstDay: { date: string; delta: number } | null;
};

export type WebPersonalChartResponse = {
  currency: string;
  kind: WebPersonalChartKind;
  filter: ReportFilter | "all";
  bucketName: string | null;
  benchmark: WebBenchmarkOption;
  benchmarkLabel: string | null;
  hasBenchmark: boolean;
  notes: string[];
  purchaseDates: string[];
  saleDates: string[];
  points: PersonalChartPoint[];
  keyPoints: PersonalChartKeyPoints;
  cached?: boolean;
  historySyncPending?: boolean;
  refreshing?: boolean;
  updatedAt?: string;
};

export type UserTickerTrade = {
  date: string;
  side: "buy" | "sell" | "dividend";
  quantity: number;
  price: number | null;
  quotePrice?: number;
  currency: string;
  total: number | null;
  pnl: number | null;
  returnPct: number | null;
};

export type UserTickerRealized = {
  shares: number;
  averageBuyPrice: number | null;
  averageSellPrice: number | null;
  cost: number;
  proceeds: number;
  pnl: number;
  returnPct: number;
  period: string | null;
};

export type UserTickerContext = {
  symbol: string;
  currency: string;
  position: {
    ticker: string;
    amount: number;
    averagePrice: number | null;
    currentPrice: number | null;
    cost: number | null;
    value: number | null;
    pnl: number | null;
    returnPct: number | null;
    dailyPnl: number | null;
    dailyPct: number | null;
    period: string | null;
  } | null;
  realized: UserTickerRealized | null;
  trades: UserTickerTrade[];
};

type PortfolioViewValue = Awaited<ReturnType<typeof fetchPortfolioView>>;
type ViewCacheEntry = {
  createdAt: number;
  expiresAt: number;
  promise: Promise<PortfolioViewValue>;
  /** Last successfully loaded view for this key, served while a refresh runs. */
  settled?: { at: number; value: PortfolioViewValue };
  inFlight?: boolean;
};

type CachedFxResponse = { status: number; body: string; contentType: string };

type CacheBucket = {
  views: Map<string, ViewCacheEntry>;
  datasets: Map<string, { createdAt: number; expiresAt: number; promise: Promise<AllTimeDataset> }>;
  fxResponses: Map<string, { expiresAt: number; status: number; body: string }>;
  fxInFlight: Map<string, Promise<CachedFxResponse>>;
  customBenchmarks: Map<string, { expiresAt: number; promise: Promise<NonNullable<AllTimeDataset["benchmark"]>> }>;
};

const VIEW_CACHE_TTL_MS = 60_000;
/** How long an expired view may still be served instantly while it refreshes in the background. */
const VIEW_STALE_MAX_MS = 15 * 60_000;
const TICKER_CONTEXT_TTL_MS = 60_000;
const DATASET_CACHE_TTL_MS = 60_000;
const FX_CACHE_TTL_MS = 120_000;
const CUSTOM_BENCHMARK_TTL_MS = 10 * 60_000;
const WATCHLIST_LIMIT = 40;
const dbCaches = new WeakMap<Database, CacheBucket>();
const backgroundChartRefreshes = new WeakMap<Database, Map<string, Promise<AllTimeDataset>>>();

function readPersistentChartCache(
  db: Database,
  cacheKey: string,
): { dataset: AllTimeDataset; updatedAt: string; ageMs: number } | null {
  ensureWebSchema(db);
  const row = db
    .prepare("SELECT dataset_json, updated_at FROM web_personal_chart_cache WHERE cache_key = ?")
    .get(cacheKey) as { dataset_json: string; updated_at: string } | undefined;
  if (!row) return null;
  try {
    const dataset = JSON.parse(row.dataset_json) as AllTimeDataset;
    if (
      !dataset ||
      dataset.fundingReturnVersion !== 6 ||
      (dataset.kind === "worth" && !dataset.worthPositionsOnly) ||
      !Array.isArray(dataset.points) ||
      !Array.isArray(dataset.saleDates) ||
      isTransientlyDegradedDataset(dataset)
    ) {
      return null;
    }
    const ts = Date.parse(row.updated_at);
    return {
      dataset,
      updatedAt: row.updated_at,
      ageMs: Number.isFinite(ts) ? Math.max(0, Date.now() - ts) : Infinity,
    };
  } catch {
    return null;
  }
}

function writePersistentChartCache(
  db: Database,
  cacheKey: string,
  userId: number,
  dataset: AllTimeDataset,
  nowMs = Date.now(),
): string {
  ensureWebSchema(db);
  const updatedAt = new Date(nowMs).toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO web_personal_chart_cache (cache_key, user_id, dataset_json, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(cacheKey, userId, JSON.stringify(dataset), updatedAt);
  return updatedAt;
}

// Reuse any matching Telegram /chart dataset already saved in SQLite so the first
// web visit renders instantly without waiting for a cold option/history replay.
function readTelegramSavedChartDataset(
  db: Database,
  userId: number,
  bucketName: string | null,
  kind: WebPersonalChartKind,
  filter: ReportFilter | undefined,
): AllTimeDataset | null {
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'alltime_chart_sessions'")
      .get();
    if (!hasTable) return null;
    const rows = db
      .prepare("SELECT datasets FROM alltime_chart_sessions ORDER BY rowid DESC LIMIT 25")
      .all() as { datasets: string }[];
    for (const row of rows) {
      let parsed: AllTimeDataset[];
      try {
        parsed = JSON.parse(row.datasets);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const match = parsed.find((d) =>
        d &&
        d.fundingReturnVersion === 6 &&
        (d.kind !== "worth" || d.worthPositionsOnly === true) &&
        Array.isArray(d.saleDates) &&
        d.userId === userId &&
        (d.bucketName ?? null) === bucketName &&
        (d.kind ?? "alltime") === kind &&
        (d.filter ?? undefined) === filter &&
        Array.isArray(d.points) &&
        d.points.length > 0 &&
        !isTransientlyDegradedDataset(d)
      );
      if (match) return match;
    }
  } catch {
    // Ignore optional table read errors.
  }
  return null;
}

const TRANSIENT_DEGRADED_CHART_NOTE =
  /^(?:Currency P\/L excluded:.*(?:timed out|connection failed|HTTP \d+|rate request failed|reply is not JSON|sent a |conversion rate missing)|Live valuation missing;)/;

function isTransientlyDegradedDataset(dataset: AllTimeDataset): boolean {
  return (dataset.notes ?? []).some((note) => TRANSIENT_DEGRADED_CHART_NOTE.test(note));
}

function getDbCache(db: Database): CacheBucket {
  let bucket = dbCaches.get(db);
  if (!bucket) {
    bucket = {
      views: new Map(),
      datasets: new Map(),
      fxResponses: new Map(),
      fxInFlight: new Map(),
      customBenchmarks: new Map(),
    };
    dbCaches.set(db, bucket);
  }
  return bucket;
}

export function clearUserPortfolioCaches(db: Database, userId: number, now = Date.now()) {
  const cache = dbCaches.get(db);
  if (!cache) return;
  const prefix = `${userId}:`;
  for (const [key, entry] of cache.views) {
    if (key.startsWith(prefix) && !entry.inFlight && now - entry.createdAt > 2_000) cache.views.delete(key);
  }
  for (const [key, entry] of cache.datasets) {
    if (key.startsWith(prefix) && now - entry.createdAt > 2_000) cache.datasets.delete(key);
  }
}

function createCachedFxFetch(db: Database, baseFetch: typeof fetch): typeof fetch {
  const bucket = getDbCache(db);
  const cache = bucket.fxResponses;
  const inFlight = bucket.fxInFlight;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const isFx = (!init?.method || init.method.toUpperCase() === "GET") &&
      urlStr.startsWith("https://api.frankfurter.dev/");
    if (!isFx) return baseFetch(input, init);
    const now = Date.now();
    const hit = cache.get(urlStr);
    if (hit && hit.expiresAt > now) {
      return new Response(hit.body, {
        status: hit.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    let pending = inFlight.get(urlStr);
    if (!pending) {
      pending = (async () => {
        const res = await baseFetch(input, init);
        const body = await res.text();
        const contentType = res.headers.get("Content-Type") ?? "application/json";
        if (res.ok) {
          cache.set(urlStr, { expiresAt: Date.now() + FX_CACHE_TTL_MS, status: res.status, body });
        }
        return { status: res.status, body, contentType };
      })().finally(() => {
        if (inFlight.get(urlStr) === pending) inFlight.delete(urlStr);
      });
      inFlight.set(urlStr, pending);
    }
    const result = await pending;
    return new Response(result.body, {
      status: result.status,
      headers: { "Content-Type": result.contentType },
    });
  }) as typeof fetch;
}

function getSharedPortfolioView(
  db: Database,
  userId: number,
  bucketName: string | null,
  loader: typeof fetchPortfolioView = fetchPortfolioView,
  { forceRefresh = false, waitForFresh = false } = {},
): Promise<PortfolioViewValue> {
  const load = () => loader(db, userId, bucketName, {
    positions: true, history: true, displayHistory: true, accountPerformance: true,
    allowPartialTrading212History: true, warrantQuotes: true, dailyPnl: true,
  });
  if (loader !== fetchPortfolioView) return load();
  const cache = getDbCache(db).views;
  const canServeStale = !forceRefresh && !waitForFresh;
  const key = `${userId}:${bucketName ?? ""}`;
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && (existing.inFlight || existing.expiresAt > now && (!forceRefresh || now - existing.createdAt <= 2_000))) {
    // While a refresh is still in flight, answer with the last good view instead of waiting on brokers.
    if (canServeStale && existing.inFlight && existing.settled && now - existing.settled.at <= VIEW_STALE_MAX_MS) {
      return Promise.resolve(existing.settled.value);
    }
    return existing.promise;
  }
  const previous = existing?.settled;
  const entry: ViewCacheEntry = { createdAt: now, expiresAt: now + VIEW_CACHE_TTL_MS, promise: null!, settled: previous, inFlight: true };
  entry.promise = load().then((value) => {
    entry.settled = { at: Date.now(), value };
    entry.inFlight = false;
    return value;
  }, (error) => {
    entry.inFlight = false;
    if (cache.get(key) === entry) {
      if (entry.settled) {
        // Keep serving the last good view; retry on the next request.
        entry.promise = Promise.resolve(entry.settled.value);
        entry.expiresAt = 0;
      } else {
        cache.delete(key);
      }
    }
    throw error;
  });
  cache.set(key, entry);
  // Stale-while-revalidate: a recent good view answers immediately while the refresh runs.
  if (canServeStale && previous && now - previous.at <= VIEW_STALE_MAX_MS) {
    entry.promise.catch(() => {});
    return Promise.resolve(previous.value);
  }
  return entry.promise;
}

export function listWatchlist(db: Database, userId: number): WatchlistItem[] {
  ensureWebSchema(db);
  const rows = db
    .prepare("SELECT symbol, added_at FROM web_watchlist WHERE user_id = ? ORDER BY added_at ASC")
    .all(userId) as { symbol: string; added_at: string }[];
  return rows.map((row) => ({ symbol: row.symbol, addedAt: Date.parse(row.added_at) || 0 }));
}

export function addWatchlistSymbol(
  db: Database,
  userId: number,
  rawSymbol: string,
  nowMs = Date.now(),
): WatchlistItem {
  ensureWebSchema(db);
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) throw new Error("Invalid ticker symbol.");
  const count = (db
    .prepare("SELECT COUNT(*) as count FROM web_watchlist WHERE user_id = ?")
    .get(userId) as { count: number }).count;
  const existing = db
    .prepare("SELECT symbol, added_at FROM web_watchlist WHERE user_id = ? AND symbol = ?")
    .get(userId, symbol) as { symbol: string; added_at: string } | undefined;
  if (existing) {
    return { symbol: existing.symbol, addedAt: Date.parse(existing.added_at) || nowMs };
  }
  if (count >= WATCHLIST_LIMIT) {
    throw new Error(`Watchlist limit reached (max ${WATCHLIST_LIMIT} tickers).`);
  }
  db.prepare("INSERT INTO web_watchlist (user_id, symbol, added_at) VALUES (?, ?, ?)")
    .run(userId, symbol, new Date(nowMs).toISOString());
  return { symbol, addedAt: nowMs };
}

function seedWatchlist(db: Database, userId: number, rawSymbols: string[]) {
  const seeded = new Set(
    (db.prepare("SELECT symbol FROM web_watchlist_seeded WHERE user_id = ?").all(userId) as { symbol: string }[])
      .map((row) => row.symbol),
  );
  const symbols = [...new Set(rawSymbols.map(sanitizeSymbol))]
    .filter((symbol): symbol is string => symbol !== null && !seeded.has(symbol));
  if (!symbols.length) return;
  const watched = new Set(listWatchlist(db, userId).map((item) => item.symbol));
  const markSeeded = db.prepare("INSERT OR IGNORE INTO web_watchlist_seeded (user_id, symbol) VALUES (?, ?)");
  for (const symbol of symbols) {
    if (!watched.has(symbol)) {
      if (watched.size >= WATCHLIST_LIMIT) return;
      addWatchlistSymbol(db, userId, symbol);
      watched.add(symbol);
    }
    markSeeded.run(userId, symbol);
  }
}

const YAHOO_TO_T212_SUFFIX: Record<string, string> = {
  PA: "P_EQ",
  DE: "D_EQ",
  F: "D_EQ",
  L: "L_EQ",
  IL: "L_EQ",
};

function watchlistLabelCandidates(symbol: string, aliases: readonly string[] = []): string[] {
  const normalized = symbol.trim().toUpperCase();
  const candidates = [normalized, ...aliases];
  const dot = normalized.lastIndexOf(".");
  if (dot === -1) {
    candidates.push(`${normalized}.US`, `${normalized}_US_EQ`);
    return candidates;
  }
  const base = normalized.slice(0, dot);
  const ext = normalized.slice(dot + 1);
  const t212Suffix = YAHOO_TO_T212_SUFFIX[ext];
  if (t212Suffix) candidates.push(`${base}${t212Suffix}`);
  candidates.push(base);
  if (ext === "L") candidates.push(`${base}.UK`);
  return candidates;
}

async function readTickerLabels(db: Database, userId: number) {
  const labels = await readTickerLabelPreferences(userId, db);
  return (...candidates: string[]) => {
    for (const candidate of candidates) {
      const label = labels[candidate.trim().toUpperCase()];
      if (label === false) return null;
      const text = typeof label === "string" ? label.replace(EMOJI_PATTERN, "").replace(/\s+/g, " ").trim() : "";
      if (text) return text;
    }
    return null;
  };
}

export async function listLabeledWatchlist(
  db: Database,
  userId: number,
  aliasesBySymbol?: ReadonlyMap<string, readonly string[]>,
  labelOf?: (...candidates: string[]) => string | null,
) {
  const resolveLabel = labelOf ?? await readTickerLabels(db, userId);
  return listWatchlist(db, userId).map((item) => ({
    ...item,
    label: resolveLabel(...watchlistLabelCandidates(item.symbol, aliasesBySymbol?.get(item.symbol.toUpperCase()))),
  }));
}

export function removeWatchlistSymbol(db: Database, userId: number, rawSymbol: string): boolean {
  ensureWebSchema(db);
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) return false;
  const changes = db
    .prepare("DELETE FROM web_watchlist WHERE user_id = ? AND symbol = ?")
    .run(userId, symbol);
  return changes > 0;
}

function formatOptionDisplay(ticker: string): {
  displayTicker: string;
  optionMeta: { underlying: string; expiry: string; right: "C" | "P"; strike: number; occSymbol: string } | null;
} {
  const opt = yahooOptionContract(ticker);
  if (!opt) {
    // Strip broker suffixes like .US or _US_EQ for clean display
    const cleaned = ticker.trim().toUpperCase()
      .replace(/\.US$/, "")
      .replace(/_US_EQ$/, "");
    return { displayTicker: cleaned, optionMeta: null };
  }
  const occMatch = opt.symbol.match(/^[A-Z0-9]{1,6}\d{6}([CP])(\d{8})$/);
  const right = (occMatch?.[1] === "P" ? "P" : "C") as "C" | "P";
  const strike = occMatch ? Number(occMatch[2]) / 1000 : 0;
  const strikeText = Number.isInteger(strike) ? String(strike) : String(Number(strike.toFixed(2)));
  return {
    displayTicker: `${opt.underlying} ${right}${strikeText}`,
    optionMeta: {
      underlying: opt.underlying,
      expiry: opt.expiry,
      right,
      strike,
      occSymbol: opt.symbol,
    },
  };
}

function positionChartSymbol(position: IntegrationPortfolioPosition) {
  const category = position.assetCategory?.trim().toUpperCase();
  if (!category || category === "STK" || category === "CASH") return null;
  const warrant = warrantChartSymbol(position);
  if (warrant) return warrant;
  return "conId" in position && typeof position.conId === "number" ? `CONID:${position.conId}` : null;
}

export async function loadWebOverview(
  db: Database,
  userId: number,
  options: {
    bucketName?: string | null;
    filter?: ReportFilter;
    refresh?: boolean;
    runtime?: ReportRuntime;
  } = {},
) {
  const user = readUser(db, userId);
  if (!user) throw new Error("User not found.");
  const currency = user.currency ?? "USD";
  const bucketName = options.bucketName ?? null;
  const filter = options.filter;

  if (options.refresh) clearUserPortfolioCaches(db, userId);

  const buckets = getUserBuckets(db, userId).map((bucket) => ({
    name: bucket.name,
    ownerUserId: bucket.ownerUserId,
    share: bucket.share,
    included: bucket.included,
  }));
  const accounts = getUserIntegrations(db, userId);
  const integrations = accounts.map((integration) => ({
    id: integration.id,
    kind: integration.kind,
    description: describeIntegration(integration),
  }));
  const labelOf = await readTickerLabels(db, userId);
  const labeledWatchlist = (aliasesBySymbol?: ReadonlyMap<string, readonly string[]>) =>
    listLabeledWatchlist(db, userId, aliasesBySymbol, labelOf);

  if (bucketName !== null && !getUserBucket(db, userId, bucketName)) {
    throw new Error(`Bucket not found: ${bucketName}`);
  }

  if (!hasPortfolioViewIntegrations(db, userId, bucketName)) {
    return {
      currency,
      bucketName,
      filter: filter ?? "all",
      hasIntegrations: false,
      buckets,
      integrations,
      watchlist: await labeledWatchlist(),
      summary: null,
      holdings: [],
      allocation: [],
      sold: [],
      history: [],
      rsu: null,
      errors: [] as string[],
    };
  }

  // The overview and chart share the same full history request.
  const baseLoader = options.runtime?.view ?? fetchPortfolioView;
  const fullView = getSharedPortfolioView(
    db,
    userId,
    bucketName,
    baseLoader,
    { forceRefresh: options.refresh },
  );
  const ownTrading212 = bucketName === null && accounts.length > 0 && accounts.every(i => i.kind === "t212") &&
    !buckets.some(b => b.included && b.ownerUserId !== userId);
  const assignedBuckets = ownTrading212 ? new Set(readBucketAssignments(db, userId).values()) : new Set<string>();
  const wholeTrading212 = ownTrading212 && [...assignedBuckets].every(name =>
    buckets.some(b => b.ownerUserId === userId && b.name === name && b.included));
  // A first order import can span many rate-limited pages. Both views share the in-flight
  // broker positions request. Only an unallocated portfolio can render without its orders.
  const coldOrders = wholeTrading212 && assignedBuckets.size === 0 &&
    accounts.some(i => !hasTrading212OrderHistory(db, i.id)) &&
    accounts.every(i => readTrading212Sync(db, i.id, "orders").last !== "error");
  const complete = fullView.then(view => ({ view, importing: false }));
  const { view: sharedView, importing } = coldOrders
    ? await Promise.race([complete, baseLoader(db, userId, null, { positions: true, dailyPnl: true })
      .then(view => ({ view, importing: true }))])
    : await complete;
  const cachedFetch = createCachedFxFetch(db, options.runtime?.request ?? fetch);
  const fastRuntime: ReportRuntime = {
    view: () => Promise.resolve(sharedView),
    request: cachedFetch,
    rsuQuotes: options.runtime?.rsuQuotes ?? fetchIntegratedIbkrStockQuotes,
    chart: options.runtime?.chart ?? loadAllTimeDataset,
  };

  const reportArgs = {
    userId,
    ...(bucketName ? { bucketName } : {}),
    ...(filter ? { filter } : {}),
  };

  const pending = importing || Boolean(sharedView.exportPending);
  const historyUnavailable = pending || Boolean(sharedView.fundingErrors?.length);
  const matchesFilter = filter === "stocks"
    ? isStockPosition
    : filter === "options"
    ? isOptionPosition
    : () => true;
  const filteredPositions = sharedView.positions.filter(matchesFilter);
  const now = new Date();
  const [convertedPositionsRes, alltimeRes, soldRes, historyRes, rsuRes] = await Promise.allSettled([
    positionPerformancesInCurrency(filteredPositions, now, cachedFetch, undefined, currency),
    (importing || historyUnavailable && !filter) ? null : runReport(db, "alltime", reportArgs, fastRuntime),
    importing ? null : runReport(db, "sold", reportArgs, fastRuntime),
    importing ? null : runReport(db, "history", reportArgs, fastRuntime),
    runReport(db, "rsu", { userId }, fastRuntime),
  ]);

  const errors: string[] = [...(sharedView.fundingErrors ?? [])];
  const cachedPositions = sharedView.positions.filter((p) =>
    p.currentPriceCached && p.amount !== 0 &&
    (filter === "stocks" ? isStockPosition(p) : filter === "options" ? isOptionPosition(p) : true)
  );
  const cachedWarning = formatCachedVontobelWarning(
    cachedPositions.map((p) => p.ticker),
    cachedPositions.map((p) => p.currentPriceAsOf),
    "quotes",
  );
  if (cachedWarning) errors.push(cachedWarning);
  const unwrap = <T>(res: PromiseSettledResult<unknown>, label: string): T | null => {
    if (res.status === "fulfilled") return res.value as T;
    const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
    errors.push(`${label}: ${msg}`);
    return null;
  };
  const trySync = <T>(fn: () => T, label: string): T | null => {
    try {
      return fn();
    } catch (error) {
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  type WorthReport = {
    total?: { value: number | null; returnPct: number | null; period: string | null } | null;
  };
  type DpnlReport = {
    positions?: { ticker: string; pnl: number | null; returnPct: number | null; cached?: boolean }[];
    total?: { pnl: number | null; returnPct: number | null; incomplete?: boolean; cached?: boolean } | null;
  };
  type PerfReport = {
    total?: { pnl: number | null; returnPct: number | null; period: string | null } | null;
  };
  type AllTimeReport = {
    total?: {
      pnl: number | null;
      returnPct: number | null;
      contributedCapital: number | null;
      period: string | null;
    } | null;
  };
  type DetailedReport = {
    positions?: {
      ticker: string;
      pnl: number | null;
      returnPct: number | null;
      period: string | null;
      amount?: number;
      averagePrice?: number | null;
      currentPrice?: number | null;
      cost?: number | null;
      value?: number | null;
      monthlyPnl?: number | null;
      monthlyReturnPct?: number | null;
    }[];
  };
  type PortfolioAllocReport = {
    total?: number | null;
    holdings?: { ticker: string; weightPct: number; value: number; pnl: number | null; returnPct: number | null }[];
  };
  type SoldReport = {
    positions?: { ticker: string; pnl: number; returnPct: number; period: string | null }[];
    total?: { pnl: number; returnPct: number; period: string | null } | null;
  };
  type HistoryReport = {
    years?: {
      year: number;
      spent: number;
      purchases: { date: string; ticker: string; amount: number; price: number; spent: number }[];
    }[];
    total?: number | null;
  };

  const toDetailedPositions = (items: ReturnType<typeof summarizePositionPerformances>["performances"]) =>
    items.map((p) => ({
      ticker: p.position.ticker,
      pnl: p.totalChange,
      returnPct: p.totalPercentageChange,
      period: p.elapsedPeriod.days === null ? null : p.elapsedPeriod.label,
      amount: p.position.amount,
      averagePrice: p.averageUnitPrice,
      currentPrice: p.currentPrice,
      cost: p.totalInput,
      value: p.totalNow,
      monthlyPnl: p.totalChange === null || p.elapsedPeriod.months === null ? null : p.totalChange / p.elapsedPeriod.months,
      monthlyReturnPct: p.totalPercentageChange === null || p.elapsedPeriod.months === null
        ? null
        : p.totalPercentageChange / p.elapsedPeriod.months,
    }));

  let worth: WorthReport | null = null;
  let dpnl: DpnlReport | null = null;
  let perf: PerfReport | null = null;
  let stocks: DetailedReport | null = null;
  let optionsReport: DetailedReport | null = null;
  let allocationReport: PortfolioAllocReport | null = null;

  if (convertedPositionsRes.status === "rejected") {
    const msg = convertedPositionsRes.reason instanceof Error
      ? convertedPositionsRes.reason.message
      : String(convertedPositionsRes.reason);
    for (const label of ["Net worth", "Daily P/L", "Performance", "Stocks", "Options", "Allocation"]) {
      errors.push(`${label}: ${msg}`);
    }
  } else {
    const converted = convertedPositionsRes.value;
    let fullPosReport: ReturnType<typeof summarizePositionPerformances> | null = null;
    try {
      fullPosReport = summarizePositionPerformances(converted, now, false);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`Net worth: ${msg}`, `Performance: ${msg}`);
    }
    if (fullPosReport) {
      const worthValue = converted.length ? trySync(() => requireReportNumber(fullPosReport.currentValue, "current value"), "Net worth") : null;
      worth = {
        total: !converted.length ? null : {
          value: worthValue,
          returnPct: fullPosReport.totals.totalPercentageChange,
          period: fullPosReport.totals.elapsedPeriod.days === null ? null : fullPosReport.totals.elapsedPeriod.label,
        },
      };
      perf = {
        total: !converted.length ? null : {
          pnl: fullPosReport.totals.totalChange,
          returnPct: fullPosReport.totals.totalPercentageChange,
          period: fullPosReport.totals.elapsedPeriod.days === null ? null : fullPosReport.totals.elapsedPeriod.label,
        },
      };
    }

    dpnl = trySync(() => {
      const report = summarizePositionPerformances(converted, now, true);
      return {
        positions: report.performances.map(({ position: p }) => ({
          ticker: p.ticker,
          pnl: p.dailyPnl,
          returnPct: p.dailyPnl === null ? null : p.dailyPnlPercentage,
          ...(p.dailyPnlCached ? { cached: true } : {}),
        })),
        total: !converted.length ? null : {
          pnl: report.totals.dailyChange,
          returnPct: report.totals.dailyPercentageChange,
          ...(report.totals.dailyIncomplete ? { incomplete: true } : {}),
          ...(report.totals.dailyCached ? { cached: true } : {}),
        },
      };
    }, "Daily P/L");

    const stockPerfItems = converted.filter((p) => isStockPosition(p.position));
    const optionPerfItems = converted.filter((p) => isOptionPosition(p.position));
    stocks = trySync(() => ({
      positions: toDetailedPositions(summarizePositionPerformances(stockPerfItems, now, false).performances),
    }), "Stocks");
    optionsReport = trySync(() => ({
      positions: toDetailedPositions(summarizePositionPerformances(optionPerfItems, now, false).performances),
    }), "Options");

    allocationReport = trySync(() => {
      const entries = new Map<string, { value: number; cost: number; change: number }>();
      for (const item of stockPerfItems) {
        if (item.position.amount === 0) continue;
        const ticker = item.position.ticker.trim().toUpperCase();
        const value = item.currentValue;
        if (value === null || !Number.isFinite(value)) throw new Error(`Current price unavailable for ${ticker}.`);
        const cost = requireReportNumber(item.totalInput, `${ticker} purchase cost`);
        const change = requireReportNumber(item.totalChange, `${ticker} P/L`);
        const existing = entries.get(ticker);
        entries.set(ticker, existing
          ? { value: existing.value + value, cost: existing.cost + Math.abs(cost), change: existing.change + change }
          : { value, cost: Math.abs(cost), change });
      }
      const grouped = [...entries].sort(([aTicker, a], [bTicker, b]) =>
        Math.abs(b.value) - Math.abs(a.value) || aTicker.localeCompare(bTicker)
      );
      const grossValue = grouped.reduce((sum, [, h]) => sum + Math.abs(h.value), 0);
      if (grossValue === 0) return { total: null, holdings: [] };
      return {
        total: grouped.reduce((sum, [, h]) => sum + h.value, 0),
        holdings: grouped.map(([ticker, h]) => ({
          ticker,
          weightPct: (Math.abs(h.value) / grossValue) * 100,
          value: h.value,
          pnl: h.change,
          returnPct: h.cost === 0 ? 0 : (h.change / h.cost) * 100,
        })),
      };
    }, "Allocation");
  }

  const alltime = unwrap<AllTimeReport>(alltimeRes, "All-time");
  const soldReport = unwrap<SoldReport>(soldRes, "Sold");
  const historyReport = unwrap<HistoryReport>(historyRes, "History");
  const rsuReport = unwrap<Record<string, unknown>>(rsuRes, "RSU");

  const dpnlByTicker = new Map<string, { pnl: number | null; returnPct: number | null; cached?: boolean }>();
  for (const p of dpnl?.positions ?? []) {
    dpnlByTicker.set(p.ticker.toUpperCase(), { pnl: p.pnl, returnPct: p.returnPct, cached: p.cached });
  }
  const allocByTicker = new Map<string, number>();
  for (const h of allocationReport?.holdings ?? []) {
    allocByTicker.set(h.ticker.toUpperCase(), h.weightPct);
  }

  const combinedHoldings = [
    ...(stocks?.positions ?? []).map((p) => ({ ...p, assetType: "stock" as const })),
    ...(optionsReport?.positions ?? []).map((p) => ({ ...p, assetType: "option" as const })),
  ];

  const totalHoldingsValue = combinedHoldings.reduce(
    (sum, item) => sum + (typeof item.value === "number" ? Math.abs(item.value) : 0),
    0,
  );

  const nativeByTicker = new Map(sharedView.positions.map(p => [p.ticker.trim().toUpperCase(), p]));
  const market = sharedYahooHistoryCache(db);
  const splitsByTicker = readSplitsByTicker(db, sharedView.positions);
  const lotsByTicker = openPositionLots(sharedView.orders, {
    transactionBuckets: sharedView.transactionBuckets,
    bucketName: sharedView.bucketName,
    splitsByTicker,
  });
  const holdings = combinedHoldings
    .map((item) => {
      const key = item.ticker.toUpperCase();
      const nativeInfo = nativeByTicker.get(key);
      const daily = dpnlByTicker.get(key);
      const weightPct = allocByTicker.get(key) ??
        (totalHoldingsValue > 0 && typeof item.value === "number"
          ? (Math.abs(item.value) / totalHoldingsValue) * 100
          : null);
      const { displayTicker, optionMeta } = formatOptionDisplay(item.ticker);
      const yahooSymbol = market.portfolioSymbol(nativeInfo ?? { ticker: item.ticker, currency: "USD" });
      const lotKey = nativeInfo
        ? currentStockTicker(nativeInfo.ticker, nativeInfo.currency).trim().toUpperCase()
        : key;
      return {
        ticker: item.ticker,
        displayTicker,
        label: labelOf(item.ticker, yahooSymbol),
        optionMeta,
        yahooSymbol,
        chartSymbol: (nativeInfo && positionChartSymbol(nativeInfo)) ?? optionMeta?.occSymbol ?? yahooSymbol,
        assetType: item.assetType,
        amount: item.amount ?? null,
        averagePrice: item.averagePrice ?? null,
        currentPrice: item.currentPrice ?? null,
        cost: item.cost ?? null,
        value: item.value ?? null,
        pnl: item.pnl ?? null,
        returnPct: item.returnPct ?? null,
        dailyPnl: daily?.pnl ?? null,
        dailyPct: daily?.returnPct ?? null,
        dailyCached: daily?.cached ?? false,
        weightPct,
        period: item.period ?? null,
        openedAt: nativeInfo?.openedAt ? nativeInfo.openedAt.toISOString().slice(0, 10) : null,
        lots: lotsByTicker.get(lotKey) ?? lotsByTicker.get(key) ?? [],
      };
    })
    .sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0));

  seedWatchlist(
    db,
    userId,
    holdings
      .filter((holding) => holding.assetType === "stock" || holding.optionMeta)
      .map((holding) => holding.optionMeta?.underlying ?? holding.yahooSymbol),
  );

  const holdingTickersBySymbol = new Map<string, string[]>();
  for (const holding of holdings) {
    if (holding.assetType !== "stock") continue;
    const key = holding.yahooSymbol.toUpperCase();
    const list = holdingTickersBySymbol.get(key) ?? [];
    list.push(holding.ticker);
    holdingTickersBySymbol.set(key, list);
  }

  return {
    currency,
    bucketName,
    filter: filter ?? "all",
    hasIntegrations: true,
    historySyncPending: pending,
    importingOrders: importing,
    buckets,
    integrations,
    watchlist: await labeledWatchlist(holdingTickersBySymbol),
    summary: {
      netWorth: worth?.total?.value ?? null,
      dailyPnl: dpnl?.total?.pnl ?? null,
      dailyPct: dpnl?.total?.returnPct ?? null,
      dailyIncomplete: dpnl?.total?.incomplete ?? false,
      dailyCached: dpnl?.total?.cached ?? false,
      openPnl: perf?.total?.pnl ?? null,
      openPct: perf?.total?.returnPct ?? null,
      openPeriod: perf?.total?.period ?? null,
      allTimePnl: alltime?.total?.pnl ?? null,
      allTimePct: alltime?.total?.returnPct ?? null,
      contributedCapital: alltime?.total?.contributedCapital ?? null,
      allTimePeriod: alltime?.total?.period ?? null,
    },
    holdings,
    allocation: allocationReport?.holdings ?? [],
    sold: soldReport?.positions ?? [],
    soldTotal: soldReport?.total ?? null,
    history: historyReport?.years ?? [],
    historyTotal: historyReport?.total ?? null,
    rsu: rsuReport,
    errors,
  };
}

function computePersonalKeyPoints(points: PersonalChartPoint[]): PersonalChartKeyPoints {
  let peakValue: { date: string; value: number } | null = null;
  let troughValue: { date: string; value: number } | null = null;
  let peakReturn: { date: string; value: number } | null = null;
  let troughReturn: { date: string; value: number } | null = null;
  let bestDay: { date: string; delta: number } | null = null;
  let worstDay: { date: string; delta: number } | null = null;

  let runningPeak: { date: string; value: number } | null = null;
  let maxDrawdown: { pct: number; peakDate: string; troughDate: string } | null = null;

  let prevValue: number | null = null;
  for (const p of points) {
    if (p.value !== null && Number.isFinite(p.value)) {
      if (!peakValue || p.value > peakValue.value) peakValue = { date: p.date, value: p.value };
      if (!troughValue || p.value < troughValue.value) troughValue = { date: p.date, value: p.value };
      if (prevValue !== null) {
        const delta = p.value - prevValue;
        if (!bestDay || delta > bestDay.delta) bestDay = { date: p.date, delta };
        if (!worstDay || delta < worstDay.delta) worstDay = { date: p.date, delta };
      }
      prevValue = p.value;
    }
    if (p.returnPct !== null && Number.isFinite(p.returnPct)) {
      if (!peakReturn || p.returnPct > peakReturn.value) peakReturn = { date: p.date, value: p.returnPct };
      if (!troughReturn || p.returnPct < troughReturn.value) troughReturn = { date: p.date, value: p.returnPct };
      const wealthIndex = 1 + p.returnPct / 100;
      if (wealthIndex > 0) {
        if (!runningPeak || wealthIndex > runningPeak.value) {
          runningPeak = { date: p.date, value: wealthIndex };
        } else {
          const ddPct = ((wealthIndex - runningPeak.value) / runningPeak.value) * 100;
          if (!maxDrawdown || ddPct < maxDrawdown.pct) {
            maxDrawdown = {
              pct: ddPct,
              peakDate: runningPeak.date,
              troughDate: p.date,
            };
          }
        }
      }
    }
  }

  return { peakValue, troughValue, peakReturn, troughReturn, maxDrawdown, bestDay, worstDay };
}

class EmptyChartSelection extends Error {}

export type OpenLot = { date: string; quantity: number; price: number | null };

export type OpenLotOrder = {
  integrationId?: number;
  ticker: string;
  currency?: string;
  assetCategory?: string | null;
  date: Date;
  quantity: number;
  price: number | null;
  transactionKey?: string;
};

export type OpenPositionLotsOptions = {
  transactionBuckets?: ReadonlyMap<string, string>;
  bucketName?: string | null;
  splitsByTicker?: ReadonlyMap<string, readonly { date: string; ratio: number }[]>;
  through?: string;
};

/** Purchases still held per ticker, oldest first, after sales consume lots first-in first-out. */
export function openPositionLots(
  orders: readonly OpenLotOrder[],
  options: OpenPositionLotsOptions = {},
): Map<string, OpenLot[]> {
  type TrackedLot = OpenLot & { selected: boolean };
  const through = options.through ?? new Date().toISOString().slice(0, 10);
  const targetBucket = options.bucketName ?? null;
  const queues = new Map<string, { ticker: string; list: TrackedLot[]; splitIndex: number }>();

  const applySplitsThrough = (
    queue: { ticker: string; list: TrackedLot[]; splitIndex: number },
    date: string,
  ) => {
    const splits = options.splitsByTicker?.get(queue.ticker);
    if (!splits) return;
    while (queue.splitIndex < splits.length && splits[queue.splitIndex].date <= date) {
      const ratio = splits[queue.splitIndex].ratio;
      if (Number.isFinite(ratio) && ratio > 0) {
        for (const lot of queue.list) {
          lot.quantity *= ratio;
          lot.price = lot.price === null ? null : lot.price / ratio;
        }
      }
      queue.splitIndex++;
    }
  };

  for (const rawOrder of [...orders].sort((a, b) => +a.date - +b.date)) {
    if (!Number.isFinite(rawOrder.quantity) || rawOrder.quantity === 0) continue;
    if (isCurrencyConversionOrder(rawOrder)) continue;
    const order = rawOrder.currency
      ? adjustOrderForCorporateActions({
        ticker: rawOrder.ticker,
        currency: rawOrder.currency,
        date: rawOrder.date,
        quantity: rawOrder.quantity,
        price: rawOrder.price,
        transactionKey: rawOrder.transactionKey,
      }, through)
      : rawOrder;
    const ticker = order.ticker.trim().toUpperCase();
    const currency = (order.currency ?? "").trim().toUpperCase();
    const queueKey = JSON.stringify([rawOrder.integrationId ?? 0, ticker, currency]);
    let queue = queues.get(queueKey);
    if (!queue) {
      queue = { ticker, list: [], splitIndex: 0 };
      queues.set(queueKey, queue);
    }
    const orderDate = order.date.toISOString().slice(0, 10);
    applySplitsThrough(queue, orderDate);

    if (order.quantity > 0) {
      const txKey = order.transactionKey ??
        (order.currency
          ? getOrderTransactionKey({
            ticker: order.ticker,
            currency: order.currency,
            date: order.date,
            transactionKey: order.transactionKey,
          })
          : undefined);
      const orderBucket = options.transactionBuckets && txKey !== undefined
        ? (options.transactionBuckets.get(txKey) ?? null)
        : null;
      queue.list.push({
        date: orderDate,
        quantity: order.quantity,
        price: typeof order.price === "number" && Number.isFinite(order.price) ? order.price : null,
        selected: !options.transactionBuckets || orderBucket === targetBucket,
      });
    } else {
      let remaining = -order.quantity;
      while (remaining > 1e-9 && queue.list.length) {
        const used = Math.min(remaining, queue.list[0].quantity);
        queue.list[0].quantity -= used;
        remaining -= used;
        if (queue.list[0].quantity <= 1e-9) queue.list.shift();
      }
    }
  }

  const lots = new Map<string, OpenLot[]>();
  for (const queue of queues.values()) {
    applySplitsThrough(queue, through);
    const list = lots.get(queue.ticker) ?? [];
    for (const lot of queue.list) {
      if (!lot.selected || lot.quantity <= 1e-9) continue;
      list.push({ date: lot.date, quantity: lot.quantity, price: lot.price });
    }
    lots.set(queue.ticker, list);
  }
  for (const list of lots.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date));
  }
  return lots;
}

export async function loadWebPersonalChart(
  db: Database,
  userId: number,
  options: {
    kind?: WebPersonalChartKind;
    filter?: ReportFilter;
    bucketName?: string | null;
    benchmark?: WebBenchmarkOption;
    refresh?: boolean;
    request?: typeof fetch;
    viewLoader?: typeof fetchPortfolioView;
    datasetLoader?: typeof loadAllTimeDataset;
  } = {},
): Promise<WebPersonalChartResponse> {
  const user = readUser(db, userId);
  if (!user) throw new Error("User not found.");
  const currency = user.currency ?? "USD";
  const kind: WebPersonalChartKind = options.kind ?? "alltime";
  const filter = options.filter;
  const bucketName = options.bucketName ?? null;
  const benchmarkOption: WebBenchmarkOption = options.benchmark ?? "sp500";
  const request = createCachedFxFetch(db, options.request ?? fetch);
  const viewLoader = options.viewLoader ?? fetchPortfolioView;
  const datasetLoader = options.datasetLoader ?? loadAllTimeDataset;

  if (options.refresh) clearUserPortfolioCaches(db, userId);

  if (bucketName !== null && !getUserBucket(db, userId, bucketName)) {
    throw new Error(`Bucket not found: ${bucketName}`);
  }
  const emptyChart = (notes: string[]): WebPersonalChartResponse => ({
    currency,
    kind,
    filter: filter ?? "all",
    bucketName,
    benchmark: benchmarkOption,
    benchmarkLabel: null,
    hasBenchmark: false,
    notes,
    purchaseDates: [],
    saleDates: [],
    points: [],
    keyPoints: computePersonalKeyPoints([]),
  });
  if (!hasPortfolioViewIntegrations(db, userId, bucketName)) {
    return emptyChart(["No broker integrations configured yet. Use /integrations in Telegram to connect an account."]);
  }

  const useCache = viewLoader === fetchPortfolioView && datasetLoader === loadAllTimeDataset;
  const datasetCache = getDbCache(db).datasets;
  const datasetKey = `${userId}:${bucketName ?? ""}:${kind}:${filter ?? "all"}`;
  const now = Date.now();

  const buildFreshDataset = async (forceViewRefresh: boolean): Promise<AllTimeDataset> => {
    const rawView = await getSharedPortfolioView(
      db,
      userId,
      bucketName,
      viewLoader,
      { forceRefresh: forceViewRefresh, waitForFresh: true },
    );
    if (rawView.fundingErrors?.length) throw new Error(rawView.fundingErrors.join("\n"));
    if (rawView.exportPending) throw new Trading212ExportPending();
    const matches = filter === "stocks"
      ? isStockPosition
      : filter === "options"
      ? isOptionPosition
      : () => true;
    const view = {
      ...rawView,
      positions: rawView.positions.filter(matches),
      orders: rawView.orders.filter(matches),
      ...(filter ? { accountPerformances: [] } : {}),
    };
    if (!view.positions.length && !view.orders.length && (filter || kind !== "alltime" || !view.accountPerformances.length)) {
      throw new EmptyChartSelection();
    }
    let separateFxIntegrationIds: ReadonlySet<number> | undefined;
    if (kind === "alltime" && filter && !rawView.accountPerformances.some((a) => a.fxUnavailableReason)) {
      try {
        const fxInputs = accountFxInputs(rawView.accountPerformances, fxConversionOrders(rawView.orders));
        const ids = separateWalletFxIntegrationIds(rawView.accountPerformances, rawView.orders, fxInputs);
        if (ids.size) separateFxIntegrationIds = ids;
      } catch {
      }
    }
    const built = await datasetLoader(
      db,
      { ...view, benchmarkSource: rawView, kind, filter, ...(separateFxIntegrationIds ? { separateFxIntegrationIds } : {}) },
      userId,
      String(userId),
      undefined,
      request,
    );
    if (useCache && !isTransientlyDegradedDataset(built)) {
      writePersistentChartCache(db, datasetKey, userId, built);
    }
    return built;
  };

  const chartLoadError = (error: unknown) => {
    if (error instanceof Trading212ExportPending) {
      return { ...emptyChart(["Trading 212 is preparing your cash and trade history."]), historySyncPending: true };
    }
    if (error instanceof EmptyChartSelection) return emptyChart([]);
    throw error;
  };
  let dataset: AllTimeDataset;
  let cached = false;
  let refreshing = false;
  let updatedAt: string | undefined;

  const cachedEntry = useCache ? datasetCache.get(datasetKey) : undefined;
  if (cachedEntry && cachedEntry.expiresAt > now && (!options.refresh || now - cachedEntry.createdAt <= 2_000)) {
    try { dataset = await cachedEntry.promise; } catch (error) { return chartLoadError(error); }
    cached = true;
    updatedAt = new Date(cachedEntry.createdAt).toISOString();
  } else {
    // Stale-while-revalidate: serve persisted SQLite snapshot immediately (<15ms)
    // and kick off a background refresh when stale!
    const persisted = useCache && !options.refresh
      ? readPersistentChartCache(db, datasetKey)
      : null;
    const seededFromTelegram = !persisted && useCache && !options.refresh
      ? readTelegramSavedChartDataset(db, userId, bucketName, kind, filter)
      : null;

    if (persisted || seededFromTelegram) {
      dataset = persisted ? persisted.dataset : seededFromTelegram!;
      cached = true;
      updatedAt = persisted?.updatedAt;
      const isStale = !persisted || persisted.ageMs >= DATASET_CACHE_TTL_MS;
      if (isStale) {
        let inflight = backgroundChartRefreshes.get(db);
        if (!inflight) {
          inflight = new Map();
          backgroundChartRefreshes.set(db, inflight);
        }
        refreshing = true;
        if (!inflight.has(datasetKey)) {
          const running = inflight;
          const job = buildFreshDataset(false);
          running.set(datasetKey, job);
          job
            .then((fresh) => {
              if (!isTransientlyDegradedDataset(fresh)) {
                datasetCache.set(datasetKey, {
                  createdAt: Date.now(),
                  expiresAt: Date.now() + DATASET_CACHE_TTL_MS,
                  promise: Promise.resolve(fresh),
                });
              }
            })
            .catch((err) => {
              console.warn(`Background personal chart refresh failed (${datasetKey}):`, err);
            })
            .finally(() => {
              running.delete(datasetKey);
            });
        }
      }
    } else {
      const background = useCache ? backgroundChartRefreshes.get(db)?.get(datasetKey) : undefined;
      const buildPromise = (background ?? buildFreshDataset(Boolean(options.refresh))).catch((error) => {
        if (datasetCache.get(datasetKey)?.promise === buildPromise) {
          datasetCache.delete(datasetKey);
        }
        throw error;
      });
      if (useCache) {
        datasetCache.set(datasetKey, {
          createdAt: now,
          expiresAt: now + DATASET_CACHE_TTL_MS,
          promise: buildPromise,
        });
      }
      try {
        dataset = await buildPromise;
      } catch (error) {
        return chartLoadError(error);
      }
      if (useCache && isTransientlyDegradedDataset(dataset) && datasetCache.get(datasetKey)?.promise === buildPromise) {
        datasetCache.delete(datasetKey);
      }
      updatedAt = new Date().toISOString();
    }
  }

  if (benchmarkOption !== "none" && !isPresetBenchmark(benchmarkOption) && hasChartBenchmarkInputs(dataset)) {
    try {
      dataset = {
        ...dataset,
        benchmark: await loadTickerBenchmark(db, dataset, benchmarkOption, datasetKey, request),
      };
    } catch (error) {
      dataset = {
        ...dataset,
        benchmark: undefined,
        notes: [
          ...(dataset.notes ?? []),
          `Benchmark unavailable: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  } else if (
    isPresetBenchmark(benchmarkOption) &&
    benchmarkOption !== dataset.benchmarkIndex &&
    hasChartBenchmarkInputs(dataset)
  ) {
    try {
      const [switched] = await switchChartBenchmarks(db, [dataset], benchmarkOption);
      if (switched) {
        dataset = switched;
        const datasetTime = updatedAt ? Date.parse(updatedAt) : NaN;
        if (
          useCache &&
          cachedEntry &&
          !refreshing &&
          !isTransientlyDegradedDataset(dataset) &&
          Number.isFinite(datasetTime) &&
          datasetCache.get(datasetKey) === cachedEntry
        ) {
          datasetCache.set(datasetKey, {
            createdAt: datasetTime,
            expiresAt: datasetTime + DATASET_CACHE_TTL_MS,
            promise: Promise.resolve(dataset),
          });
          writePersistentChartCache(db, datasetKey, userId, dataset, datasetTime);
        }
      }
    } catch (error) {
      dataset = {
        ...dataset,
        benchmark: undefined,
        notes: [
          ...(dataset.notes ?? []),
          `Benchmark unavailable: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  }

  const rate = conversionFactor(
    "USD",
    await fetchConversionRates(["USD"], currency, request),
  );

  const benchByDate = new Map<string, { value: number | null; pct: number | null; exFx: boolean; capitalUsd: number | null }>();
  const activeBenchmark = benchmarkOption === "none" ? undefined : dataset.benchmark;
  if (activeBenchmark) {
    const canStripBenchmarkFx = kind === "alltime" && Array.isArray(dataset.benchmarkPurchases);
    const buys = canStripBenchmarkFx
      ? dataset.benchmarkPurchases!
        .filter((purchase) => purchase.amountUsd !== 0)
        .sort((a, b) => a.date.localeCompare(b.date))
      : [];
    let buyIndex = 0;
    let netInvestedUsd = 0;
    for (const bp of activeBenchmark.points) {
      while (buyIndex < buys.length && buys[buyIndex].date <= bp.date) {
        netInvestedUsd += buys[buyIndex++].amountUsd;
      }
      const stripFx = canStripBenchmarkFx && typeof bp.value === "number" && Number.isFinite(bp.value);
      const rawVal = stripFx
        ? bp.value! - netInvestedUsd
        : kind === "worth"
        ? (bp.value ?? bp.gain)
        : bp.gain;
      const capitalUsd = typeof bp.contributedCapitalUsd === "number" && Number.isFinite(bp.contributedCapitalUsd)
        ? bp.contributedCapitalUsd
        : typeof bp.depositsUsd === "number" && Number.isFinite(bp.depositsUsd)
        ? bp.depositsUsd
        : null;
      benchByDate.set(bp.date, {
        value: typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal * rate : null,
        pct: typeof bp.percentage === "number" && Number.isFinite(bp.percentage) ? bp.percentage : null,
        exFx: stripFx,
        capitalUsd,
      });
    }
  }

  // Stock or option selections keep account currency P/L available separately
  // from the filtered investment P/L series.
  let accountFx: { date: string; fx: number }[] | null = null;
  if (kind === "alltime" && filter) {
    try {
      const whole = await loadWebPersonalChart(db, userId, {
        ...options,
        filter: undefined,
        benchmark: "none",
        refresh: false,
      });
      accountFx = whole.points.flatMap((p) => p.fx === null ? [] : [{ date: p.date, fx: p.fx }]);
      if (!accountFx.length) accountFx = null;
    } catch {
      accountFx = null;
    }
  }
  let fxIndex = 0;
  let carriedFx = 0;
  const fxAt = (date: string) => {
    while (accountFx && fxIndex < accountFx.length && accountFx[fxIndex].date <= date) {
      carriedFx = accountFx[fxIndex++].fx;
    }
    return carriedFx;
  };

  const points: PersonalChartPoint[] = dataset.points.map((p) => {
    const bench = benchByDate.get(p.date);
    const fx = accountFx ? fxAt(p.date) : typeof p.fx === "number" && Number.isFinite(p.fx) ? p.fx * rate : null;
    const rawGain = p.gain === null ? null : p.gain * rate;
    const capital = typeof p.capital === "number" && Number.isFinite(p.capital) ? p.capital * rate : null;
    const stripPortfolioFx = kind === "alltime" && !filter && fx !== null;
    const value = rawGain === null ? null : stripPortfolioFx ? rawGain - fx : rawGain;
    const returnPct = stripPortfolioFx
      ? (p.percentage === null || value === null
        ? null
        : capital !== null && capital > 0
        ? (value / capital) * 100
        : value === 0 ? 0 : null)
      : p.percentage;
    let benchmarkReturnPct = bench?.pct ?? null;
    if (bench?.exFx) {
      const benchCapital = kind === "alltime" && !filter && capital !== null && capital > 0
        ? capital
        : bench.capitalUsd !== null
        ? bench.capitalUsd * rate
        : null;
      benchmarkReturnPct = bench.value === null
        ? null
        : benchCapital !== null && benchCapital > 0
        ? (bench.value / benchCapital) * 100
        : bench.value === 0 ? 0 : null;
    }
    return {
      date: p.date,
      value,
      returnPct,
      benchmarkValue: bench?.value ?? null,
      benchmarkReturnPct,
      fx,
      capital,
    };
  });

  return {
    currency,
    kind,
    filter: filter ?? "all",
    bucketName,
    benchmark: benchmarkOption,
    benchmarkLabel: activeBenchmark?.label ?? null,
    hasBenchmark: Boolean(activeBenchmark && activeBenchmark.points.length),
    notes: dataset.notes ?? [],
    purchaseDates: dataset.purchaseDates ?? [],
    saleDates: dataset.saleDates ?? [],
    points,
    keyPoints: computePersonalKeyPoints(points),
    ...(cached ? { cached: true } : {}),
    ...(refreshing ? { refreshing: true } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function usdHistoryCache(db: Database, request: typeof fetch) {
  const base = historyCache(db);
  return {
    async get(symbol: string, start: string, end?: string) {
      const history = await base.get(symbol, start, end);
      if (history.currency === "USD") return history;
      const currency = history.currency === "GBX" ? "GBP" : history.currency;
      const scale = history.currency === "GBX" ? 0.01 : 1;
      const rates = await fetchHistoricalUsdConversionRates(
        [currency],
        dayAfter(start, -10),
        end ?? new Date().toISOString().slice(0, 10),
        request,
      );
      return {
        ...history,
        currency: "USD",
        bars: history.bars.map((bar) => ({
          ...bar,
          close: bar.close * scale * historicalUsdFactor(rates, currency, bar.date),
        })),
      };
    },
  };
}

function loadTickerBenchmark(
  db: Database,
  dataset: AllTimeDataset,
  symbol: string,
  datasetKey: string,
  request: typeof fetch,
) {
  const cache = getDbCache(db).customBenchmarks;
  const last = dataset.points.at(-1);
  const key = `${datasetKey}:${dataset.points.length}:${last?.date}:${last?.gain}:${symbol}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.promise;
  const promise = loadChartBenchmark(
    dataset.benchmarkPurchases!,
    dataset.points[0].date,
    dataset.points.at(-1)!.date,
    usdHistoryCache(db, request),
    { name: symbol, symbol },
    dataset.benchmarkValuations,
  ).then((benchmark) =>
    benchmarkForKind(
      benchmarkWithFundingBasis(withChartGifts(benchmark, dataset.benchmarkGifts ?? []), dataset.benchmarkFundingBasis),
      dataset.kind ?? "alltime",
    )
  );
  promise.catch(() => cache.delete(key));
  cache.set(key, { expiresAt: now + CUSTOM_BENCHMARK_TTL_MS, promise });
  return promise;
}

const tickerContextCache = new WeakMap<
  Database,
  Map<string, { at: number; promise: Promise<UserTickerContext | null>; value?: UserTickerContext | null }>
>();

export function loadUserTickerContext(
  db: Database,
  userId: number,
  rawSymbol: string,
  runtime?: ReportRuntime,
): Promise<UserTickerContext | null> {
  // Custom runtimes (tests) bypass the cache.
  if (runtime) return computeUserTickerContext(db, userId, rawSymbol, runtime);
  let perDb = tickerContextCache.get(db);
  if (!perDb) {
    perDb = new Map();
    tickerContextCache.set(db, perDb);
  }
  const key = `${userId}:${rawSymbol.trim().toUpperCase()}`;
  const now = Date.now();
  const hit = perDb.get(key);
  if (hit && now - hit.at <= TICKER_CONTEXT_TTL_MS) return hit.promise;
  const entry: { at: number; promise: Promise<UserTickerContext | null>; value?: UserTickerContext | null } = {
    at: now,
    promise: null!,
    value: hit?.value,
  };
  entry.promise = computeUserTickerContext(db, userId, rawSymbol).then((value) => {
    entry.value = value;
    return value;
  }, (error) => {
    if (perDb.get(key) === entry) perDb.delete(key);
    throw error;
  });
  perDb.set(key, entry);
  // Serve the previous answer while recomputing.
  if (hit?.value !== undefined && now - hit.at <= VIEW_STALE_MAX_MS) {
    entry.promise.catch(() => {});
    return Promise.resolve(hit.value);
  }
  return entry.promise;
}

async function computeUserTickerContext(
  db: Database,
  userId: number,
  rawSymbol: string,
  runtime?: ReportRuntime,
): Promise<UserTickerContext | null> {
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) return null;
  const user = readUser(db, userId);
  if (!user || !hasPortfolioViewIntegrations(db, userId, null)) return null;
  const currency = user.currency ?? "USD";

  const market = sharedYahooHistoryCache(db);
  const loadView = runtime?.view ?? fetchPortfolioView;
  const [viewResult, historyResult] = await Promise.allSettled([
    getSharedPortfolioView(db, userId, null, loadView),
    loadView(db, userId, null, { positions: false, displayHistory: true }),
  ]);
  const linked = new Set<string>();
  if (viewResult.status === "fulfilled") {
    for (const p of viewResult.value.positions) {
      if (p.ticker.trim().toUpperCase() === symbol || positionChartSymbol(p) === symbol ||
        yahooOptionContract(p.ticker)?.symbol === symbol || market.portfolioSymbol(p) === symbol) {
        linked.add(p.ticker.trim().toUpperCase());
      }
    }
  }
  const matchesSymbol = (ticker: string) => linked.has(ticker.trim().toUpperCase()) || ticker.trim().toUpperCase() === symbol;
  const position = viewResult.status === "fulfilled"
    ? await findTickerPosition(db, userId, viewResult.value, matchesSymbol, runtime)
    : null;

  const sourceOrders = historyResult.status === "fulfilled"
    ? historyResult.value.orders
    : viewResult.status === "fulfilled"
    ? viewResult.value.orders
    : [];
  const transactionBuckets = historyResult.status === "fulfilled"
    ? historyResult.value.transactionBuckets
    : viewResult.status === "fulfilled"
    ? viewResult.value.transactionBuckets
    : undefined;
  const orderSymbols = new Map<string, string>();
  const matchesOrder = (order: IntegrationOrder) => {
    if (!isDisplayableOrder(order) || !order.quantity) return false;
    if (matchesSymbol(order.ticker) || yahooOptionContract(order.ticker)?.symbol === symbol) return true;
    if (!orderSymbols.has(order.ticker)) orderSymbols.set(order.ticker, market.portfolioSymbol(order));
    return orderSymbols.get(order.ticker) === symbol;
  };
  const matchedOrders = sourceOrders.filter(matchesOrder);
  const currencies = matchedOrders.flatMap((order) => [
    order.currency,
    ...(order.commission ? [order.commission.currency] : []),
    ...(order.walletImpact ? [order.walletImpact.currency] : []),
  ]);
  const rates = currencies.length
    ? await fetchConversionRates(currencies, currency, createCachedFxFetch(db, runtime?.request ?? fetch)).catch(() =>
      new Map<string, number>([[currency.toUpperCase(), 1]])
    )
    : new Map<string, number>([[currency.toUpperCase(), 1]]);
  const splits = db.prepare("SELECT date, ratio FROM yahoo_splits WHERE symbol = ? ORDER BY date")
    .all(symbol) as { date: string; ratio: number }[];
  const currentUnitValue = position && position.amount !== 0 && position.value !== null
    ? position.value / position.amount
    : null;
  const { trades, realized } = analyzeTickerTrades(matchedOrders, {
    currency,
    rates,
    splits,
    transactionBuckets,
    currentUnitValue,
  });

  if (!position && !realized && !trades.length) return null;
  return { symbol, currency, position, realized, trades };
}

export function analyzeTickerTrades(
  orders: readonly IntegrationOrder[],
  options: {
    currency: string;
    rates: ReadonlyMap<string, number>;
    splits?: readonly { date: string; ratio: number }[];
    transactionBuckets?: ReadonlyMap<string, string>;
    currentUnitValue: number | null;
    through?: string;
  },
): { trades: UserTickerTrade[]; realized: UserTickerRealized | null } {
  const through = options.through ?? new Date().toISOString().slice(0, 10);
  const splits = options.splits ?? [];
  const EPS = 1e-7;
  const toReporting = (rawCurrency: string): number | null => {
    const code = rawCurrency.trim().toUpperCase();
    if (code === options.currency.trim().toUpperCase()) return 1;
    const factor = options.rates.get(code);
    return factor !== undefined && Number.isFinite(factor) && factor > 0 ? factor : null;
  };
  type BuyAccumulator = {
    trade: UserTickerTrade;
    spent: number | null;
    realizedPnl: number;
    unrealizedPnl: number;
    missingOutcome: boolean;
  };
  type TrackedLot = {
    remaining: number;
    unitCost: number | null;
    selected: boolean;
    date: Date;
    buy: BuyAccumulator | null;
  };
  const queues = new Map<string, { list: TrackedLot[]; splitIndex: number }>();
  const applySplitsThrough = (queue: { list: TrackedLot[]; splitIndex: number }, date: string) => {
    while (queue.splitIndex < splits.length && splits[queue.splitIndex].date <= date) {
      const ratio = splits[queue.splitIndex++].ratio;
      if (Number.isFinite(ratio) && ratio > 0) {
        for (const lot of queue.list) {
          lot.remaining *= ratio;
          if (lot.unitCost !== null) lot.unitCost /= ratio;
        }
      }
    }
  };

  const tradeEntries: { orderDate: string; seq: number; trade: UserTickerTrade; buy?: BuyAccumulator }[] = [];
  let realizedShares = 0;
  let realizedCost = 0;
  let realizedProceeds = 0;
  let realizedPnlTotal = 0;
  let realizedOpenedAt: Date | null = null;
  let realizedClosedAt: Date | null = null;
  let seq = 0;

  for (const rawOrder of [...orders].sort((a, b) => +a.date - +b.date)) {
    if (!Number.isFinite(rawOrder.quantity) || rawOrder.quantity === 0 || !isDisplayableOrder(rawOrder)) continue;
    const adjusted = adjustOrderForCorporateActions({
      ticker: rawOrder.ticker,
      currency: rawOrder.currency,
      date: rawOrder.date,
      quantity: rawOrder.quantity,
      price: rawOrder.price,
      transactionKey: rawOrder.transactionKey,
    }, through);
    const orderDate = rawOrder.date.toISOString().slice(0, 10);
    const queueKey = JSON.stringify([
      rawOrder.integrationId,
      adjusted.ticker.trim().toUpperCase(),
      adjusted.currency.trim().toUpperCase(),
    ]);
    let queue = queues.get(queueKey);
    if (!queue) {
      queue = { list: [], splitIndex: 0 };
      queues.set(queueKey, queue);
    }
    applySplitsThrough(queue, orderDate);

    const quotePrice = adjusted.price === null ? undefined : adjusted.price / historicalQuoteMultiplier(rawOrder);
    if (rawOrder.quantity > 0) {
      const txKey = getOrderTransactionKey(rawOrder);
      const selected = !options.transactionBuckets || (options.transactionBuckets.get(txKey) ?? null) === null;
      let spent: number | null = null;
      if (rawOrder.walletImpact) {
        const factor = toReporting(rawOrder.walletImpact.currency);
        if (factor !== null) spent = rawOrder.walletImpact.netValue * factor;
      } else if (rawOrder.price !== null && Number.isFinite(rawOrder.price)) {
        const factor = toReporting(rawOrder.currency);
        const commFactor = rawOrder.commission ? toReporting(rawOrder.commission.currency) : 0;
        if (factor !== null && commFactor !== null) {
          const fee = rawOrder.commission ? rawOrder.commission.amount * commFactor : 0;
          spent = rawOrder.quantity * rawOrder.price * factor - fee;
        }
      }
      const buyAcc: BuyAccumulator | null = selected
        ? {
          trade: {
            date: orderDate,
            side: rawOrder.reinvestment ? "dividend" : "buy",
            quantity: rawOrder.quantity,
            price: rawOrder.price,
            ...(quotePrice === undefined ? {} : { quotePrice }),
            currency: rawOrder.currency,
            total: spent,
            pnl: null,
            returnPct: null,
          },
          spent,
          realizedPnl: 0,
          unrealizedPnl: 0,
          missingOutcome: spent === null,
        }
        : null;
      if (buyAcc) {
        tradeEntries.push({ orderDate, seq: seq++, trade: buyAcc.trade, buy: buyAcc });
      }
      queue.list.push({
        remaining: rawOrder.quantity,
        unitCost: spent !== null ? spent / rawOrder.quantity : null,
        selected,
        date: rawOrder.date,
        buy: buyAcc,
      });
    } else {
      const soldQty = Math.abs(rawOrder.quantity);
      let fullProceeds: number | null = null;
      if (rawOrder.walletImpact) {
        const factor = toReporting(rawOrder.walletImpact.currency);
        if (factor !== null) {
          fullProceeds = rawOrder.walletImpact.netValue * factor;
        }
      } else if (rawOrder.price !== null && Number.isFinite(rawOrder.price)) {
        const factor = toReporting(rawOrder.currency);
        const commFactor = rawOrder.commission ? toReporting(rawOrder.commission.currency) : 0;
        if (factor !== null && commFactor !== null) {
          const fee = rawOrder.commission ? rawOrder.commission.amount * commFactor : 0;
          fullProceeds = soldQty * rawOrder.price * factor + fee;
        }
      }
      const walletPnlFull = rawOrder.walletImpact?.realisedProfitLoss !== undefined
        ? (() => {
          const factor = toReporting(rawOrder.walletImpact!.currency);
          return factor !== null ? rawOrder.walletImpact!.realisedProfitLoss! * factor : null;
        })()
        : null;

      let remaining = soldQty;
      let selectedQty = 0;
      let selectedProceeds = 0;
      let selectedCost = 0;
      let selectedPnl = 0;
      let missingSellOutcome = fullProceeds === null;
      let matchedAnyLot = false;

      while (remaining > EPS && queue.list.length) {
        matchedAnyLot = true;
        const lot = queue.list[0];
        const used = Math.min(remaining, lot.remaining);
        const fraction = used / soldQty;
        if (lot.selected) {
          selectedQty += used;
          const lotProceeds = fullProceeds !== null ? fullProceeds * fraction : null;
          const lotCost = lot.unitCost !== null
            ? used * lot.unitCost
            : walletPnlFull !== null && lotProceeds !== null
            ? lotProceeds - walletPnlFull * fraction
            : null;
          const lotPnl = lotProceeds !== null && lotCost !== null
            ? lotProceeds - lotCost
            : walletPnlFull !== null
            ? walletPnlFull * fraction
            : null;
          if (lotProceeds !== null && lotCost !== null && lotPnl !== null) {
            selectedProceeds += lotProceeds;
            selectedCost += lotCost;
            selectedPnl += lotPnl;
            realizedShares += used;
            realizedCost += lotCost;
            realizedProceeds += lotProceeds;
            realizedPnlTotal += lotPnl;
            if (realizedOpenedAt === null || lot.date < realizedOpenedAt) realizedOpenedAt = lot.date;
            if (realizedClosedAt === null || rawOrder.date > realizedClosedAt) realizedClosedAt = rawOrder.date;
            if (lot.buy) lot.buy.realizedPnl += lotPnl;
          } else {
            missingSellOutcome = true;
            if (lot.buy) lot.buy.missingOutcome = true;
          }
        }
        lot.remaining -= used;
        remaining -= used;
        if (lot.remaining <= EPS) queue.list.shift();
      }

      if (!matchedAnyLot && (!options.transactionBuckets || (options.transactionBuckets.get(getOrderTransactionKey(rawOrder)) ?? null) === null)) {
        selectedQty = soldQty;
        selectedProceeds = fullProceeds ?? 0;
        if (walletPnlFull !== null && fullProceeds !== null) {
          selectedPnl = walletPnlFull;
          selectedCost = fullProceeds - walletPnlFull;
          realizedShares += soldQty;
          realizedCost += selectedCost;
          realizedProceeds += selectedProceeds;
          realizedPnlTotal += selectedPnl;
          if (realizedClosedAt === null || rawOrder.date > realizedClosedAt) realizedClosedAt = rawOrder.date;
        } else {
          missingSellOutcome = true;
        }
      }

      if (selectedQty > EPS) {
        const total = fullProceeds !== null ? selectedProceeds : null;
        const pnl = missingSellOutcome ? null : selectedPnl;
        const returnPct = pnl !== null && selectedCost > 0
          ? (pnl / selectedCost) * 100
          : pnl === 0
          ? 0
          : null;
        tradeEntries.push({
          orderDate,
          seq: seq++,
          trade: {
            date: orderDate,
            side: "sell",
            quantity: selectedQty,
            price: rawOrder.price,
            ...(quotePrice === undefined ? {} : { quotePrice }),
            currency: rawOrder.currency,
            total,
            pnl,
            returnPct,
          },
        });
      }
    }
  }

  for (const queue of queues.values()) {
    applySplitsThrough(queue, through);
    for (const lot of queue.list) {
      if (!lot.selected || lot.remaining <= EPS || !lot.buy) continue;
      if (options.currentUnitValue !== null && lot.unitCost !== null) {
        lot.buy.unrealizedPnl += lot.remaining * (options.currentUnitValue - lot.unitCost);
      } else {
        lot.buy.missingOutcome = true;
      }
    }
  }

  for (const entry of tradeEntries) {
    const buy = entry.buy;
    if (!buy) continue;
    if (!buy.missingOutcome && buy.spent !== null) {
      const pnl = buy.realizedPnl + buy.unrealizedPnl;
      buy.trade.pnl = pnl;
      buy.trade.returnPct = buy.spent > 0 ? (pnl / buy.spent) * 100 : pnl === 0 ? 0 : null;
    }
  }

  const trades = tradeEntries
    .sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.seq - b.seq)
    .map((entry) => entry.trade);

  const realized: UserTickerRealized | null = realizedShares > EPS
    ? {
      shares: realizedShares,
      averageBuyPrice: realizedCost / realizedShares,
      averageSellPrice: realizedProceeds / realizedShares,
      cost: realizedCost,
      proceeds: realizedProceeds,
      pnl: realizedPnlTotal,
      returnPct: realizedCost > 0 ? (realizedPnlTotal / realizedCost) * 100 : 0,
      period: realizedOpenedAt ? getElapsedPeriod(realizedOpenedAt, realizedClosedAt ?? new Date()).label : null,
    }
    : null;

  return { trades, realized };
}

async function findTickerPosition(
  db: Database,
  userId: number,
  sharedView: PortfolioViewValue,
  matchesSymbol: (ticker: string) => boolean,
  runtime?: ReportRuntime,
): Promise<UserTickerContext["position"]> {
  const matched = sharedView.positions.filter((p) => matchesSymbol(p.ticker));
  if (!matched.length) return null;
  const user = readUser(db, userId);
  if (!user) return null;
  const currency = user.currency ?? "USD";
  const now = new Date();
  let converted: Awaited<ReturnType<typeof positionPerformancesInCurrency>>;
  try {
    converted = await positionPerformancesInCurrency(
      matched,
      now,
      createCachedFxFetch(db, runtime?.request ?? fetch),
      undefined,
      currency,
    );
  } catch {
    return null;
  }
  const found = converted[0];
  if (!found) return null;
  return {
    ticker: found.position.ticker,
    amount: found.position.amount,
    averagePrice: found.averageUnitPrice,
    currentPrice: found.currentPrice,
    cost: found.totalInput,
    value: found.totalNow,
    pnl: found.totalChange,
    returnPct: found.totalPercentageChange,
    dailyPnl: found.position.dailyPnl,
    dailyPct: found.position.dailyPnl === null ? null : found.position.dailyPnlPercentage,
    period: found.elapsedPeriod.days === null ? null : found.elapsedPeriod.label,
  };
}
