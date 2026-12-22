import type { Database } from "../database/setup.ts";
import { fetchHistoricalUsdConversionRates, fetchUsdConversionRates } from "../../utils/exchange_rates.ts";
import { dayAfter } from "../market_data/history.ts";
import { userErrorMessage, UserFacingError } from "../../utils/user_error.ts";

function isNetworkError(error: unknown): boolean {
  return error instanceof UserFacingError &&
    (error.code === "network" || isNetworkError(error.cause));
}

function historyCoverageIssue(rows: { date: string; factor: number }[], start: string, end: string) {
  const gap = rows.findIndex((row, i) => i > 0 && Date.parse(row.date) - Date.parse(rows[i - 1].date) > 7 * 86400000);
  return !rows.some(row => row.date <= start) ? `no rate on/before ${start}`
    : Date.parse(end) - Date.parse(rows.at(-1)!.date) > 7 * 86400000 ? `last rate ${rows.at(-1)!.date}`
    : gap >= 0 ? `rates missing between ${rows[gap - 1].date} and ${rows[gap].date}` : undefined;
}

export async function loadChartFx(db: Database, currencies: string[], start: string, end: string, request: typeof fetch, forceIgnore = false) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chart_exchange_rates(currency TEXT PRIMARY KEY,factor REAL NOT NULL,date TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chart_historical_exchange_rates(currency TEXT NOT NULL,date TEXT NOT NULL,factor REAL NOT NULL,PRIMARY KEY(currency,date));
  `);
  const codes = [...new Set(currencies.map(code => code.trim().toUpperCase()))].filter(code => code !== "USD" && /^[A-Z]{3}$/.test(code));
  const rates = new Map<string, number>([["USD", 1]]);
  const historical = new Map<string, { date: string; factor: number }[]>();
  const notes: string[] = [];
  let ignoreFx = forceIgnore;
  const spotOk = new Set<string>();
  const historyFrom = dayAfter(start, -7);
  const readHistory = (code: string) =>
    db.prepare(
      "SELECT date,factor FROM chart_historical_exchange_rates WHERE currency=? AND date>=? AND date<=? ORDER BY date ASC",
    ).all(code, historyFrom, end) as { date: string; factor: number }[];
  const upsertHistory = db.prepare(
    "INSERT OR REPLACE INTO chart_historical_exchange_rates(currency,date,factor) VALUES (?,?,?)",
  );
  const saveHistory = db.transaction((code: string, rows: { date: string; factor: number }[]) => {
    for (const row of rows) upsertHistory.run(code, row.date, row.factor);
  }).immediate;

  const cachedByCode = new Map<string, { date: string; factor: number }[]>();
  const fetchBatches = new Map<string, string[]>();
  for (const code of codes) {
    const cached = readHistory(code);
    cachedByCode.set(code, cached);
    const cachedLast = cached.at(-1)?.date;
    const prefixComplete = cached.length > 0 && cachedLast !== undefined && !historyCoverageIssue(cached, start, cachedLast);
    if (prefixComplete && cachedLast >= end) {
      historical.set(code, cached);
      continue;
    }
    const fetchStart = prefixComplete ? cachedLast : start;
    const group = fetchBatches.get(fetchStart) ?? [];
    group.push(code);
    fetchBatches.set(fetchStart, group);
  }

  const fetchedHistory = new Map<string, { date: string; factor: number }[]>();
  const historyErrors = new Map<string, unknown>();

  await Promise.all([
    ...codes.map(async code => {
      try {
        const current = await fetchUsdConversionRates([code], request);
        rates.set(code, current.get(code)!);
        spotOk.add(code);
        db.prepare("INSERT OR REPLACE INTO chart_exchange_rates VALUES (?,?,?)").run(code, current.get(code)!, end);
      } catch (error) {
        const saved = db.prepare("SELECT factor,date FROM chart_exchange_rates WHERE currency=?").get(code) as { factor: number; date: string } | undefined;
        const validSaved = saved && Number.isFinite(saved.factor) && saved.factor > 0 ? saved : undefined;
        if (isNetworkError(error) && validSaved && validSaved.date === end) {
          rates.set(code, validSaved.factor);
          spotOk.add(code);
          console.warn(`Chart ${code} spot conversion failed; reusing today's saved rate:`, error);
        } else {
          ignoreFx = true;
          console.error(`Chart ${code} spot conversion failed:`, error);
          notes.push(`Currency P/L excluded: ${userErrorMessage(error)}`);
          if (validSaved) {
            rates.set(code, validSaved.factor);
            notes.push(`Using saved ${code} conversion from ${validSaved.date}. Currency P/L excluded.`);
          }
        }
      }
    }),
    ...[...fetchBatches].map(async ([fetchStart, group]) => {
      try {
        const batch = await fetchHistoricalUsdConversionRates(group, fetchStart, end, request);
        for (const code of group) fetchedHistory.set(code, batch.get(code)!);
      } catch (error) {
        if (group.length === 1) {
          historyErrors.set(group[0], error);
          return;
        }
        const retryCodes = isNetworkError(error)
          ? group.filter(code => {
            const cached = cachedByCode.get(code) ?? [];
            return cached.length === 0 || Boolean(historyCoverageIssue(cached, start, end));
          })
          : group;
        for (const code of group) {
          if (!retryCodes.includes(code)) historyErrors.set(code, error);
        }
        await Promise.all(retryCodes.map(async code => {
          try {
            const single = await fetchHistoricalUsdConversionRates([code], fetchStart, end, request);
            fetchedHistory.set(code, single.get(code)!);
          } catch (singleError) {
            historyErrors.set(code, singleError);
          }
        }));
      }
    }),
  ]);

  for (const code of codes) {
    const fresh = fetchedHistory.get(code);
    if (fresh) {
      saveHistory(code, fresh);
      const rows = readHistory(code);
      historical.set(code, rows);
      if (!rates.has(code) && rows.length) {
        const latest = rows.at(-1)!;
        rates.set(code, latest.factor);
        db.prepare("INSERT OR REPLACE INTO chart_exchange_rates VALUES (?,?,?)").run(code, latest.factor, latest.date);
      }
      const missing = historyCoverageIssue(rows, start, end);
      if (missing) { ignoreFx = true; notes.push(`Currency P/L excluded: ${code} ${missing}. Using latest known conversion.`); }
    } else if (historyErrors.has(code)) {
      const error = historyErrors.get(code);
      const cached = cachedByCode.get(code) ?? [];
      if (spotOk.has(code) && cached.length > 0 && !historyCoverageIssue(cached, start, end)) {
        historical.set(code, cached);
        console.warn(`Chart ${code} conversion history refresh failed; reusing cached history through ${cached.at(-1)!.date}:`, error);
      } else {
        ignoreFx = true;
        console.error(`Chart ${code} conversion history failed:`, error);
        notes.push(`Currency P/L excluded: ${userErrorMessage(error)}`);
      }
    }
    if (!rates.has(code)) notes.push(`${code} conversion unavailable; affected dates are gaps. Retry later.`);
  }
  if (ignoreFx) {
    notes.push("Currency P/L excluded; conversion uses latest known rates.");
    // Use a consistent conversion basis for the complete curve and its index.
    for (const code of codes) {
      const factor = rates.get(code);
      if (factor === undefined) { historical.delete(code); continue; }
      const rows = [];
      for (let date = dayAfter(start, -7); date <= end; date = dayAfter(date)) rows.push({ date, factor });
      historical.set(code, rows);
    }
  }
  const withKnownRates: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const quote = url.hostname === "api.frankfurter.dev" ? url.pathname.match(/^\/v2\/rate\/usd\/([a-z]+)$/i)?.[1].toUpperCase() : undefined;
    if (!quote) return request(input, init);
    const factor = rates.get(quote) ?? (quote === "GBP" && rates.has("GBX") ? rates.get("GBX")! * 100 : undefined);
    if (factor === undefined) return Promise.reject(new UserFacingError(`${quote} conversion rate is missing. Retry later.`, { code: "chart_rate" }));
    return Promise.resolve(Response.json({ base: "USD", quote, rate: 1 / factor }));
  };
  return { rates, historical, ignoreFx, notes, request: withKnownRates };
}
