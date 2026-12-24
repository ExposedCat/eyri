import { logFetch } from "../../utils/fetch_logging.ts";
import { type MarketStatus, sanitizeSymbol } from "./market.ts";

export type ReportingTiming = "bmo" | "amc" | "dmh";
export type ReportingStatus = "reported" | "confirmed" | "estimated";

export type EarningsReport = {
  quarter: string;
  fiscalYear: number | null;
  fiscalQuarter: number | null;
  date: string;
  dateEnd: string | null;
  releaseAt: number | null;
  callAt: number | null;
  timing: ReportingTiming | null;
  status: ReportingStatus;
  currency: string | null;
  epsActual: number | null;
  epsEstimate: number | null;
  epsSurprisePct: number | null;
  revenueActual: number | null;
  revenueEstimate: number | null;
  revenueSurprisePct: number | null;
  nextClosePrice: number | null;
  nextCloseChangePct: number | null;
  nextCloseIsCurrent: boolean;
};

export type ReportingPhaseKey = "release" | "call";

export type ReportingPhase = {
  key: ReportingPhaseKey;
  label: string;
  start: number;
  end: number;
};

export type RecentReporting = {
  report: EarningsReport;
  isToday: boolean;
  daysAgo: number;
  finished: boolean;
  released: boolean;
  windowStart: number;
  windowEnd: number;
  expectedReleaseAt: number | null;
  releaseIsEstimatedTime: boolean;
  callStartAt: number | null;
  callEndAt: number | null;
  phases: ReportingPhase[];
  sharpMoves: SharpPriceMove[];
};

export type TickerEarningsData = {
  symbol: string;
  timezone: string;
  sources: ("google" | "yahoo")[];
  recent: RecentReporting | null;
  next: EarningsReport | null;
  upcoming: EarningsReport[];
  history: EarningsReport[];
};

export type SharpPriceMove = {
  time: number;
  endTime: number;
  fromPrice: number;
  toPrice: number;
  pct: number;
  direction: "up" | "down";
};

type GoogleParsedRow = {
  fiscalYear: number;
  fiscalQuarter: number;
  periodEnd: string | null;
  callAt: number | null;
  status: ReportingStatus | null;
  liveFlag: boolean;
  currency: string | null;
  epsActual: number | null;
  epsEstimate: number | null;
  epsSurprisePct: number | null;
  revenueActual: number | null;
  revenueEstimate: number | null;
  revenueSurprisePct: number | null;
};

type YahooParsedEarnings = {
  nextStartAt: number | null;
  nextEndAt: number | null;
  nextCallAt: number | null;
  isEstimate: boolean;
  nextQuarter: string | null;
  nextFiscalYear: number | null;
  nextFiscalQuarter: number | null;
  nextEpsEstimate: number | null;
  nextRevenueEstimate: number | null;
  currency: string | null;
  quarterly: {
    quarter: string;
    fiscalYear: number | null;
    fiscalQuarter: number | null;
    reportedAt: number | null;
    reportedDate: string | null;
    epsActual: number | null;
    epsEstimate: number | null;
    epsSurprisePct: number | null;
  }[];
  transcriptCalls: {
    fiscalYear: number;
    fiscalQuarter: number;
    callAt: number;
  }[];
};

const GOOGLE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  Accept: "text/html,application/xhtml+xml",
  Cookie: "CONSENT=PENDING+987; SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg",
};

const YAHOO_HTML_HEADERS = {
  "User-Agent": "Mozilla/5.0 Eyri/1.0",
  Accept: "text/html",
};

const SUFFIX_TO_GOOGLE_EXCHANGE: Record<string, string> = {
  DE: "ETR",
  F: "FRA",
  AS: "AMS",
  PA: "EPA",
  L: "LON",
  SW: "SWX",
  TO: "TSE",
  V: "CVE",
  HK: "HKG",
  T: "TYO",
  MI: "BIT",
  MC: "BME",
  ST: "STO",
  CO: "CPH",
  OL: "OSL",
  HE: "HEL",
  AX: "ASX",
  KS: "KRX",
  KQ: "KOSDAQ",
  TW: "TPE",
  SS: "SHA",
  SZ: "SHE",
  NS: "NSE",
  BO: "BOM",
  SA: "BVMF",
  BR: "EBR",
  LS: "ELI",
  VI: "VIE",
  WA: "WSE",
};

const EXCHANGE_NAME_TO_GOOGLE: Record<string, string> = {
  NASDAQ: "NASDAQ",
  NASDAQGS: "NASDAQ",
  NASDAQGM: "NASDAQ",
  NASDAQCM: "NASDAQ",
  NMS: "NASDAQ",
  NGM: "NASDAQ",
  NCM: "NASDAQ",
  NYSE: "NYSE",
  NYQ: "NYSE",
  "NYSE AMERICAN": "NYSEAMERICAN",
  ASE: "NYSEAMERICAN",
  NYSEARCA: "NYSEARCA",
  PCX: "NYSEARCA",
  BATS: "BATS",
  BTS: "BATS",
  XETRA: "ETR",
  GER: "ETR",
  FRANKFURT: "FRA",
  AMSTERDAM: "AMS",
  AMS: "AMS",
  PARIS: "EPA",
  PAR: "EPA",
  LSE: "LON",
  LONDON: "LON",
  SWISS: "SWX",
  EBS: "SWX",
  SWX: "SWX",
  TORONTO: "TSE",
  TOR: "TSE",
  HKSE: "HKG",
  HKG: "HKG",
  TOKYO: "TYO",
  JPX: "TYO",
  MILAN: "BIT",
  MIL: "BIT",
};

const finiteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function formatDateInTz(unixMs: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(unixMs));
  } catch {
    return new Date(unixMs).toISOString().slice(0, 10);
  }
}

function minutesOfDayInTz(unixMs: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(unixMs));
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    return hour * 60 + minute;
  } catch {
    const d = new Date(unixMs);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

function utcOffsetMinutesInTz(unixMs: number, timezone: string): number {
  const date = new Date(unixMs);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const val = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(val("year"), val("month") - 1, val("day"), val("hour") % 24, val("minute"), val("second"));
  return Math.round((localAsUtc - date.getTime()) / 60_000);
}

function timestampForLocalMinutes(dateIso: string, minutesOfDay: number, timezone: string): number {
  const [y, m, d] = dateIso.split("-").map(Number);
  const hours = Math.floor(minutesOfDay / 60);
  const mins = Math.round(minutesOfDay % 60);
  const guessUtc = Date.UTC(y, m - 1, d, hours, mins, 0);
  const offset1 = utcOffsetMinutesInTz(guessUtc, timezone);
  const refined = guessUtc - offset1 * 60_000;
  const offset2 = utcOffsetMinutesInTz(refined, timezone);
  return guessUtc - offset2 * 60_000;
}

export function resolveGoogleFinanceQuotes(symbol: string, exchange?: string): string[] {
  const cleaned = sanitizeSymbol(symbol);
  if (!cleaned) return [];
  const dotIdx = cleaned.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const base = cleaned.slice(0, dotIdx);
    const suffix = cleaned.slice(dotIdx + 1);
    const mapped = SUFFIX_TO_GOOGLE_EXCHANGE[suffix];
    if (mapped) return [`${base}:${mapped}`];
  }
  const googleTicker = cleaned.replace(/-/g, ".");
  const normalizedExchange = (exchange ?? "").trim().toUpperCase();
  const mappedExchange = EXCHANGE_NAME_TO_GOOGLE[normalizedExchange];
  if (mappedExchange) return [`${googleTicker}:${mappedExchange}`];
  return [`${googleTicker}:NASDAQ`, `${googleTicker}:NYSE`];
}

function parseFiscalQuarterLabel(raw: string): { fiscalYear: number | null; fiscalQuarter: number | null } {
  const qFirst = raw.match(/Q([1-4])\s*(?:FY)?(\d{4})/i);
  if (qFirst) return { fiscalQuarter: Number(qFirst[1]), fiscalYear: Number(qFirst[2]) };
  const numFirst = raw.match(/([1-4])Q\s*(\d{4})/i);
  if (numFirst) return { fiscalQuarter: Number(numFirst[1]), fiscalYear: Number(numFirst[2]) };
  return { fiscalYear: null, fiscalQuarter: null };
}

function formatQuarter(year: number | null, quarter: number | null, fallback = "Earnings"): string {
  if (quarter !== null && year !== null) return `Q${quarter} ${year}`;
  return fallback;
}

function parseGoogleDateTuple(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const [y, m, d] = value;
  if (typeof y !== "number" || typeof m !== "number" || typeof d !== "number") return null;
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function calendarQuarterFromPeriodEnd(periodEnd: string): { year: number; quarter: number } | null {
  const ts = Date.parse(`${periodEnd}T00:00:00Z`);
  if (!Number.isFinite(ts)) return null;
  const mid = new Date(ts - 45 * 86_400_000);
  return { year: mid.getUTCFullYear(), quarter: Math.floor(mid.getUTCMonth() / 3) + 1 };
}

function isGoogleEarningsRow(item: unknown): item is unknown[] {
  if (!Array.isArray(item) || item.length < 13) return false;
  if (typeof item[0] !== "string") return false;
  if (!Array.isArray(item[1]) || typeof item[1][0] !== "string" || typeof item[1][1] !== "string") return false;
  if (typeof item[2] !== "string") return false;
  if (typeof item[3] !== "number" || item[3] < 2000 || item[3] > 2100) return false;
  if (typeof item[4] !== "number" || item[4] < 1 || item[4] > 4) return false;
  return typeof item[10] === "number";
}

function extractGoogleMetrics(rawMetrics: unknown) {
  let revenueActual: number | null = null;
  let revenueEstimate: number | null = null;
  let epsActual: number | null = null;
  let epsEstimate: number | null = null;
  let revenueSurpriseRatio: number | null = null;
  let epsSurpriseRatio: number | null = null;
  let currency: string | null = null;
  let periodEnd: string | null = null;

  if (Array.isArray(rawMetrics) && rawMetrics.length === 1 && rawMetrics[0] && typeof rawMetrics[0] === "object" && !Array.isArray(rawMetrics[0])) {
    const obj = rawMetrics[0] as Record<string, unknown>;
    revenueActual = finiteOrNull(obj["1"]);
    revenueEstimate = finiteOrNull(obj["9"]);
    epsActual = finiteOrNull(obj["10"]);
    epsEstimate = finiteOrNull(obj["11"]);
    revenueSurpriseRatio = finiteOrNull(obj["12"]);
    epsSurpriseRatio = finiteOrNull(obj["13"]);
    currency = typeof obj["17"] === "string" ? obj["17"] : null;
    periodEnd = parseGoogleDateTuple(obj["18"]);
  } else if (Array.isArray(rawMetrics)) {
    revenueActual = finiteOrNull(rawMetrics[0]);
    revenueEstimate = finiteOrNull(rawMetrics[8]);
    epsActual = finiteOrNull(rawMetrics[9]);
    epsEstimate = finiteOrNull(rawMetrics[10]);
    revenueSurpriseRatio = finiteOrNull(rawMetrics[11]);
    epsSurpriseRatio = finiteOrNull(rawMetrics[12]);
    currency = typeof rawMetrics[16] === "string" ? rawMetrics[16] : null;
    periodEnd = parseGoogleDateTuple(rawMetrics[17]);
  }

  return {
    currency,
    periodEnd,
    epsActual,
    epsEstimate,
    epsSurprisePct: epsSurpriseRatio !== null ? epsSurpriseRatio * 100 : null,
    revenueActual,
    revenueEstimate,
    revenueSurprisePct: revenueSurpriseRatio !== null ? revenueSurpriseRatio * 100 : null,
  };
}

export function parseGoogleFinanceEarnings(html: string): GoogleParsedRow[] {
  const blocks = html.matchAll(
    /AF_initDataCallback\(\{key:\s*'[^']+',\s*hash:\s*'[^']+',\s*data:([\s\S]*?),\s*sideChannel:\s*\{\}\}\);/g,
  );
  for (const [, dataStr] of blocks) {
    if (!/"[A-Z0-9.]+","[A-Z]+"],"[^"]+",20\d{2},[1-4],/.test(dataStr)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) continue;
    const rows: GoogleParsedRow[] = [];
    for (const item of parsed[0]) {
      if (!isGoogleEarningsRow(item)) continue;
      const stateCode = item[10] as number;
      const status: ReportingStatus | null = stateCode === 2 || stateCode === 5
        ? "reported"
        : stateCode === 1
        ? "confirmed"
        : stateCode === 4
        ? "estimated"
        : null;
      const tsArray = item[11];
      const rawSec = Array.isArray(tsArray) ? finiteOrNull(tsArray[0]) : null;
      const callAt = rawSec !== null ? rawSec * 1000 : null;
      const metrics = extractGoogleMetrics(item[9]);
      rows.push({
        fiscalYear: item[3] as number,
        fiscalQuarter: item[4] as number,
        callAt,
        status,
        liveFlag: item[12] === 2,
        ...metrics,
      });
    }
    if (rows.length) return rows;
  }
  return [];
}

export function parseYahooQuoteEarnings(html: string, encodedSymbol: string): YahooParsedEarnings | null {
  const summaries = html.matchAll(
    /<script\b[^>]*\bdata-url="https:\/\/query[12]\.finance\.yahoo\.com\/v10\/finance\/quoteSummary\/([^"?]+)\?[^"]*"[^>]*>([\s\S]*?)<\/script>/g,
  );
  for (const [, sym, script] of summaries) {
    if (sym.toUpperCase() !== encodedSymbol.toUpperCase()) continue;
    let result: Record<string, unknown> | undefined;
    try {
      const outer = JSON.parse(script) as { body?: unknown };
      if (typeof outer.body !== "string") continue;
      const inner = JSON.parse(outer.body) as { quoteSummary?: { result?: Record<string, unknown>[] } };
      result = inner.quoteSummary?.result?.[0];
    } catch {
      continue;
    }
    if (!result) continue;
    const calendar = (result.calendarEvents as { earnings?: Record<string, unknown> } | undefined)?.earnings;
    const earningsBlock = (result.earnings as { earningsChart?: Record<string, unknown>; financialCurrency?: unknown } | undefined);
    const chart = earningsBlock?.earningsChart;
    const transcriptsBlock = result.earningsCallTranscriptsLatest as { transcripts?: Record<string, unknown>[] } | undefined;
    if (!calendar && !chart && !transcriptsBlock) continue;

    const readDateArray = (raw: unknown): number[] => {
      if (!Array.isArray(raw)) return [];
      const out: number[] = [];
      for (const entry of raw) {
        const sec = finiteOrNull((entry as { raw?: unknown })?.raw);
        if (sec !== null) out.push(sec * 1000);
      }
      return out;
    };

    const nextDates = readDateArray(calendar?.earningsDate);
    const callDates = readDateArray(calendar?.earningsCallDate);
    const isEstimate = Boolean(calendar?.isEarningsDateEstimate ?? chart?.isEarningsDateEstimate);
    const nextEpsEstimate = finiteOrNull((calendar?.earningsAverage as { raw?: unknown } | undefined)?.raw) ??
      finiteOrNull((chart?.currentQuarterEstimate as { raw?: unknown } | undefined)?.raw);
    const nextRevenueEstimate = finiteOrNull((calendar?.revenueAverage as { raw?: unknown } | undefined)?.raw);
    const rawNextFiscal = typeof chart?.currentFiscalQuarter === "string" ? chart.currentFiscalQuarter : null;
    const rawNextCalendar = typeof chart?.currentCalendarQuarter === "string" ? chart.currentCalendarQuarter : null;
    const estQ = typeof chart?.currentQuarterEstimateDate === "string" ? chart.currentQuarterEstimateDate : null;
    const estY = finiteOrNull(chart?.currentQuarterEstimateYear);
    const rawNextPeriodEnd = typeof (chart?.currentPeriodEndDate as { fmt?: unknown } | undefined)?.fmt === "string"
      ? (chart?.currentPeriodEndDate as { fmt: string }).fmt
      : null;
    const parsedNextFiscal = rawNextFiscal ? parseFiscalQuarterLabel(rawNextFiscal) : { fiscalYear: null, fiscalQuarter: null };
    const rawNextCalendarLabel = rawNextCalendar ?? (estQ && estY !== null ? `${estQ}${estY}` : null);
    const parsedNextCalendar = rawNextCalendarLabel
      ? parseFiscalQuarterLabel(rawNextCalendarLabel)
      : rawNextPeriodEnd
      ? (() => {
        const cal = calendarQuarterFromPeriodEnd(rawNextPeriodEnd);
        return cal ? { fiscalYear: cal.year, fiscalQuarter: cal.quarter } : { fiscalYear: null, fiscalQuarter: null };
      })()
      : parsedNextFiscal;
    const nextQuarter = parsedNextCalendar.fiscalYear !== null && parsedNextCalendar.fiscalQuarter !== null
      ? formatQuarter(parsedNextCalendar.fiscalYear, parsedNextCalendar.fiscalQuarter)
      : (rawNextCalendar ?? (estQ && estY !== null ? `${estQ} ${estY}` : rawNextFiscal));
    const currency = typeof earningsBlock?.financialCurrency === "string" ? earningsBlock.financialCurrency : null;

    const quarterly: YahooParsedEarnings["quarterly"] = [];
    const rawQuarterly = Array.isArray(chart?.quarterly) ? chart.quarterly : [];
    for (const item of rawQuarterly) {
      const q = item as Record<string, unknown>;
      const rawFiscalLabel = typeof q.fiscalQuarter === "string" ? q.fiscalQuarter : typeof q.date === "string" ? q.date : "";
      const { fiscalYear, fiscalQuarter } = parseFiscalQuarterLabel(rawFiscalLabel);
      const rawCalendarLabel = typeof q.calendarQuarter === "string" ? q.calendarQuarter : typeof q.date === "string" ? q.date : "";
      const parsedCalendar = rawCalendarLabel ? parseFiscalQuarterLabel(rawCalendarLabel) : { fiscalYear: null, fiscalQuarter: null };
      const periodEndFmt = typeof (q.periodEndDate as { fmt?: unknown } | undefined)?.fmt === "string"
        ? (q.periodEndDate as { fmt: string }).fmt
        : null;
      const periodCalendar = parsedCalendar.fiscalYear === null && periodEndFmt
        ? calendarQuarterFromPeriodEnd(periodEndFmt)
        : null;
      const displayYear = parsedCalendar.fiscalYear ?? periodCalendar?.year ?? fiscalYear;
      const displayQuarter = parsedCalendar.fiscalQuarter ?? periodCalendar?.quarter ?? fiscalQuarter;
      const rep = q.reportedDate as { raw?: unknown; fmt?: unknown } | undefined;
      const repSec = finiteOrNull(rep?.raw);
      const reportedAt = repSec !== null ? repSec * 1000 : null;
      const reportedDate = typeof rep?.fmt === "string" ? rep.fmt : null;
      const epsActual = finiteOrNull((q.actual as { raw?: unknown } | undefined)?.raw);
      const epsEstimate = finiteOrNull((q.estimate as { raw?: unknown } | undefined)?.raw);
      const surpriseRaw = typeof q.surprisePct === "string" ? Number(q.surprisePct) : finiteOrNull(q.surprisePct);
      quarterly.push({
        quarter: formatQuarter(displayYear, displayQuarter, rawCalendarLabel || rawFiscalLabel),
        fiscalYear,
        fiscalQuarter,
        reportedAt,
        reportedDate,
        epsActual,
        epsEstimate,
        epsSurprisePct: Number.isFinite(surpriseRaw) ? surpriseRaw : null,
      });
    }

    const transcriptCalls: YahooParsedEarnings["transcriptCalls"] = [];
    for (const t of transcriptsBlock?.transcripts ?? []) {
      const fy = finiteOrNull(t.fiscalYear);
      const fp = typeof t.fiscalPeriod === "string" ? t.fiscalPeriod.match(/Q([1-4])/i) : null;
      const sec = finiteOrNull(t.date);
      if (fy !== null && fp && sec !== null) {
        transcriptCalls.push({ fiscalYear: fy, fiscalQuarter: Number(fp[1]), callAt: sec * 1000 });
      }
    }

    return {
      nextStartAt: nextDates[0] ?? null,
      nextEndAt: nextDates[1] ?? null,
      nextCallAt: callDates[0] ?? null,
      isEstimate,
      nextQuarter,
      nextFiscalYear: parsedNextFiscal.fiscalYear ?? parsedNextCalendar.fiscalYear,
      nextFiscalQuarter: parsedNextFiscal.fiscalQuarter ?? parsedNextCalendar.fiscalQuarter,
      nextEpsEstimate,
      nextRevenueEstimate,
      currency,
      quarterly,
      transcriptCalls,
    };
  }
  return null;
}

function classifyTiming(
  timestampMs: number | null,
  timezone: string,
  schedule?: MarketStatus["schedule"] | null,
): ReportingTiming | null {
  if (timestampMs === null) return null;
  const mins = minutesOfDayInTz(timestampMs, timezone);
  if (mins === 0) return null;
  const regOpenMins = schedule?.regular ? minutesOfDayInTz(schedule.regular.start, timezone) : 9 * 60 + 30;
  const regCloseMins = schedule?.regular ? minutesOfDayInTz(schedule.regular.end, timezone) : 16 * 60;
  if (mins < regOpenMins) return "bmo";
  if (mins >= regCloseMins) return "amc";
  return "dmh";
}

function medianNumber(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function inferHistoricalReleaseMinutes(
  history: EarningsReport[],
  timing: ReportingTiming | null,
  timezone: string,
  schedule?: MarketStatus["schedule"] | null,
): number | null {
  const regOpenMins = schedule?.regular ? minutesOfDayInTz(schedule.regular.start, timezone) : 9 * 60 + 30;
  const regCloseMins = schedule?.regular ? minutesOfDayInTz(schedule.regular.end, timezone) : 16 * 60;
  const candidates: number[] = [];
  for (const row of history) {
    if (row.releaseAt === null) continue;
    const mins = minutesOfDayInTz(row.releaseAt, timezone);
    if (mins === 0) continue;
    if (timing === "amc" && mins < regCloseMins) continue;
    if (timing === "bmo" && mins >= regOpenMins) continue;
    candidates.push(mins);
  }
  return medianNumber(candidates);
}

export function buildRecentReporting(params: {
  report: EarningsReport;
  history: EarningsReport[];
  timezone: string;
  schedule?: MarketStatus["schedule"] | null;
  nowMs: number;
  daysAgo: number;
}): RecentReporting {
  const { report, history, timezone, schedule, nowMs, daysAgo } = params;
  const dateIso = report.date;
  const HOUR = 3_600_000;
  const MIN = 60_000;

  const regOpen = schedule?.regular && formatDateInTz(schedule.regular.start, timezone) === dateIso
    ? schedule.regular.start
    : timestampForLocalMinutes(dateIso, 9 * 60 + 30, timezone);
  const regClose = schedule?.regular && formatDateInTz(schedule.regular.end, timezone) === dateIso
    ? schedule.regular.end
    : timestampForLocalMinutes(dateIso, 16 * 60, timezone);
  const preStart = schedule?.pre && formatDateInTz(schedule.pre.start, timezone) === dateIso
    ? schedule.pre.start
    : regOpen - 5.5 * HOUR;

  const released = report.status === "reported";
  const hasExactRelease = report.releaseAt !== null && minutesOfDayInTz(report.releaseAt, timezone) !== 0 &&
    (released || (report.callAt !== null ? report.releaseAt < report.callAt : true));
  const timing = report.timing ?? classifyTiming(report.releaseAt ?? report.callAt, timezone, schedule);

  const callStartAt = report.callAt;
  const callEndAt = callStartAt !== null ? callStartAt + HOUR : null;

  const medianMins = inferHistoricalReleaseMinutes(
    history.filter((h) => h.date !== dateIso),
    timing,
    timezone,
    schedule,
  );
  const historicalReleaseAt = medianMins !== null ? timestampForLocalMinutes(dateIso, medianMins, timezone) : null;

  let expectedReleaseAt: number | null = null;
  let releaseIsEstimatedTime = false;
  if (released && hasExactRelease && report.releaseAt !== null && report.releaseAt !== regClose && report.releaseAt !== regOpen) {
    expectedReleaseAt = report.releaseAt;
    releaseIsEstimatedTime = false;
  } else if (historicalReleaseAt !== null && (callStartAt === null || historicalReleaseAt <= callStartAt)) {
    expectedReleaseAt = historicalReleaseAt;
    releaseIsEstimatedTime = true;
  } else if (report.releaseAt !== null && minutesOfDayInTz(report.releaseAt, timezone) !== 0) {
    expectedReleaseAt = report.releaseAt;
    releaseIsEstimatedTime = !released;
  }

  const phases: ReportingPhase[] = [];

  if (timing === "bmo") {
    const anchor = expectedReleaseAt ?? (callStartAt ? callStartAt - HOUR : regOpen - 2 * HOUR);
    const releaseStart = Math.max(preStart, anchor - 20 * MIN);
    if (callStartAt !== null && callEndAt !== null) {
      const releaseEnd = Math.max(releaseStart + 20 * MIN, callStartAt);
      phases.push({ key: "release", label: "Results release", start: releaseStart, end: releaseEnd });
      phases.push({ key: "call", label: "Earnings call", start: releaseEnd, end: Math.max(releaseEnd + 30 * MIN, callEndAt) });
    } else {
      const releaseEnd = Math.max(releaseStart + 45 * MIN, regOpen);
      phases.push({ key: "release", label: "Results release", start: releaseStart, end: releaseEnd });
    }
  } else if (timing === "amc" || (callStartAt !== null && callStartAt >= regClose)) {
    const releaseStart = Math.min(regClose, expectedReleaseAt ?? regClose);
    if (callStartAt !== null && callEndAt !== null) {
      const releaseEnd = Math.max(releaseStart + 20 * MIN, callStartAt);
      phases.push({ key: "release", label: "Results release", start: releaseStart, end: releaseEnd });
      phases.push({ key: "call", label: "Earnings call", start: releaseEnd, end: Math.max(releaseEnd + 30 * MIN, callEndAt) });
    } else {
      phases.push({ key: "release", label: "Results release", start: releaseStart, end: releaseStart + HOUR });
    }
  } else {
    const anchor = expectedReleaseAt ?? callStartAt ?? regOpen;
    if (callStartAt !== null && callEndAt !== null) {
      const releaseStart = Math.min(anchor, callStartAt - 45 * MIN);
      const releaseEnd = Math.max(releaseStart + 20 * MIN, callStartAt);
      phases.push({ key: "release", label: "Results release", start: releaseStart, end: releaseEnd });
      phases.push({ key: "call", label: "Earnings call", start: releaseEnd, end: Math.max(releaseEnd + 30 * MIN, callEndAt) });
    } else {
      phases.push({ key: "release", label: "Results release", start: anchor - 15 * MIN, end: anchor + 45 * MIN });
    }
  }

  const windowStart = phases[0].start;
  const windowEnd = phases[phases.length - 1].end;
  const isToday = daysAgo === 0;
  const finished = daysAgo > 0 || nowMs > windowEnd;

  return {
    report,
    isToday,
    daysAgo,
    finished,
    released,
    windowStart,
    windowEnd,
    expectedReleaseAt,
    releaseIsEstimatedTime,
    callStartAt,
    callEndAt,
    phases,
    sharpMoves: [],
  };
}

export function detectSharpPriceMoves(
  bars: { time: number; close: number }[],
  windowStart: number,
  windowEnd: number,
  maxMoves = 6,
): SharpPriceMove[] {
  if (bars.length < 2 || windowEnd <= windowStart) return [];

  const baselineStart = windowStart - 8 * 3_600_000;
  const baselineEnd = windowEnd + 2 * 3_600_000;
  const dayAbsReturns: number[] = [];
  const rawSteps: { time: number; fromPrice: number; toPrice: number; pct: number }[] = [];

  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const curr = bars[i];
    if (!Number.isFinite(prev.close) || !Number.isFinite(curr.close) || prev.close <= 0) continue;
    const gapMs = curr.time - prev.time;
    if (gapMs > 30 * 60_000) continue;
    const pct = ((curr.close - prev.close) / prev.close) * 100;
    const absPct = Math.abs(pct);
    if (absPct > 0 && curr.time >= baselineStart && curr.time <= baselineEnd) {
      dayAbsReturns.push(absPct);
    }
    if (curr.time >= windowStart && curr.time <= windowEnd) {
      rawSteps.push({ time: curr.time, fromPrice: prev.close, toPrice: curr.close, pct });
    }
  }

  if (!rawSteps.length) return [];
  const baseline = medianNumber(dayAbsReturns) ?? 0.12;
  const threshold = Math.min(3.0, Math.max(0.65, baseline * 4.5));

  const merged: SharpPriceMove[] = [];
  for (const step of rawSteps) {
    if (Math.abs(step.pct) < threshold) continue;
    const direction: "up" | "down" = step.pct >= 0 ? "up" : "down";
    const prev = merged.at(-1);
    if (prev && prev.direction === direction && step.time - prev.endTime <= 6 * 60_000) {
      prev.endTime = step.time;
      prev.toPrice = step.toPrice;
      prev.pct = ((prev.toPrice - prev.fromPrice) / prev.fromPrice) * 100;
    } else {
      merged.push({
        time: step.time,
        endTime: step.time,
        fromPrice: step.fromPrice,
        toPrice: step.toPrice,
        pct: step.pct,
        direction,
      });
    }
  }

  const span = windowEnd - windowStart;
  const minSameSideGapMs = span * 0.1;
  const selected: SharpPriceMove[] = [];
  for (const candidate of [...merged].sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))) {
    if (selected.length >= maxMoves) break;
    const tooClose = selected.some(
      (picked) => picked.direction === candidate.direction && Math.abs(picked.time - candidate.time) < minSameSideGapMs,
    );
    if (!tooClose) selected.push(candidate);
  }

  return selected.sort((a, b) => a.time - b.time);
}

export function mergeEarningsSources(params: {
  symbol: string;
  timezone: string;
  schedule?: MarketStatus["schedule"] | null;
  googleRows: GoogleParsedRow[];
  yahoo: YahooParsedEarnings | null;
  nowMs: number;
}): TickerEarningsData {
  const { symbol, timezone, schedule, googleRows, yahoo, nowMs } = params;
  const sources: ("google" | "yahoo")[] = [];
  if (googleRows.length) sources.push("google");
  if (yahoo) sources.push("yahoo");

  const todayDate = formatDateInTz(nowMs, timezone);
  const yahooQuarterMap = new Map<string, YahooParsedEarnings["quarterly"][number]>();
  for (const q of yahoo?.quarterly ?? []) {
    if (q.fiscalYear !== null && q.fiscalQuarter !== null) {
      yahooQuarterMap.set(`${q.fiscalYear}-Q${q.fiscalQuarter}`, q);
    }
  }
  const yahooTranscriptMap = new Map<string, number>();
  for (const t of yahoo?.transcriptCalls ?? []) {
    const key = `${t.fiscalYear}-Q${t.fiscalQuarter}`;
    if (!yahooTranscriptMap.has(key)) yahooTranscriptMap.set(key, t.callAt);
  }

  const matchedYahooKeys = new Set<string>();
  const reports: EarningsReport[] = [];

  for (const row of googleRows) {
    if (!row.status) continue;
    const key = `${row.fiscalYear}-Q${row.fiscalQuarter}`;
    const yq = yahooQuarterMap.get(key);
    const yDate = yq?.reportedDate ?? (yq?.reportedAt !== null && yq?.reportedAt !== undefined ? formatDateInTz(yq.reportedAt, timezone) : null);
    const gDate = row.callAt !== null ? formatDateInTz(row.callAt, timezone) : null;
    const date = yDate ?? gDate;
    if (!date) continue;
    if (yq) matchedYahooKeys.add(key);

    const releaseAt = yq?.reportedAt ?? null;
    const callAt = row.callAt ?? yahooTranscriptMap.get(key) ?? null;
    const timing = classifyTiming(releaseAt ?? callAt, timezone, schedule);
    const periodCalendar = row.periodEnd ? calendarQuarterFromPeriodEnd(row.periodEnd) : null;
    const quarter = yq?.quarter ??
      (periodCalendar
        ? formatQuarter(periodCalendar.year, periodCalendar.quarter)
        : formatQuarter(row.fiscalYear, row.fiscalQuarter));

    reports.push({
      quarter,
      fiscalYear: row.fiscalYear,
      fiscalQuarter: row.fiscalQuarter,
      date,
      dateEnd: null,
      releaseAt,
      callAt,
      timing,
      status: row.status,
      currency: row.currency ?? yahoo?.currency ?? null,
      epsActual: row.epsActual ?? yq?.epsActual ?? null,
      epsEstimate: row.epsEstimate ?? yq?.epsEstimate ?? null,
      epsSurprisePct: row.epsSurprisePct ?? yq?.epsSurprisePct ?? null,
      revenueActual: row.revenueActual,
      revenueEstimate: row.revenueEstimate,
      revenueSurprisePct: row.revenueSurprisePct,
      nextClosePrice: null,
      nextCloseChangePct: null,
      nextCloseIsCurrent: false,
    });
  }

  for (const yq of yahoo?.quarterly ?? []) {
    const key = yq.fiscalYear !== null && yq.fiscalQuarter !== null ? `${yq.fiscalYear}-Q${yq.fiscalQuarter}` : null;
    if (key && matchedYahooKeys.has(key)) continue;
    const date = yq.reportedDate ?? (yq.reportedAt !== null ? formatDateInTz(yq.reportedAt, timezone) : null);
    if (!date) continue;
    const callAt = key ? (yahooTranscriptMap.get(key) ?? null) : null;
    reports.push({
      quarter: yq.quarter,
      fiscalYear: yq.fiscalYear,
      fiscalQuarter: yq.fiscalQuarter,
      date,
      dateEnd: null,
      releaseAt: yq.reportedAt,
      callAt,
      timing: classifyTiming(yq.reportedAt ?? callAt, timezone, schedule),
      status: "reported",
      currency: yahoo?.currency ?? null,
      epsActual: yq.epsActual,
      epsEstimate: yq.epsEstimate,
      epsSurprisePct: yq.epsSurprisePct,
      revenueActual: null,
      revenueEstimate: null,
      revenueSurprisePct: null,
      nextClosePrice: null,
      nextCloseChangePct: null,
      nextCloseIsCurrent: false,
    });
  }

  if (yahoo?.nextStartAt !== null && yahoo?.nextStartAt !== undefined) {
    const nextDate = formatDateInTz(yahoo.nextStartAt, timezone);
    const nextEndDate = yahoo.nextEndAt !== null ? formatDateInTz(yahoo.nextEndAt, timezone) : null;
    const nextCallValid = yahoo.nextCallAt !== null &&
      Math.abs(yahoo.nextCallAt - yahoo.nextStartAt) <= 36 * 3_600_000
      ? yahoo.nextCallAt
      : null;

    const existing = reports.find((r) => {
      if (r.date === nextDate) return true;
      const diffDays = Math.abs(Date.parse(`${r.date}T00:00:00Z`) - Date.parse(`${nextDate}T00:00:00Z`)) / 86_400_000;
      return diffDays <= 4 && r.status !== "reported";
    });

    if (existing) {
      if (yahoo.nextQuarter && existing.status !== "reported") existing.quarter = yahoo.nextQuarter;
      if (existing.releaseAt === null) existing.releaseAt = yahoo.nextStartAt;
      if (existing.callAt === null && nextCallValid !== null) existing.callAt = nextCallValid;
      if (nextEndDate && nextEndDate !== existing.date) existing.dateEnd = nextEndDate;
      if (existing.status !== "reported" && !yahoo.isEstimate) existing.status = "confirmed";
      if (existing.epsEstimate === null) existing.epsEstimate = yahoo.nextEpsEstimate;
      if (existing.revenueEstimate === null) existing.revenueEstimate = yahoo.nextRevenueEstimate;
      if (existing.timing === null) existing.timing = classifyTiming(existing.releaseAt ?? existing.callAt, timezone, schedule);
    } else if (nextDate >= todayDate) {
      reports.push({
        quarter: yahoo.nextQuarter ?? "Next earnings",
        fiscalYear: yahoo.nextFiscalYear,
        fiscalQuarter: yahoo.nextFiscalQuarter,
        date: nextDate,
        dateEnd: nextEndDate && nextEndDate !== nextDate ? nextEndDate : null,
        releaseAt: yahoo.nextStartAt,
        callAt: nextCallValid,
        timing: classifyTiming(yahoo.nextStartAt ?? nextCallValid, timezone, schedule),
        status: yahoo.isEstimate ? "estimated" : "confirmed",
        currency: yahoo.currency,
        epsActual: null,
        epsEstimate: yahoo.nextEpsEstimate,
        epsSurprisePct: null,
        revenueActual: null,
        revenueEstimate: yahoo.nextRevenueEstimate,
        revenueSurprisePct: null,
        nextClosePrice: null,
        nextCloseChangePct: null,
        nextCloseIsCurrent: false,
      });
    }
  }

  const history = reports
    .filter((r) => r.status === "reported")
    .sort((a, b) => b.date.localeCompare(a.date));

  const upcoming = reports
    .filter((r) => r.status !== "reported" && r.date >= todayDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  const daysSince = (fromIso: string, toIso: string): number =>
    Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);

  const todayUpcoming = upcoming.find((r) => r.date === todayDate) ?? null;
  const recentHistory = history.find((r) => {
    const diff = daysSince(r.date, todayDate);
    return diff >= 0 && diff <= 5;
  }) ?? null;
  const recentCandidate = todayUpcoming ?? recentHistory;
  const recent = recentCandidate
    ? buildRecentReporting({
      report: recentCandidate,
      history,
      timezone,
      schedule,
      nowMs,
      daysAgo: Math.max(0, daysSince(recentCandidate.date, todayDate)),
    })
    : null;

  const next = upcoming[0] ?? null;

  return {
    symbol,
    timezone,
    sources,
    recent,
    next,
    upcoming,
    history,
  };
}

type CacheEntry<T> = { expiresAt: number; value: T };
const earningsCache = new Map<string, CacheEntry<Promise<TickerEarningsData>>>();
const intraday5dCache = new Map<string, CacheEntry<Promise<{ time: number; close: number }[]>>>();
const daily5yCache = new Map<string, CacheEntry<Promise<{ date: string; close: number }[]>>>();

export function clearEarningsCache() {
  earningsCache.clear();
  intraday5dCache.clear();
  daily5yCache.clear();
}

export function attachNextDayCloses(params: {
  reports: EarningsReport[];
  dailyBars: { date: string; close: number }[];
  timezone: string;
  currentPrice: number | null;
  marketStatus?: MarketStatus | null;
  nowMs: number;
}): EarningsReport[] {
  const { reports, dailyBars, timezone, currentPrice, marketStatus, nowMs } = params;
  if (!reports.length) return reports;
  const todayDate = formatDateInTz(nowMs, timezone);
  const todayClosed = marketStatus
    ? marketStatus.state === "POST" ||
      (marketStatus.state === "CLOSED" &&
        marketStatus.schedule.regular !== null &&
        formatDateInTz(marketStatus.schedule.regular.end, timezone) === todayDate &&
        nowMs >= marketStatus.schedule.regular.end)
    : false;

  return reports.map((report) => {
    if (report.status !== "reported") return report;

    let idx = -1;
    for (let i = 0; i < dailyBars.length; i++) {
      if (dailyBars[i].date <= report.date) idx = i;
      else break;
    }

    const preBar = idx >= 0
      ? (report.timing === "bmo" && dailyBars[idx].date === report.date && idx > 0 ? dailyBars[idx - 1] : dailyBars[idx])
      : null;
    const preClose = preBar?.close ?? null;

    const nextBar = dailyBars.find((bar) => bar.date > report.date) ?? null;
    const nextBarClosed = nextBar !== null && (nextBar.date < todayDate || (nextBar.date === todayDate && todayClosed));

    let nextClosePrice: number | null = null;
    let nextCloseIsCurrent = false;
    if (nextBarClosed) {
      nextClosePrice = nextBar.close;
      nextCloseIsCurrent = false;
    } else if (currentPrice !== null && Number.isFinite(currentPrice)) {
      nextClosePrice = currentPrice;
      nextCloseIsCurrent = true;
    }

    const nextCloseChangePct = nextClosePrice !== null && preClose !== null && preClose > 0
      ? ((nextClosePrice - preClose) / preClose) * 100
      : null;

    return {
      ...report,
      nextClosePrice,
      nextCloseChangePct,
      nextCloseIsCurrent,
    };
  });
}

export async function fetchDaily5yBars(
  rawSymbol: string,
  timezone: string,
  request: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<{ date: string; close: number }[]> {
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) return [];
  const cached = daily5yCache.get(symbol);
  if (cached && cached.expiresAt > nowMs) return cached.value;

  const entry: CacheEntry<Promise<{ date: string; close: number }[]>> = {
    expiresAt: Infinity,
    value: logFetch(`Web Yahoo 5y 1d bars ${symbol}`, async () => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5y&interval=1d`;
      const res = await request(url, {
        headers: { "User-Agent": "Mozilla/5.0 Eyri/1.0", Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return [];
      }
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const tz = String(result?.meta?.exchangeTimezoneName || timezone || "America/New_York");
      const timestamps: unknown[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      const closes: unknown[] = Array.isArray(result?.indicators?.quote?.[0]?.close)
        ? result.indicators.quote[0].close
        : [];
      const bars: { date: string; close: number }[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = finiteOrNull(timestamps[i]);
        const close = finiteOrNull(closes[i]);
        if (ts === null || close === null) continue;
        const date = formatDateInTz(ts * 1000, tz);
        if (bars.length && bars.at(-1)?.date === date) bars[bars.length - 1] = { date, close };
        else bars.push({ date, close });
      }
      return bars;
    }),
  };

  daily5yCache.set(symbol, entry);
  if (daily5yCache.size > 100) {
    const oldestKey = daily5yCache.keys().next().value;
    if (oldestKey) daily5yCache.delete(oldestKey);
  }
  try {
    const bars = await entry.value;
    entry.expiresAt = nowMs + 30 * 60_000;
    return bars;
  } catch {
    if (daily5yCache.get(symbol) === entry) daily5yCache.delete(symbol);
    return [];
  }
}

export async function fetchIntraday5dBars(
  rawSymbol: string,
  request: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<{ time: number; close: number }[]> {
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) return [];
  const cached = intraday5dCache.get(symbol);
  if (cached && cached.expiresAt > nowMs) return cached.value;

  const entry: CacheEntry<Promise<{ time: number; close: number }[]>> = {
    expiresAt: Infinity,
    value: logFetch(`Web Yahoo 5d 2m bars ${symbol}`, async () => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=2m&includePrePost=true`;
      const res = await request(url, {
        headers: { "User-Agent": "Mozilla/5.0 Eyri/1.0", Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return [];
      }
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const timestamps: unknown[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      const closes: unknown[] = Array.isArray(result?.indicators?.quote?.[0]?.close)
        ? result.indicators.quote[0].close
        : [];
      const bars: { time: number; close: number }[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = finiteOrNull(timestamps[i]);
        const close = finiteOrNull(closes[i]);
        if (ts !== null && close !== null) bars.push({ time: ts * 1000, close });
      }
      return bars;
    }),
  };

  intraday5dCache.set(symbol, entry);
  if (intraday5dCache.size > 100) {
    const oldestKey = intraday5dCache.keys().next().value;
    if (oldestKey) intraday5dCache.delete(oldestKey);
  }
  try {
    const bars = await entry.value;
    entry.expiresAt = nowMs + 30 * 60_000;
    return bars;
  } catch {
    if (intraday5dCache.get(symbol) === entry) intraday5dCache.delete(symbol);
    return [];
  }
}

async function fetchGoogleRows(
  symbol: string,
  exchange: string | undefined,
  request: typeof fetch,
): Promise<GoogleParsedRow[]> {
  const candidates = resolveGoogleFinanceQuotes(symbol, exchange);
  for (const quote of candidates) {
    try {
      const rows = await logFetch(`Web Google earnings ${quote}`, async () => {
        const res = await request(`https://www.google.com/finance/quote/${encodeURIComponent(quote)}?hl=en`, {
          headers: GOOGLE_HEADERS,
          redirect: "follow",
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          await res.body?.cancel();
          return [];
        }
        return parseGoogleFinanceEarnings(await res.text());
      });
      if (rows.length) return rows;
    } catch {
      // Try next exchange candidate.
    }
  }
  return [];
}

async function fetchYahooEarnings(
  symbol: string,
  request: typeof fetch,
): Promise<YahooParsedEarnings | null> {
  const encoded = encodeURIComponent(symbol);
  try {
    return await logFetch(`Web Yahoo earnings ${symbol}`, async () => {
      using client = Deno.createHttpClient({ http2: false });
      const options: RequestInit & { client: Deno.HttpClient } = {
        client,
        headers: YAHOO_HTML_HEADERS,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      };
      const res = await request(`https://finance.yahoo.com/quote/${encoded}/`, options);
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      return parseYahooQuoteEarnings(await res.text(), encoded);
    });
  } catch {
    return null;
  }
}

export async function fetchTickerEarnings(
  rawSymbol: string,
  options: {
    exchange?: string;
    timezone?: string;
    schedule?: MarketStatus["schedule"] | null;
    request?: typeof fetch;
    nowMs?: number;
  } = {},
): Promise<TickerEarningsData> {
  const symbol = sanitizeSymbol(rawSymbol);
  if (!symbol) throw new Error("Invalid ticker symbol.");
  const nowMs = options.nowMs ?? Date.now();
  const timezone = options.timezone || "America/New_York";
  const request = options.request ?? fetch;

  const cached = earningsCache.get(symbol);
  if (cached && cached.expiresAt > nowMs) return cached.value;

  const entry: CacheEntry<Promise<TickerEarningsData>> = {
    expiresAt: Infinity,
    value: (async () => {
      const [googleRows, yahoo] = await Promise.all([
        fetchGoogleRows(symbol, options.exchange, request),
        fetchYahooEarnings(symbol, request),
      ]);
      return mergeEarningsSources({
        symbol,
        timezone,
        schedule: options.schedule,
        googleRows,
        yahoo,
        nowMs,
      });
    })(),
  };

  earningsCache.set(symbol, entry);
  if (earningsCache.size > 200) {
    const oldestKey = earningsCache.keys().next().value;
    if (oldestKey) earningsCache.delete(oldestKey);
  }

  try {
    const result = await entry.value;
    entry.expiresAt = nowMs + (result.recent?.isToday ? 60_000 : 30 * 60_000);
    return result;
  } catch (error) {
    if (earningsCache.get(symbol) === entry) earningsCache.delete(symbol);
    throw error;
  }
}
