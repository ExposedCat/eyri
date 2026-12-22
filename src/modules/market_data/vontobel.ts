import { httpError, networkError, UserFacingError } from "../../utils/user_error.ts";
import type { Database } from "../database/setup.ts";
import type { IntegrationPortfolioPosition } from "../integrations/types.ts";
import { logFetch } from "../../utils/fetch_logging.ts";
import {
  dayAfter,
  missingRanges,
  type PriceBar,
  type PriceHistory,
  type Range,
} from "./history.ts";

export const VONTOBEL_PREFIX = "VONTOBEL:";
const API = "https://markets.vontobel.com/api/v1/";
const DAY = 86_400_000;
const TTL = 5 * 60_000;

function checksum(value: string) {
  const digits = [...value].map((c) =>
    /[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c
  ).join("");
  return [...digits].reverse().reduce((sum, c, i) => {
    const n = Number(c) * (i % 2 === 0 ? 2 : 1);
    return sum + (n > 9 ? n - 9 : n);
  }, 0);
}

const isWarrant = (assetCategory?: string | null) =>
  ["WAR", "WARRANT"].includes(assetCategory?.trim().toUpperCase() ?? "");

// German ISINs consist of DE000 + WKN + a Luhn check digit. A candidate
// still needs issuer verification. With missing broker classification, only
// codes containing digits qualify; ordinary alphabetic stock symbols do not.
// Vontobel's older WKNs start with V. Newer Vontobel warrants use other
// prefixes (e.g. BD4BJ2 = DE000BD4BJ27), so for warrants any WKN is a
// candidate; M-prefixed WKNs are left to the Morgan Stanley lookup.
export function vontobelIsin(
  instrument: {
    ticker: string;
    isin?: string;
    currency: string;
    assetCategory?: string | null;
  },
) {
  const category = instrument.assetCategory?.trim();
  const wknPattern = isWarrant(category)
    ? /^[A-LN-Z][A-Z0-9]{5}$/
    : !category
    ? /^(?:V[A-Z0-9]{5}|(?=.*\d)[A-LN-Z][A-Z0-9]{5})$/
    : /^V[A-Z0-9]{5}$/;
  const ticker = instrument.ticker.trim().toUpperCase();
  const supplied = instrument.isin?.trim().toUpperCase();
  const isin = supplied ??
    (/^DE000[A-Z0-9]{6}\d$/.test(ticker) ? ticker : undefined);
  if (isin) {
    const wkn = isin.match(/^DE000([A-Z0-9]{6})\d$/)?.[1];
    if (!wkn || !wknPattern.test(wkn)) return undefined;
    const expected = (10 - checksum(isin.slice(0, -1)) % 10) % 10;
    return Number(isin.at(-1)) === expected ? isin : undefined;
  }
  if (instrument.currency.trim().toUpperCase() !== "EUR") return undefined;
  const wkn = ticker.match(/^([A-Z0-9]{6})(?:\.(?:DE|F|SG))?$/)?.[1];
  if (!wkn || !wknPattern.test(wkn)) return undefined;
  const base = "DE000" + wkn;
  return base + (10 - checksum(base) % 10) % 10;
}

// Non-V candidates are guesses: another issuer's warrant may share the format.
export function isGuessedVontobelIsin(isin: string) {
  return !isin.startsWith("DE000V");
}

export class VontobelHistoryError extends Error {
  constructor(readonly isin: string, cause: unknown) {
    super(`Vontobel warrant history unavailable for ${isin}.`, { cause });
    this.name = "VontobelHistoryError";
  }
}

export class NotVontobelWarrantError extends Error {}

function apiRequest(path: string, request: typeof fetch, enveloped = true) {
  return logFetch(`Vontobel ${path}`, async () => {
    let response: Response;
    try { response = await request(API + path + "?c=de-de", {
      headers: {
        "User-Agent": "Mozilla/5.0 Eyri/1.0",
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    }); } catch (cause) { throw networkError("Vontobel price feed", cause); }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 && path.startsWith("productdetailpage/")) {
        throw new NotVontobelWarrantError("Vontobel product not found.");
      }
      throw new UserFacingError(httpError("Vontobel price feed", response.status, "Retry shortly.").userMessage,
        { detail: `Vontobel returned HTTP ${response.status}.` });
    }
    if (response.status === 204) {
      throw new Error("Vontobel returned no data.");
    }
    const data = await response.json();
    // The dedicated latest-price route returns the price directly, whereas
    // product details and charts use an isSuccess/payload envelope.
    if (!enveloped) return data;
    if (data?.isSuccess !== true || !data.payload) {
      throw new Error("Invalid Vontobel response.");
    }
    return data.payload;
  });
}

type Product = { currency: string; lastTrade?: string };
type ProductPayload = {
  data?: {
    isin?: string;
    issuer?: string;
    productType?: number;
    currency?: string;
  };
  priceFactor?: number;
  lifeCycle?: { type: number; occurrence?: string }[];
  price?: {
    currency?: string;
    isPercentPrice?: boolean;
    bid?: number;
    latestTimestamp?: string;
  };
};
function parseProduct(isin: string, product: ProductPayload): Product {
  const currency = product.data?.currency;
  if (
    product.data?.isin !== isin ||
    !/\bvontobel\b/i.test(product.data?.issuer ?? "") ||
    product.data?.productType !== 3 || product.priceFactor !== 1 ||
    typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)
  ) {
    throw new NotVontobelWarrantError("Not a supported Vontobel warrant.");
  }
  const lastTrade = product.lifeCycle?.find((event: { type: number }) =>
    event.type === 6
  )?.occurrence;
  if (
    lastTrade !== undefined &&
    (typeof lastTrade !== "string" || !Number.isFinite(Date.parse(lastTrade)))
  ) {
    throw new Error("Invalid Vontobel last trading date.");
  }
  return {
    currency,
    ...(lastTrade ? { lastTrade: lastTrade.slice(0, 10) } : {}),
  };
}

async function fetchProduct(
  isin: string,
  request: typeof fetch,
): Promise<Product> {
  const product = await apiRequest(`productdetailpage/${isin}`, request);
  return parseProduct(isin, product);
}

export async function fetchVontobelQuote(
  isin: string,
  request: typeof fetch = fetch,
) {
  const payload: ProductPayload = await apiRequest(
    `productdetailpage/${isin}`,
    request,
  );
  const product = parseProduct(isin, payload);
  let price = payload.price;
  if (
    price?.currency === product.currency && price.isPercentPrice === false &&
    (price.bid === undefined || price.bid === null)
  ) {
    // Product-detail snapshots can omit bids while the site's dedicated
    // price feed still quotes the instrument. The verified product metadata
    // supplies the currency/unit; retain the price feed's own timestamp.
    const latest = await apiRequest(`prices/${isin}/latest`, request, false);
    price = {
      currency: product.currency,
      isPercentPrice: false,
      bid: latest?.bid,
      latestTimestamp: latest?.latestTimestamp,
    };
  }
  if (
    price?.currency !== product.currency || price.isPercentPrice !== false ||
    typeof price.bid !== "number" || !Number.isFinite(price.bid) ||
    price.bid < 0 ||
    typeof price.latestTimestamp !== "string" ||
    !Number.isFinite(Date.parse(price.latestTimestamp))
  ) {
    throw new Error(`Invalid Vontobel bid quote for ${isin}.`);
  }
  return {
    currency: product.currency,
    bid: price.bid,
    timestamp: price.latestTimestamp,
  };
}

type VontobelQuote = Awaited<ReturnType<typeof fetchVontobelQuote>> & {
  cached?: boolean;
  source?: string;
};

export function readCachedVontobelHistory(
  db: Database,
  isin: string,
  start?: string,
  end?: string,
): PriceHistory | undefined {
  const tables = db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table'
      AND name IN ('vontobel_products', 'vontobel_prices', 'vontobel_recent')
  `).all();
  if (tables.length !== 3) return undefined;
  const productRow = db.prepare(
    "SELECT payload FROM vontobel_products WHERE isin = ?",
  ).get(isin) as { payload: string } | undefined;
  if (!productRow) return undefined;
  const product: Product = JSON.parse(productRow.payload);
  const rows = (start && end
    ? db.prepare(
      "SELECT date,close FROM vontobel_prices WHERE isin = ? AND date >= ? AND date < ? ORDER BY date",
    ).all(isin, start, end)
    : db.prepare(
      "SELECT date,close FROM vontobel_prices WHERE isin = ? ORDER BY date",
    ).all(isin)) as PriceBar[];
  const recentRow = db.prepare(
    "SELECT payload FROM vontobel_recent WHERE isin = ?",
  ).get(isin) as { payload: string } | undefined;
  const recent: PriceHistory | undefined = recentRow ? JSON.parse(recentRow.payload) : undefined;
  const bars = new Map<string, PriceBar>();
  const addBar = (bar: PriceBar) => {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(bar.date) || !Number.isFinite(Date.parse(bar.date)) ||
      typeof bar.close !== "number" || !Number.isFinite(bar.close) || bar.close < 0
    ) return;
    if (start && bar.date < start) return;
    if (end && bar.date >= end) return;
    if (!bars.has(bar.date)) bars.set(bar.date, { date: bar.date, close: bar.close });
  };
  for (const row of rows) addBar(row);
  if (
    recent?.symbol === VONTOBEL_PREFIX + isin &&
    recent.currency === product.currency && recent.priceBasis === "BID" &&
    recent.instrumentType === "WARRANT"
  ) {
    for (const bar of recent.bars) addBar(bar);
  }
  const sorted = [...bars.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) return undefined;
  return {
    symbol: VONTOBEL_PREFIX + isin,
    currency: product.currency,
    instrumentType: "WARRANT",
    priceBasis: "BID",
    splits: [],
    bars: sorted,
    cached: true,
    cachedAsOf: sorted.at(-1)!.date,
  };
}

export function formatCachedVontobelWarning(
  tickers: string[],
  dates: (string | undefined)[],
  kind: "quotes" | "history" = "quotes",
): string | null {
  const unique = [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean))];
  if (!unique.length) return null;
  const target = unique.length <= 3 ? unique.join(", ") : `${unique.length} warrants`;
  const latestDate = dates
    .map((value) => value?.slice(0, 10))
    .filter((value): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value)))
    .sort()
    .at(-1);
  const asOf = latestDate ? (kind === "history" ? ` (through ${latestDate})` : ` (from ${latestDate})`) : "";
  const subject = kind === "history" ? "Vontobel history" : "Vontobel prices";
  return `Using cached ${subject} for ${target}${asOf}; issuer feed unavailable.`;
}

export function readCachedVontobelQuote(
  db: Database,
  isin: string,
): { currency: string; bid: number; timestamp: string } | undefined {
  const table = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vontobel_quotes'",
  ).get();
  if (!table) return undefined;
  const row = db.prepare(
    "SELECT currency,bid,timestamp FROM vontobel_quotes WHERE isin = ?",
  ).get(isin) as { currency: string; bid: number; timestamp: string } | undefined;
  if (
    !row || typeof row.bid !== "number" || !Number.isFinite(row.bid) || row.bid < 0 ||
    typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))
  ) return undefined;
  return row;
}

// Always try the issuer first. The last verified bid survives outages and
// restarts, retaining its original timestamp rather than appearing fresh.
export class VontobelQuoteCache {
  private pending = new Map<string, Promise<VontobelQuote>>();

  constructor(private db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vontobel_quotes (
        isin TEXT PRIMARY KEY,
        currency TEXT NOT NULL,
        bid REAL NOT NULL,
        timestamp TEXT NOT NULL
      );
    `);
  }

  get(isin: string, request: typeof fetch = fetch): Promise<VontobelQuote> {
    const existing = this.pending.get(isin);
    if (existing) return existing;
    const result = this.load(isin, request).finally(() => this.pending.delete(isin));
    this.pending.set(isin, result);
    return result;
  }

  private async load(isin: string, request: typeof fetch): Promise<VontobelQuote> {
    let quote: VontobelQuote;
    try {
      quote = await fetchVontobelQuote(isin, request);
    } catch (cause) {
      const stored = this.db.prepare(
        "SELECT currency,bid,timestamp FROM vontobel_quotes WHERE isin = ?",
      ).get(isin) as VontobelQuote | undefined;
      if (stored) return { ...stored, cached: true };
      const historical = this.cachedHistoryQuote(isin);
      if (historical) return historical;
      throw cause;
    }
    this.db.prepare(
      "INSERT OR REPLACE INTO vontobel_quotes(isin,currency,bid,timestamp) VALUES (?,?,?,?)",
    ).run(isin, quote.currency, quote.bid, quote.timestamp);
    return quote;
  }

  private cachedHistoryQuote(isin: string): VontobelQuote | undefined {
    // Older deployments already saved verified daily bids for charts, but did
    // not retain live quotes. Reuse those without requiring a successful tick
    // after the cache feature was installed.
    const history = readCachedVontobelHistory(this.db, isin);
    const latest = history?.bars.at(-1);
    if (!history || !latest) return undefined;
    return {
      currency: history.currency,
      bid: latest.close,
      timestamp: latest.date,
      cached: true,
      source: "vontobel_daily_bid",
    };
  }
}

export async function enrichPortfolioWithVontobelQuotes(
  positions: IntegrationPortfolioPosition[],
  request: typeof fetch = fetch,
  cache?: VontobelQuoteCache,
) {
  const quotes = new Map<string, Promise<VontobelQuote>>();
  return await Promise.all(positions.map(async (position) => {
    if (
      position.assetCategory?.trim().toUpperCase() !== "WAR" ||
      position.amount === 0
    ) {
      return position;
    }
    const isin = vontobelIsin(position);
    if (!isin) return position;
    let quote = quotes.get(isin);
    if (!quote) {
      quote = cache ? cache.get(isin, request) : fetchVontobelQuote(isin, request);
      quotes.set(isin, quote);
    }
    try {
      await quote;
    } catch (cause) {
      // Another issuer's warrant keeps its broker price.
      if (cause instanceof NotVontobelWarrantError && isGuessedVontobelIsin(isin)) {
        return position;
      }
    }
    try {
      const { bid, currency, timestamp, cached = false, source = "vontobel_bid" } = await quote;
      if (currency !== position.currency.trim().toUpperCase()) {
        throw new Error("Vontobel quote currency does not match the holding.");
      }
      const totalNow = position.amount * bid;
      return {
        ...position,
        currentPrice: bid,
        totalNow,
        unrealizedPnl: position.totalInput === null
          ? null
          : totalNow - position.totalInput,
        currentPriceSource: source,
        currentPriceAsOf: timestamp,
        currentPriceCached: cached,
      };
    } catch (cause) {
      throw new Error(
        `Vontobel bid quote unavailable for ${position.ticker} (${isin}).`,
        { cause },
      );
    }
  }));
}

export async function fetchVontobelHistory(
  isin: string,
  currency: string,
  request: typeof fetch = fetch,
): Promise<PriceHistory> {
  const payload = await apiRequest(`charts/products/${isin}/detail/6`, request);
  const series = payload.series?.filter((
    s: { isProduct?: boolean; priceIdentifier?: string },
  ) => s.isProduct === true && s.priceIdentifier === isin);
  if (
    !series || series.length !== 1 || !Array.isArray(series[0].points) ||
    !series[0].points.length
  ) {
    throw new Error("No Vontobel daily bid prices returned.");
  }
  const bars = new Map<string, PriceBar>();
  for (const point of series[0].points) {
    // Max-range daily timestamps are UTC midnight labels, not exchange ticks.
    if (
      !Number.isSafeInteger(point.timestamp) || point.timestamp <= 0 ||
      point.timestamp % DAY !== 0 ||
      typeof point.bid !== "number" || !Number.isFinite(point.bid) ||
      point.bid < 0
    ) {
      throw new Error("Invalid Vontobel daily bid price.");
    }
    const date = new Date(point.timestamp).toISOString().slice(0, 10);
    if (bars.has(date)) throw new Error("Duplicate Vontobel daily bid price.");
    bars.set(date, { date, close: point.bid });
  }
  return {
    symbol: VONTOBEL_PREFIX + isin,
    currency,
    instrumentType: "WARRANT",
    priceBasis: "BID",
    splits: [],
    bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export class VontobelHistoryCache {
  private queues = new Map<string, Promise<PriceHistory>>();
  constructor(
    private db: Database,
    private request: typeof fetch = fetch,
    private now: () => Date = () => new Date(),
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vontobel_products (isin TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vontobel_prices (isin TEXT NOT NULL, date TEXT NOT NULL, close REAL NOT NULL, PRIMARY KEY(isin,date));
      CREATE TABLE IF NOT EXISTS vontobel_coverage (isin TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, PRIMARY KEY(isin,start,end));
      CREATE TABLE IF NOT EXISTS vontobel_recent (isin TEXT PRIMARY KEY, fetched_at REAL NOT NULL, payload TEXT NOT NULL);
    `);
  }
  get(isin: string, start: string, end?: string): Promise<PriceHistory> {
    const previous = this.queues.get(isin) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(() =>
      this.load(isin, start, end)
    ).finally(() => {
      if (this.queues.get(isin) === result) this.queues.delete(isin);
    });
    this.queues.set(isin, result);
    return result;
  }
  private async load(
    isin: string,
    start: string,
    requestedEnd?: string,
  ): Promise<PriceHistory> {
    if (
      vontobelIsin({ ticker: isin, currency: "EUR", assetCategory: "WAR" }) !==
        isin
    ) {
      throw new Error("Invalid Vontobel ISIN.");
    }
    const stored = this.db.prepare(
      "SELECT payload FROM vontobel_products WHERE isin = ?",
    ).get(isin) as { payload: string } | undefined;
    const product: Product = stored
      ? JSON.parse(stored.payload)
      : await fetchProduct(isin, this.request);
    if (!stored) {
      this.db.prepare(
        "INSERT INTO vontobel_products(isin,payload) VALUES (?,?)",
      ).run(isin, JSON.stringify(product));
    }
    const today = this.now().toISOString().slice(0, 10);
    const end = [
      requestedEnd ?? dayAfter(today),
      ...(product.lastTrade ? [dayAfter(product.lastTrade)] : []),
    ].sort()[0];
    const stableEnd = [end, dayAfter(today, -2)].sort()[0];
    const cacheStableEnd = [
      dayAfter(today, -2),
      ...(product.lastTrade ? [dayAfter(product.lastTrade)] : []),
    ].sort()[0];
    const coverage = this.db.prepare(
      "SELECT start,end FROM vontobel_coverage WHERE isin = ?",
    ).all(isin) as Range[];
    let tail: PriceHistory | undefined;
    if (end > stableEnd || missingRanges(start, stableEnd, coverage).length) {
      const recent = this.db.prepare(
        "SELECT fetched_at,payload FROM vontobel_recent WHERE isin = ?",
      ).get(isin) as { fetched_at: number; payload: string } | undefined;
      if (recent && +this.now() - recent.fetched_at < TTL) {
        tail = JSON.parse(recent.payload);
      } else {
        try {
          tail = await fetchVontobelHistory(isin, product.currency, this.request);
          // The endpoint returns the entire available lifetime in one request.
          const expired = product.lastTrade &&
            dayAfter(product.lastTrade) <= dayAfter(today, -2);
          const coveredEnd = expired
            ? cacheStableEnd
            : [cacheStableEnd, dayAfter(tail.bars.at(-1)!.date)].sort()[0];
          this.db.transaction(() => {
            const insert = this.db.prepare(
              "INSERT OR IGNORE INTO vontobel_prices(isin,date,close) VALUES (?,?,?)",
            );
            for (const bar of tail!.bars) {
              if (bar.date < cacheStableEnd) {
                insert.run(isin, bar.date, bar.close);
              }
            }
            this.db.prepare(
              "INSERT OR REPLACE INTO vontobel_coverage(isin,start,end) VALUES (?,?,?)",
            ).run(isin, "1970-01-01", coveredEnd);
            this.db.prepare(
              "INSERT OR REPLACE INTO vontobel_recent(isin,fetched_at,payload) VALUES (?,?,?)",
            ).run(isin, +this.now(), JSON.stringify(tail));
          }).immediate();
        } catch (cause) {
          const cached = readCachedVontobelHistory(this.db, isin, start, end);
          if (!cached) throw cause;
          return cached;
        }
      }
    }
    const rows = this.db.prepare(
      "SELECT date,close FROM vontobel_prices WHERE isin = ? AND date >= ? AND date < ? ORDER BY date",
    ).all(isin, start, end) as PriceBar[];
    const bars = new Map(rows.map((bar) => [bar.date, bar]));
    for (const bar of tail?.bars ?? []) {
      if (bar.date >= start && bar.date < end && !bars.has(bar.date)) {
        bars.set(bar.date, bar);
      }
    }
    return {
      symbol: VONTOBEL_PREFIX + isin,
      currency: product.currency,
      instrumentType: "WARRANT",
      priceBasis: "BID",
      splits: [],
      bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
}
