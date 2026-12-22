import { accountFunding } from "./account_return.ts";
import type { BoughtFilter, ReportFilter } from "./performance_command.ts";
import {
  accountFxInputs,
  accountFxPnl,
  accountTopups,
  proportionalCurrencyReturns,
  separateWalletFxIntegrationIds,
  walletTradeFeeInInstrumentCurrency,
} from "./account_fx.ts";
import { requireReportNumber } from "../../utils/report_value.ts";
import { userErrorMessage } from "../../utils/user_error.ts";
import { HistoryMismatchError } from "./history_reconciliation.ts";
import { formatMoney, formatMoneyChange } from "../../utils/money.ts";
import { fetchConversionRates } from "../../utils/exchange_rates.ts";
import { isCfdAllocation } from "./cfd_history.ts";
import { orderBuyFeeInInstrumentCurrency } from "./fifo.ts";
import {
  portfolioPositionInCurrency,
  portfolioPositionCurrencies,
  conversionFactor,
} from "../integrations/usd.ts";
import type {
  IntegrationOrder,
  IntegrationPortfolioPosition,
  IntegrationAccountPerformance,
} from "../integrations/types.ts";
import {
  adjustOrderForCorporateActions,
  currentStockTicker,
} from "../market_data/corporate_actions.ts";
import {
  formatDecoratedTicker,
  formatTickerDecoration,
  type TickerDecorations,
  type TickerEmojiMappings,
  type TickerLabelLinks,
  type TickerLabelPreferences,
} from "./decorations.ts";

type BuildIntegratedTickerListArgs = {
  positions: IntegrationPortfolioPosition[];
  request?: typeof fetch;
  currency?: string;
  // /when accepts targets in the reporting currency; normalize to instrument currency.
  priceOverrides?: Record<string, number>;
  separateGainersLosers?: boolean;
  tickerDecorations?: TickerDecorations;
  tickerLabelPreferences?: TickerLabelPreferences;
  tickerLabelLinks?: TickerLabelLinks;
  tickerEmojiMappings?: TickerEmojiMappings;
  formatTicker?: (ticker: string) => string;
  numberOnly?: boolean;
};

type BuildIntegratedHistoryArgs = {
  orders: IntegrationOrder[];
  request?: typeof fetch;
  currency?: string;
  tickerDecorations?: TickerDecorations;
  tickerLabelPreferences?: TickerLabelPreferences;
  tickerLabelLinks?: TickerLabelLinks;
  tickerEmojiMappings?: TickerEmojiMappings;
  formatLineSuffix?: (
    group: IntegratedHistoryGroup,
    displayIndex: number,
  ) => string;
};

type BuildIntegratedSoldPerformanceArgs = BuildIntegratedHistoryArgs & {
  formatTicker?: (ticker: string) => string;
  transactionBuckets?: Map<string, string>;
  bucketName?: string | null;
};

type BuildIntegratedAllTimePerformanceArgs = BuildIntegratedTickerListArgs & {
  ignoreFx?: boolean;
  separateFxIntegrationIds?: ReadonlySet<number>;
  accountPerformances?: IntegrationAccountPerformance[];
  orders: IntegrationOrder[];
  transactionBuckets?: Map<string, string>;
  bucketName?: string | null;
};

type BuildBucketedPortfolioPositionsArgs = {
  orders: IntegrationOrder[];
  livePositions: IntegrationPortfolioPosition[];
  transactionBuckets: Map<string, string>;
  bucketName: string | null;
};

export type IntegratedHistoryGroup = {
  transactionKey: string;
  date: Date;
  ticker: string;
  currency: string;
  quantity: number;
  total: number;
  fees?: { currency: string; amount: number }[];
  approximate?: boolean;
};

type IntegratedPositionPerformance = {
  position: IntegrationPortfolioPosition;
  currentValue: number | null;
  currentPrice: number | null;
  averageUnitPrice: number | null;
  totalInput: number | null;
  totalNow: number | null;
  totalChange: number | null;
  totalPercentageChange: number | null;
  currentVsAverageChange: number | null;
  elapsedPeriod: ReturnType<typeof getElapsedPeriod>;
};

const formatWholeMoney = (value: number, currency = "USD") =>
  formatMoney(value, currency, 0);
const formatAmount = (value: number) => value.toFixed(2);

function formatCurrencyChange(value: number, currency: string) {
  if (currency === "USD") return formatMoneyChange(value);
  const rounded = Number(value.toFixed(2));
  return `${rounded > 0 ? "+" : ""}${formatMoney(rounded, currency)}`;
}

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const DAYS_PER_MONTH = 365.2425 / 12;
const FLOAT_EPSILON = 1e-9;
const GAINER_LOSER_SEPARATOR = Array.from(
  { length: 10 },
  () => '<tg-emoji emoji-id="5463362738845671608">➖</tg-emoji>',
).join("");
const optionMonthQuarters: Record<string, string> = {
  JAN: "Q1",
  FEB: "Q1",
  MAR: "Q1",
  APR: "Q2",
  MAY: "Q2",
  JUN: "Q2",
  JUL: "Q3",
  AUG: "Q3",
  SEP: "Q3",
  OCT: "Q4",
  NOV: "Q4",
  DEC: "Q4",
};

type ParsedOptionTicker = {
  underlying: string;
  month: string;
  year: string;
  strike: string;
};

export function isOptionTicker(ticker: string) {
  return ticker.trim().startsWith("+");
}

export function isOptionPosition(position: Pick<IntegrationPortfolioPosition, "ticker" | "assetCategory">) {
  const category = position.assetCategory?.trim().toUpperCase();
  return isOptionTicker(position.ticker) || category === "OPT" ||
    category === "WAR";
}

export function isStockPosition(position: Pick<IntegrationPortfolioPosition, "ticker" | "assetCategory">) {
  return !isOptionPosition(position);
}

function parseOptionTicker(ticker: string): ParsedOptionTicker | null {
  const match = ticker
    .trim()
    .toUpperCase()
    .match(/^\+(.+)\.(\d{1,2})([A-Z]{3})(\d{4})\.([CP])(.+)$/);
  if (!match) {
    return null;
  }

  const [, underlying, , month, year, , strike] = match;
  return { underlying, month, year, strike };
}

function formatOptionStrike(strike: string) {
  const number = Number(strike);
  if (!Number.isFinite(number)) {
    return strike;
  }

  return Number.isInteger(number)
    ? number.toFixed(0)
    : number.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function buildNumberSummary(
  tickers: string[],
  summary: string,
  tickerDecorations?: TickerDecorations,
  tickerEmojiMappings?: TickerEmojiMappings,
) {
  const icons = new Set<string>();
  for (const ticker of tickers) {
    const key = (parseOptionTicker(ticker)?.underlying ?? ticker).trim()
      .toUpperCase();
    const decorations = tickerDecorations?.[key];
    const fallback = tickerEmojiMappings?.[key];
    const available = decorations?.length
      ? decorations
      : fallback ? [fallback] : [];
    for (const decoration of available) {
      icons.add(formatTickerDecoration(decoration));
    }
  }
  return [
    ...(icons.size > 0 ? [[...icons].join("")] : []),
    GAINER_LOSER_SEPARATOR,
    summary,
  ].join("\n");
}

function formatTickerName(
  ticker: string,
  tickerDecorations?: TickerDecorations,
  tickerLabelPreferences?: TickerLabelPreferences,
  tickerLabelLinks?: TickerLabelLinks,
  tickerEmojiMappings?: TickerEmojiMappings,
  formatter?: (ticker: string) => string,
) {
  if (formatter) {
    return formatter(ticker);
  }

  return formatDecoratedTicker(
    ticker,
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  );
}

export function formatOptionTicker(
  ticker: string,
  tickerDecorations?: TickerDecorations,
  tickerLabelPreferences?: TickerLabelPreferences,
  tickerLabelLinks?: TickerLabelLinks,
  tickerEmojiMappings?: TickerEmojiMappings,
) {
  const parsed = parseOptionTicker(ticker);
  if (!parsed) {
    return formatDecoratedTicker(
      ticker,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
    );
  }

  const underlying = formatDecoratedTicker(
    parsed.underlying,
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  );
  const quarter = optionMonthQuarters[parsed.month] ?? parsed.month;
  return `${underlying} → $${formatOptionStrike(parsed.strike)} ${quarter}'${
    parsed.year.slice(-2)
  }`;
}

function getElapsedMonthCount(startDate: Date, endDate: Date) {
  const elapsedDays = Math.max(
    0,
    (endDate.getTime() - startDate.getTime()) / MILLISECONDS_PER_DAY,
  );
  return elapsedDays / DAYS_PER_MONTH;
}

function getElapsedDayCount(startDate: Date, endDate: Date) {
  return Math.max(
    0,
    (endDate.getTime() - startDate.getTime()) / MILLISECONDS_PER_DAY,
  );
}

function formatElapsedPeriodFromMonths(months: number) {
  if (months < 12) {
    return `${months.toFixed(1)} month`;
  }

  const years = Math.floor(months / 12);
  const remainingMonths = months - years * 12;
  return `${years} year ${remainingMonths.toFixed(1)} month`;
}

export function getElapsedPeriod(startDate: Date | null | undefined, endDate: Date) {
  if (!startDate) {
    return {
      days: null,
      months: null,
      label: "",
    };
  }

  const days = getElapsedDayCount(startDate, endDate);
  const months = getElapsedMonthCount(startDate, endDate);
  return {
    days: Math.max(days, 1),
    months: Math.max(months, 0.1),
    label: formatElapsedPeriodFromMonths(months),
  };
}

function periodSuffix(period: ReturnType<typeof getElapsedPeriod>) {
  return period.label ? ` (${period.label})` : "";
}

function getPriceOverride(
  priceOverrides: Record<string, number> | undefined,
  ticker: string,
) {
  return priceOverrides?.[ticker] ?? priceOverrides?.[ticker.toUpperCase()];
}

function normalizePositionKeyPart(value: string) {
  return value.trim().toUpperCase();
}

export function getOrderTransactionKey(
  order: Pick<IntegrationOrder, "ticker" | "currency" | "date" | "transactionKey">,
) {
  if (order.transactionKey) return order.transactionKey;
  return JSON.stringify([
    order.date.toISOString().slice(0, 10),
    normalizePositionKeyPart(order.ticker),
    normalizePositionKeyPart(order.currency),
  ]);
}

function getBucketLotKey(order: IntegrationOrder) {
  return JSON.stringify([
    order.integrationId,
    normalizePositionKeyPart(order.ticker),
    normalizePositionKeyPart(order.currency),
  ]);
}

function getPositionDisplayKey(ticker: string, currency: string) {
  return JSON.stringify([
    normalizePositionKeyPart(ticker),
    normalizePositionKeyPart(currency),
  ]);
}

function getSortedIntegratedPositions(
  positions: IntegrationPortfolioPosition[],
) {
  return [...positions].sort((positionA, positionB) => {
    const totalInputA = positionA.totalInput ?? 0;
    const totalInputB = positionB.totalInput ?? 0;
    return (
      totalInputB - totalInputA ||
      positionA.ticker.localeCompare(positionB.ticker)
    );
  });
}

function getSortedIntegratedPerformances(
  performances: IntegratedPositionPerformance[],
  getChange: (performance: IntegratedPositionPerformance) => number | null = (
    performance,
  ) => performance.totalChange,
) {
  return [...performances].sort((performanceA, performanceB) => {
    const totalChangeA = getChange(performanceA) ?? Number.NEGATIVE_INFINITY;
    const totalChangeB = getChange(performanceB) ?? Number.NEGATIVE_INFINITY;
    return (
      totalChangeB - totalChangeA ||
      performanceA.position.ticker.localeCompare(performanceB.position.ticker)
    );
  });
}

function buildSeparatedChangeLines<T>(
  items: T[],
  getChange: (item: T) => number | null,
  renderLine: (item: T) => string,
) {
  const gainers: string[] = [];
  const losers: string[] = [];
  const unknown: string[] = [];

  for (const item of items) {
    const change = getChange(item);
    const line = renderLine(item);
    if (change === null) {
      unknown.push(line);
    } else if (change < 0) {
      losers.push(line);
    } else {
      gainers.push(line);
    }
  }

  return [
    ...gainers,
    ...(gainers.length > 0 && losers.length > 0
      ? [GAINER_LOSER_SEPARATOR]
      : []),
    ...losers,
    ...unknown,
  ];
}

function buildIntegratedPositionPerformance(
  position: IntegrationPortfolioPosition,
  now: Date,
): IntegratedPositionPerformance {
  const currentPrice = position.currentPrice;
  const currentValue = position.brokerValuations || currentPrice === null
    ? position.totalNow
    : position.amount * currentPrice;
  const totalInput = position.totalInput;
  const averageUnitPrice = position.averageUnitPrice;
  const elapsedPeriod = getElapsedPeriod(position.openedAt, now);

  if (
    currentPrice === undefined ||
    currentPrice === null ||
    totalInput === null ||
    averageUnitPrice === null
  ) {
    return {
      position,
      currentValue,
      currentPrice: null,
      averageUnitPrice,
      totalInput,
      totalNow: null,
      totalChange: null,
      totalPercentageChange: null,
      currentVsAverageChange: null,
      elapsedPeriod,
    };
  }

  const totalNow = position.brokerValuations && position.totalNow !== null
    ? position.totalNow : position.amount * currentPrice;
  const totalChange = position.brokerValuations && position.unrealizedPnl !== null
    ? position.unrealizedPnl : totalNow - totalInput;
  const totalPercentageChange = totalInput === 0
    ? 0
    : (totalChange / totalInput) * 100;

  return {
    position,
    currentValue,
    currentPrice,
    averageUnitPrice,
    totalInput,
    totalNow,
    totalChange,
    totalPercentageChange,
    currentVsAverageChange: currentPrice - averageUnitPrice,
    elapsedPeriod,
  };
}

function positionPerformanceInCurrency(
  position: IntegrationPortfolioPosition,
  now: Date,
  rates: ReadonlyMap<string, number>,
  priceOverrides: Record<string, number> | undefined,
  currency: string,
): IntegratedPositionPerformance {
  const reported = portfolioPositionInCurrency(position, rates, currency);
  const target = getPriceOverride(priceOverrides, position.ticker);
  return buildIntegratedPositionPerformance(
    target === undefined
      ? reported
      : { ...reported, brokerValuations: undefined, currentPrice: target },
    now,
  );
}

export async function positionPerformancesInCurrency(
  positions: IntegrationPortfolioPosition[],
  now: Date,
  request: typeof fetch | undefined,
  priceOverrides: Record<string, number> | undefined,
  currency: string,
) {
  const rates = await fetchConversionRates(
    positions.flatMap(portfolioPositionCurrencies),
    currency,
    request,
  );
  return positions.map((p) =>
    positionPerformanceInCurrency(p, now, rates, priceOverrides, currency)
  );
}

function buildIntegratedPortfolioTotals(
  performances: IntegratedPositionPerformance[],
  now: Date,
) {
  const earliestPortfolioDate = performances.reduce(
    (earliest, { position }) =>
      !position.openedAt
        ? earliest
        : !earliest || position.openedAt < earliest
        ? position.openedAt
        : earliest,
    null as Date | null,
  );
  const elapsedPeriod = getElapsedPeriod(earliestPortfolioDate, now);

  const totals = performances.reduce(
    (totals, performance) => {
      if (performance.totalInput !== null) {
        totals.totalInput += performance.totalInput;
      }
      if (performance.totalNow === null || performance.totalChange === null) {
        totals.hasMissingPrice = true;
        return totals;
      }

      totals.totalNow += performance.totalNow;
      totals.totalChange += performance.totalChange;
      return totals;
    },
    { totalInput: 0, totalNow: 0, totalChange: 0, hasMissingPrice: false },
  );

  // Daily P/L is reported by the broker or market data, independently of
  // current prices. Holdings without it are left out; dailyIncomplete flags it.
  const dailyPnlTotals = performances.reduce(
    (totals, { position }) => {
      if (position.dailyPnl === null) {
        totals.hasMissingDailyPnl = true;
        return totals;
      }

      totals.hasDailyPnl = true;
      totals.dailyPnl += position.dailyPnl;
      const baseline = position.dailyPnlTotalBaseline ??
        position.dailyPnlBaseline ??
        (position.totalNow === null ? null : position.totalNow - position.dailyPnl);
      if (baseline === null || baseline === 0) {
        totals.hasMissingDailyPnlPercentage = true;
        return totals;
      }

      totals.dailyPnlBaseline += baseline;
      return totals;
    },
    {
      dailyPnl: 0,
      dailyPnlBaseline: 0,
      hasDailyPnl: false,
      hasMissingDailyPnl: false,
      hasMissingDailyPnlPercentage: false,
    },
  );
  const hasDaily = dailyPnlTotals.hasDailyPnl || !performances.length;
  const daily = {
    dailyChange: hasDaily ? dailyPnlTotals.dailyPnl : null,
    dailyPercentageChange: !performances.length
      ? 0
      : !hasDaily ||
          dailyPnlTotals.hasMissingDailyPnlPercentage ||
          dailyPnlTotals.dailyPnlBaseline === 0
      ? null
      : (dailyPnlTotals.dailyPnl / dailyPnlTotals.dailyPnlBaseline) * 100,
    dailyIncomplete: dailyPnlTotals.hasMissingDailyPnl,
    dailyCached: performances.some(({ position }) => position.dailyPnlCached === true),
  };

  if (totals.hasMissingPrice) {
    return {
      ...totals,
      ...daily,
      totalChange: null,
      totalPercentageChange: null,
      monthlyChange: null,
      monthlyPercentageChange: null,
      elapsedPeriod,
    };
  }

  const totalChange = totals.totalChange;
  const totalPercentageChange = totals.totalInput === 0
    ? 0
    : (totalChange / totals.totalInput) * 100;

  return {
    ...totals,
    ...daily,
    totalChange,
    totalPercentageChange,
    monthlyChange: elapsedPeriod.months === null
      ? null
      : totalChange / elapsedPeriod.months,
    monthlyPercentageChange: elapsedPeriod.months === null
      ? null
      : totalPercentageChange / elapsedPeriod.months,
    elapsedPeriod,
  };
}

type IntegratedSoldPerformance = {
  ticker: string;
  currency: string;
  cost: number;
  proceeds: number;
  realizedPnl: number;
  realizedPercentageChange: number;
  openedAt: Date | null;
  closedAt: Date | null;
};

function getOrderPositionKey(order: IntegrationOrder) {
  // One broker account per integration; Flex and Gateway labels can differ.
  return getBucketLotKey(order);
}

export function buildIntegratedSoldPerformances(
  orders: IntegrationOrder[],
  transactionBuckets?: Map<string, string>,
  bucketName: string | null = null,
  separateFxIntegrationIds?: ReadonlySet<number>,
) {
  const lotsByKey = new Map<
    string,
    {
      ticker: string;
      currency: string;
      quantity: number;
      price: number;
      walletCurrency: string | null;
      walletUnitCost: number | null;
      date: Date;
      bucketName: string | null;
    }[]
  >();
  const soldByDisplayKey = new Map<string, IntegratedSoldPerformance>();

  const sortedOrders = [...orders]
    .filter(isDisplayableOrder)
    .sort((orderA, orderB) => orderA.date.getTime() - orderB.date.getTime());

  for (const order of sortedOrders) {
    const orderKey = getOrderPositionKey(order);
    const lots = lotsByKey.get(orderKey) ?? [];
    const separateWalletFx = Boolean(order.walletImpact && separateFxIntegrationIds?.has(order.integrationId));

    if (order.quantity > 0) {
      const buyFee = orderBuyFeeInInstrumentCurrency(order);
      const wallet = separateWalletFx ? undefined : order.walletImpact;
      lots.push({
        ticker: order.ticker,
        currency: order.currency,
        quantity: order.quantity,
        price: (order.price ?? 0) - buyFee / order.quantity,
        walletCurrency: wallet?.currency ?? null,
        walletUnitCost: wallet ? wallet.netValue / order.quantity : null,
        date: order.date,
        bucketName: transactionBuckets?.get(getOrderTransactionKey(order)) ??
          null,
      });
      lotsByKey.set(orderKey, lots);
      continue;
    }

    let remainingSellQuantity = Math.abs(order.quantity);
    while (remainingSellQuantity > 0 && lots.length > 0) {
      const lot = lots[0];
      const quantity = Math.min(lot.quantity, remainingSellQuantity);
      if (transactionBuckets && lot.bucketName !== bucketName) {
        lot.quantity -= quantity;
        remainingSellQuantity -= quantity;
        if (lot.quantity <= 0) {
          lots.shift();
        }
        continue;
      }
      const wallet = separateWalletFx ? undefined : order.walletImpact;
      const fraction = quantity / Math.abs(order.quantity);
      const sellFee = separateWalletFx
        ? walletTradeFeeInInstrumentCurrency(order)
        : order.commission?.currency === order.currency ? order.commission.amount : 0;
      let proceeds: number;
      let cost: number;
      let realizedPnl: number;
      if (wallet) {
        if (lot.walletUnitCost !== null) {
          proceeds = wallet.netValue * fraction;
          cost = lot.walletCurrency === wallet.currency
            ? quantity * lot.walletUnitCost
            : (quantity * lot.price) / wallet.fxRate;
          realizedPnl = proceeds - cost;
        } else {
          const charges = wallet.taxes
            .filter((tax) => tax.currency === wallet.currency)
            .reduce((sum, tax) => sum + tax.quantity, 0);
          proceeds = (wallet.netValue - charges) * fraction;
          realizedPnl = wallet.realisedProfitLoss! * fraction;
          cost = proceeds - realizedPnl;
        }
      } else {
        proceeds = quantity * (order.price ?? 0) + sellFee * fraction;
        cost = quantity * lot.price;
        realizedPnl = proceeds - cost;
      }
      const soldCurrency = wallet?.currency ?? order.currency;
      const displayKey = [
        order.ticker.trim().toUpperCase(),
        soldCurrency.trim().toUpperCase(),
      ].join(":");
      const sold = soldByDisplayKey.get(displayKey) ?? {
        ticker: order.ticker,
        currency: soldCurrency,
        cost: 0,
        proceeds: 0,
        realizedPnl: 0,
        realizedPercentageChange: 0,
        openedAt: null,
        closedAt: null,
      };

      sold.cost += cost;
      sold.proceeds += proceeds;
      sold.realizedPnl += realizedPnl;
      sold.openedAt = sold.openedAt === null || lot.date < sold.openedAt
        ? lot.date
        : sold.openedAt;
      sold.closedAt = sold.closedAt === null || order.date > sold.closedAt
        ? order.date
        : sold.closedAt;
      sold.realizedPercentageChange = sold.cost === 0
        ? 0
        : (sold.realizedPnl / sold.cost) * 100;
      soldByDisplayKey.set(displayKey, sold);

      lot.quantity -= quantity;
      remainingSellQuantity -= quantity;
      if (lot.quantity <= 0) {
        lots.shift();
      }
    }

    lotsByKey.set(orderKey, lots);
    if (order.walletImpact && remainingSellQuantity > FLOAT_EPSILON) {
      throw new Error(`Missing purchase history for Trading 212 sale ${order.ticker}.`);
    }
  }

  return [...soldByDisplayKey.values()].sort(
    (soldA, soldB) =>
      soldB.realizedPnl - soldA.realizedPnl ||
      soldA.ticker.localeCompare(soldB.ticker),
  );
}

function soldPerformancesInCurrency(
  performances: IntegratedSoldPerformance[],
  rates: ReadonlyMap<string, number>,
  currency: string,
) {
  const merged = new Map<string, IntegratedSoldPerformance>();
  for (const performance of performances) {
    const factor = conversionFactor(performance.currency, rates);
    const converted = {
      ...performance,
      currency,
      cost: performance.cost * factor,
      proceeds: performance.proceeds * factor,
      realizedPnl: performance.realizedPnl * factor,
    };
    const key = normalizePositionKeyPart(performance.ticker);
    const current = merged.get(key);
    if (current) {
      converted.cost += current.cost;
      converted.proceeds += current.proceeds;
      converted.realizedPnl += current.realizedPnl;
      converted.openedAt = current.openedAt &&
          (!converted.openedAt || current.openedAt < converted.openedAt)
        ? current.openedAt
        : converted.openedAt;
      converted.closedAt = current.closedAt &&
          (!converted.closedAt || current.closedAt > converted.closedAt)
        ? current.closedAt
        : converted.closedAt;
    }
    converted.realizedPercentageChange = converted.cost === 0
      ? 0
      : converted.realizedPnl / converted.cost * 100;
    merged.set(key, converted);
  }
  return [...merged.values()].sort((a, b) =>
    b.realizedPnl - a.realizedPnl || a.ticker.localeCompare(b.ticker)
  );
}

function buildIntegratedSoldTotals(performances: IntegratedSoldPerformance[]) {
  const totals = performances.reduce(
    (totals, performance) => {
      totals.cost += performance.cost;
      totals.proceeds += performance.proceeds;
      totals.realizedPnl += performance.realizedPnl;
      totals.openedAt = performance.openedAt &&
          (totals.openedAt === null || performance.openedAt < totals.openedAt)
        ? performance.openedAt
        : totals.openedAt;
      totals.closedAt = performance.closedAt &&
          (totals.closedAt === null || performance.closedAt > totals.closedAt)
        ? performance.closedAt
        : totals.closedAt;
      return totals;
    },
    {
      cost: 0,
      proceeds: 0,
      realizedPnl: 0,
      openedAt: null as Date | null,
      closedAt: null as Date | null,
    },
  );

  return {
    ...totals,
    realizedPercentageChange: totals.cost === 0
      ? 0
      : (totals.realizedPnl / totals.cost) * 100,
  };
}

// Shared numerical reports keep Telegram and MCP on the same calculations.
export function summarizePositionPerformances(
  rawPerformances: IntegratedPositionPerformance[],
  now: Date,
  daily = false,
) {
  const performances = getSortedIntegratedPerformances(
    rawPerformances,
    daily ? (performance) => performance.position.dailyPnl : undefined,
  );
  for (const performance of performances) {
    const ticker = performance.position.ticker;
    if (daily) {
      // A holding without daily data is shown as unavailable instead.
      if (performance.position.dailyPnl !== null) {
        requireReportNumber(performance.position.dailyPnlPercentage, `${ticker} daily percentage`);
      }
    } else {
      requireReportNumber(performance.currentValue, `${ticker} current value`);
      requireReportNumber(performance.totalInput, `${ticker} purchase cost`);
      requireReportNumber(performance.totalChange, `${ticker} P/L`);
      requireReportNumber(performance.totalPercentageChange, `${ticker} percentage`);
    }
  }
  const totals = buildIntegratedPortfolioTotals(performances, now);
  if (daily && totals.dailyChange !== null) {
    requireReportNumber(totals.dailyPercentageChange, "total daily percentage");
  }
  const currentValue = performances.reduce<number | null>(
    (total, performance) =>
      total === null || performance.currentValue === null
        ? null
        : total + performance.currentValue,
    0,
  );
  return { performances, totals, currentValue };
}

export async function buildIntegratedPositionReport(
  {
    positions,
    request,
    currency = "USD",
    priceOverrides,
  }: BuildIntegratedTickerListArgs,
  daily = false,
) {
  const now = new Date();
  return summarizePositionPerformances(
    await positionPerformancesInCurrency(
      positions,
      now,
      request,
      priceOverrides,
      currency,
    ),
    now,
    daily,
  );
}

export async function buildIntegratedTickerList({
  positions,
  request,
  currency = "USD",
  priceOverrides,
  separateGainersLosers = false,
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatTicker,
}: BuildIntegratedTickerListArgs): Promise<string> {
  if (positions.length === 0) {
    return "";
  }

  const { performances, totals } = await buildIntegratedPositionReport({
    positions, request, currency, priceOverrides,
  });

  const renderTickerLine = (performance: IntegratedPositionPerformance) => {
    const { position } = performance;
    const tickerName = formatTickerName(
      position.ticker,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
      formatTicker,
    );

    if (
      performance.currentPrice === null ||
      performance.totalInput === null ||
      performance.totalChange === null ||
      performance.totalPercentageChange === null ||
      performance.averageUnitPrice === null ||
      performance.totalNow === null ||
      performance.currentVsAverageChange === null
    ) {
      throw new Error(`Cannot build report: incomplete valuation for ${position.ticker}.`);
    }

    const monthlySummary = performance.elapsedPeriod.months === null
      ? ""
      : `${
        formatCurrencyChange(
          performance.totalChange / performance.elapsedPeriod.months,
          position.currency,
        )
      } ${
        formatMoneyChange(
          performance.totalPercentageChange /
            performance.elapsedPeriod.months,
          "%",
        )
      }`;

    return [
      `${tickerName} ${
        formatCurrencyChange(performance.totalChange, position.currency)
      } ${
        formatMoneyChange(
          performance.totalPercentageChange,
          "%",
        )
      }`,
      `${formatMoney(performance.averageUnitPrice, position.currency)} x ${
        formatAmount(
          position.amount,
        )
      } (${formatMoney(performance.currentPrice, position.currency)} ${
        formatCurrencyChange(
          performance.currentVsAverageChange,
          position.currency,
        )
      })${position.currentPriceCached ? " ⚠️" : ""}`,
      `${formatMoney(performance.totalInput, position.currency)} -> ${
        formatMoney(
          performance.totalNow,
          position.currency,
        )
      }${performance.elapsedPeriod.label ? ` x ${performance.elapsedPeriod.label} (${monthlySummary})` : ""}`,
    ].join("\n");
  };
  const tickerLines = separateGainersLosers
    ? buildSeparatedChangeLines(
      performances,
      (performance) => performance.totalChange,
      renderTickerLine,
    )
    : performances.map(renderTickerLine);

  const totalReturn =
    `${formatCurrencyChange(requireReportNumber(totals.totalChange, "total P/L"), currency)} ${
      formatMoneyChange(requireReportNumber(totals.totalPercentageChange, "total percentage"), "%")
    }`;
  const monthlyReturn =
    totals.monthlyChange === null || totals.monthlyPercentageChange === null
      ? ""
      : ` / ${
        formatCurrencyChange(totals.monthlyChange, currency)
      } ${formatMoneyChange(totals.monthlyPercentageChange, "%")}`;
  const totalSummary =
    `${totalReturn}${monthlyReturn}${periodSuffix(totals.elapsedPeriod)}`;

  return [...tickerLines, totalSummary].join("\n\n");
}

export async function buildIntegratedPerformanceList({
  positions,
  request,
  currency = "USD",
  priceOverrides,
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatTicker,
  numberOnly = false,
  showCurrentValue = false,
}: BuildIntegratedTickerListArgs & { showCurrentValue?: boolean }): Promise<string> {
  if (positions.length === 0) {
    return "";
  }

  const { performances, totals, currentValue } = await buildIntegratedPositionReport({
    positions, request, currency, priceOverrides,
  });

  const getValue = (performance: IntegratedPositionPerformance) => {
    return showCurrentValue ? performance.currentValue : performance.totalChange;
  };
  const totalValue = showCurrentValue
    ? requireReportNumber(currentValue, "current value")
    : totals.totalChange;
  const formatValue = (value: number | null) =>
    showCurrentValue
      ? formatMoney(requireReportNumber(value, "current value"), currency)
      : formatCurrencyChange(requireReportNumber(value, "P/L"), currency);
  if (numberOnly) {
    return buildNumberSummary(
      performances.map((p) => p.position.ticker),
      formatValue(totalValue),
      tickerDecorations,
      tickerEmojiMappings,
    );
  }

  const lines = buildSeparatedChangeLines(
    performances,
    (performance) => performance.totalChange,
    (performance) => {
      const { position } = performance;
      const tickerName = formatTickerName(
        position.ticker,
        tickerDecorations,
        tickerLabelPreferences,
        tickerLabelLinks,
        tickerEmojiMappings,
        formatTicker,
      );
      const percentage = formatMoneyChange(requireReportNumber(performance.totalPercentageChange, `${position.ticker} percentage`), "%");
      return `${tickerName} ${percentage} ${
        formatValue(getValue(performance))
      }${periodSuffix(performance.elapsedPeriod)}${position.currentPriceCached ? " ⚠️" : ""}`;
    },
  );

  const totalPercentage = formatMoneyChange(requireReportNumber(totals.totalPercentageChange, "total percentage"), "%");
  const totalLine = `Total: ${totalPercentage} ${
    formatValue(totalValue)
  }${periodSuffix(totals.elapsedPeriod)}`;

  return [...lines, totalLine].join("\n\n");
}

export async function buildIntegratedSoldReport({
  orders,
  request,
  currency = "USD",
  transactionBuckets,
  bucketName = null,
}: BuildIntegratedSoldPerformanceArgs) {
  const sold = buildIntegratedSoldPerformances(
    orders,
    transactionBuckets,
    bucketName,
  );
  const rates = await fetchConversionRates(
    sold.map((p) => p.currency),
    currency,
    request,
  );
  const performances = soldPerformancesInCurrency(sold, rates, currency);
  if (performances.length === 0) {
    return null;
  }

  return { performances, totals: buildIntegratedSoldTotals(performances) };
}

export async function buildIntegratedSoldPerformanceList({
  orders,
  request,
  currency = "USD",
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatTicker,
  transactionBuckets,
  bucketName = null,
}: BuildIntegratedSoldPerformanceArgs): Promise<string> {
  const report = await buildIntegratedSoldReport({
    orders, request, currency, transactionBuckets, bucketName,
  });
  if (!report) return "";
  const { performances, totals } = report;

  const lines = buildSeparatedChangeLines(
    performances,
    (performance) => performance.realizedPnl,
    (performance) => {
      const tickerName = formatTickerName(
        performance.ticker,
        tickerDecorations,
        tickerLabelPreferences,
        tickerLabelLinks,
        tickerEmojiMappings,
        formatTicker,
      );
      const elapsedPeriod = getElapsedPeriod(
        performance.openedAt,
        performance.closedAt ?? new Date(),
      );

      return `${tickerName} ${
        formatMoneyChange(
          performance.realizedPercentageChange,
          "%",
        )
      } ${
        formatCurrencyChange(performance.realizedPnl, performance.currency)
      }${periodSuffix(elapsedPeriod)}`;
    },
  );

  const elapsedPeriod = getElapsedPeriod(
    totals.openedAt,
    totals.closedAt ?? new Date(),
  );
  const totalLine = `Total: ${
    formatMoneyChange(
      totals.realizedPercentageChange,
      "%",
    )
  } ${
    formatCurrencyChange(totals.realizedPnl, performances[0].currency)
  }${periodSuffix(elapsedPeriod)}`;

  return [...lines, totalLine].join("\n\n");
}

export async function buildIntegratedAllTimeReport({
  positions,
  request,
  currency = "USD",
  orders,
  priceOverrides,
  transactionBuckets,
  bucketName = null,
  accountPerformances = [],
  ignoreFx = false,
  separateFxIntegrationIds,
}: BuildIntegratedAllTimePerformanceArgs) {
  const now = new Date();
  const through = now.toISOString().slice(0, 10);
  orders = orders.map((order) =>
    adjustOrderForCorporateActions(order, through),
  );
  positions = positions.map((position) => ({
    ...position,
    ticker: currentStockTicker(position.ticker, position.currency),
  }));
  ignoreFx ||= accountPerformances.some(account => account.fxUnavailableReason);
  let fxInputs: ReturnType<typeof accountFxInputs> = [];
  let fxNote = accountPerformances.find(account => account.fxUnavailableReason)?.fxUnavailableReason;
  if (!ignoreFx) try { fxInputs = accountFxInputs(accountPerformances, fxConversionOrders(orders)); }
  catch (error) { fxNote = `Currency P/L excluded: ${userErrorMessage(error)}`; }
  const nativeFxIds = new Set([
    ...(ignoreFx || fxNote ? [] : separateWalletFxIntegrationIds(accountPerformances, orders, fxInputs)),
    ...(separateFxIntegrationIds ?? []),
  ]);
  const nativeSold = buildIntegratedSoldPerformances(
    orders,
    transactionBuckets,
    bucketName,
    nativeFxIds,
  );
  const fundingAccounts = ignoreFx || fxNote ? accountPerformances.map(account => ({ ...account, cashHistory: undefined })) : accountPerformances;
  const topups = accountTopups(fundingAccounts);
  const rates = await fetchConversionRates(
    [
      ...positions.flatMap(portfolioPositionCurrencies),
      ...nativeSold.map((p) => p.currency),
      ...accountPerformances.map(a => a.currency),
      ...fxInputs.flatMap(input => [...input.funding, ...input.conversions].map(event => event.currency)),
      ...topups.map(topup => topup.currency),
    ],
    currency,
    request,
  );

  type Performance = {
    ticker: string;
    currency: string;
    cost: number | null;
    change: number | null;
    openedAt: Date | null;
    endedAt: Date;
    currentPriceCached?: boolean;
  };
  const merged = new Map<string, Performance>();
  const merge = (
    current: Performance | undefined,
    next: Performance,
  ): Performance => {
    if (!current) {
      return { ...next };
    }
    current.currentPriceCached ||= next.currentPriceCached;
    current.cost =
      current.cost === null || next.cost === null
        ? null
        : current.cost + next.cost;
    current.change =
      current.change === null || next.change === null
        ? null
        : current.change + next.change;
    if (
      next.openedAt &&
      (!current.openedAt || next.openedAt < current.openedAt)
    ) {
      current.openedAt = next.openedAt;
    }
    if (next.endedAt > current.endedAt) {
      current.endedAt = next.endedAt;
    }
    return current;
  };
  const add = (key: string, next: Performance) => {
    merged.set(key, merge(merged.get(key), next));
  };

  for (const position of positions) {
    const reportPosition = position.brokerValuations && nativeFxIds.has(position.integrationId)
      ? { ...position, brokerValuations: undefined }
      : position;
    const performance = positionPerformanceInCurrency(
      reportPosition,
      now,
      rates,
      priceOverrides,
      currency,
    );
    requireReportNumber(performance.totalInput, `${position.ticker} purchase cost`);
    requireReportNumber(performance.totalChange, `${position.ticker} P/L`);
    add(getPositionDisplayKey(position.ticker, currency), {
      ticker: position.ticker,
      currency,
      cost: performance.totalInput,
      change: performance.totalChange,
      openedAt: position.openedAt,
      endedAt: now,
      currentPriceCached: position.currentPriceCached,
    });
  }
  for (const sold of nativeSold) {
    add(getPositionDisplayKey(sold.ticker, sold.currency), {
      ticker: sold.ticker,
      currency: sold.currency,
      cost: sold.cost,
      change: sold.realizedPnl,
      openedAt: sold.openedAt,
      endedAt: sold.closedAt ?? now,
    });
  }
  if (merged.size === 0 && accountPerformances.length === 0) {
    return null;
  }

  const display = new Map<string, Performance>();
  for (const native of merged.values()) {
    const factor =
      native.currency === currency
        ? 1
        : conversionFactor(native.currency, rates);
    const key = normalizePositionKeyPart(native.ticker);
    display.set(
      key,
      merge(display.get(key), {
        ...native,
        currency,
        cost: native.cost === null ? null : native.cost * factor,
        change: native.change === null ? null : native.change * factor,
      }),
    );
  }
  if (bucketName !== null && accountPerformances.some(account => account.fundingSource !== "bucket_cash")) {
    throw new Error("Account funding cannot be assigned to an individual bucket");
  }
  const performances = [...display.values()].sort(
    (a, b) =>
      (b.change ?? Number.NEGATIVE_INFINITY) -
        (a.change ?? Number.NEGATIVE_INFINITY) ||
      a.ticker.localeCompare(b.ticker),
  );
  const total = performances.reduce((total, next) => merge(total, next), {
    ticker: "",
    currency,
    cost: 0,
    change: 0,
    openedAt: null,
    endedAt: new Date(0),
  } as Performance);
  requireReportNumber(total.change, "total all-time P/L");
  const instrumentPnl = total.change!;
  // Funding supplies the percentage denominator only. Cash and account NAV
  // must never replace realized + unrealized instrument performance.
  const selectedIntegrationIds = new Set(positions.map((p) => p.integrationId));
  for (const order of orders) {
    if (order.quantity > 0 && isDisplayableOrder(order) &&
      (transactionBuckets?.get(getOrderTransactionKey(order)) ?? null) === bucketName) {
      selectedIntegrationIds.add(order.integrationId);
    }
  }
  const funding = accountFunding(fundingAccounts, selectedIntegrationIds, rates, currency);
  const fx = accountFxPnl(fxInputs, rates);
  const accountAdjustment = fx.reduce((sum, account) => sum + account.pnl, 0);
  total.change = instrumentPnl + accountAdjustment;
  const accountAdjustments = [{ label: "Currency gain/loss", amount: accountAdjustment }];
  const totalReturnPercentage = funding.reason ? null : total.change / funding.contributedCapital! * 100;
  const currencyReturns = funding.reason ? [] : proportionalCurrencyReturns(topups, total.change, rates).map(item => ({
    ...item, contributedCapital: funding.contributedCapital! * item.share / conversionFactor(item.currency, rates), percentage: totalReturnPercentage,
  }));
  return { performances, total, accountAdjustment, accountAdjustments, fx,
    currencyReturns, totalReturnPercentage, contributedCapital: funding.contributedCapital, returnUnavailableReason: funding.reason, accounts: accountPerformances, fxNote };
}

export async function buildIntegratedAllTimePerformanceList({
  positions,
  request,
  currency = "USD",
  orders,
  priceOverrides,
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatTicker,
  transactionBuckets,
  bucketName = null,
  numberOnly = false,
  accountPerformances,
}: BuildIntegratedAllTimePerformanceArgs): Promise<string> {
  const report = await buildIntegratedAllTimeReport({
    positions, request, currency, orders, priceOverrides, transactionBuckets, bucketName, accountPerformances,
  });
  if (!report) return "";
  const { performances, total } = report;
  type Performance = typeof total;
  if (numberOnly) {
    return buildNumberSummary(
      performances.map((p) => p.ticker),
      formatCurrencyChange(requireReportNumber(total.change, "total P/L"), currency),
      tickerDecorations,
      tickerEmojiMappings,
    );
  }
  const render = (
    name: string,
    performance: Performance,
    returnPercentage?: number | null,
  ) => {
    const elapsed = getElapsedPeriod(performance.openedAt, performance.endedAt);
    if (performance.change === null) {
      throw new Error(`Cannot build report: P/L is unavailable for ${name}.`);
    }
    const percentage = returnPercentage == null ? ""
      : `${formatMoneyChange(returnPercentage, "%")} `;
    return `${name} ${percentage}${formatCurrencyChange(performance.change, performance.currency)}${periodSuffix(elapsed)}${performance.currentPriceCached ? " ⚠️" : ""}`;
  };
  const lines = buildSeparatedChangeLines(
    performances,
    (p) => p.change,
    (p) =>
      render(
        formatTickerName(
          p.ticker,
          tickerDecorations,
          tickerLabelPreferences,
          tickerLabelLinks,
          tickerEmojiMappings,
          formatTicker,
        ),
        p,
      ),
  );
  return [...lines,
    ...report.accountAdjustments.filter(item => Math.abs(item.amount) >= .005)
      .map(item => `${item.label}: ${formatCurrencyChange(item.amount, currency)}`),
    render("Total:", total, report.totalReturnPercentage),
    ...(report.accounts.some(account => account.fundingSource !== "bucket_cash") && report.currencyReturns.some(item => item.currency !== currency)
      ? [`Top-up return: ${report.currencyReturns.map(item => formatCurrencyChange(item.pnl, item.currency)).join(" / ")}`] : []),
    ...(report.returnUnavailableReason ? [`Percentage unavailable: ${userErrorMessage(new Error(report.returnUnavailableReason))}`] : []),
    ...(report.fxNote ? [report.fxNote] : [])].join("\n\n");
}

export async function buildIntegratedDailyPerformanceList({
  positions,
  numberOnly = false,
  request,
  currency = "USD",
  priceOverrides,
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatTicker,
}: BuildIntegratedTickerListArgs): Promise<string> {
  if (positions.length === 0) {
    return "";
  }

  const { performances, totals } = await buildIntegratedPositionReport({
    positions, request, currency, priceOverrides,
  }, true);
  const totalWarning = totals.dailyIncomplete || totals.dailyCached ? " ⚠️" : "";
  const totalChange = totals.dailyChange === null ? "?"
    : formatCurrencyChange(totals.dailyChange, currency);
  if (numberOnly) return buildNumberSummary(performances.map(item => item.position.ticker),
    `${totalChange}${totalWarning}`, tickerDecorations, tickerEmojiMappings);

  const lines = buildSeparatedChangeLines(
    performances,
    (performance) => performance.position.dailyPnl,
    (performance) => {
      const { position } = performance;
      const tickerName = formatTickerName(
        position.ticker,
        tickerDecorations,
        tickerLabelPreferences,
        tickerLabelLinks,
        tickerEmojiMappings,
        formatTicker,
      );
      if (position.dailyPnl === null) return `${tickerName} ? today ⚠️`;

      const percentage = formatMoneyChange(requireReportNumber(position.dailyPnlPercentage, `${position.ticker} daily percentage`), "%");
      return `${tickerName} ${percentage} ${
        formatCurrencyChange(position.dailyPnl, position.currency)
      } today${position.dailyPnlCached ? " ⚠️" : ""}`;
    },
  );

  const totalLine = totals.dailyChange === null ? `Total: ? today${totalWarning}` : `Total: ${
    formatMoneyChange(requireReportNumber(totals.dailyPercentageChange, "total daily percentage"), "%")
  } ${totalChange} today${totalWarning}`;

  return [...lines, totalLine].join("\n\n");
}

const currencyCodes = new Set([
  "AED",
  "AUD",
  "CAD",
  "CHF",
  "CNH",
  "CNY",
  "CZK",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "ILS",
  "JPY",
  "MXN",
  "NOK",
  "NZD",
  "PLN",
  "SEK",
  "SGD",
  "USD",
  "ZAR",
]);

function formatUtcDate(date: Date) {
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${day}.${month}`;
}

export function isCurrencyConversionOrder(
  order: { ticker: string; assetCategory?: string | null },
) {
  const assetCategory = order.assetCategory?.toUpperCase();
  if (assetCategory === "CASH" || assetCategory === "FOREX") {
    return true;
  }

  const [base, quote] = order.ticker.toUpperCase().split(/[./]/);
  return Boolean(
    base && quote && currencyCodes.has(base) && currencyCodes.has(quote),
  );
}

export function isDisplayableOrder(
  order: IntegrationOrder,
): order is IntegrationOrder & { price: number } {
  if (isCurrencyConversionOrder(order)) return false;
  requireReportNumber(order.price, `${order.ticker} execution price`);
  return true;
}

export function fxConversionOrders(orders: IntegrationOrder[]) {
  return orders.filter((order) => !isDisplayableOrder(order) || Boolean(order.walletImpact));
}

export function filterHistoryOrdersByBucket(
  orders: IntegrationOrder[],
  transactionBuckets: Map<string, string>,
  bucketName: string | null,
) {
  return orders.filter((order) => {
    if (order.quantity <= 0 || !isDisplayableOrder(order)) {
      return false;
    }

    return (
      (transactionBuckets.get(getOrderTransactionKey(order)) ?? null) ===
        bucketName
    );
  });
}

export function buildBucketedPortfolioPositions({
  orders,
  livePositions,
  transactionBuckets,
  bucketName,
}: BuildBucketedPortfolioPositionsArgs) {
  if (bucketName === null) {
    const bucketed = [...new Set(transactionBuckets.values())].flatMap((name) =>
      buildBucketedPortfolioPositions({
        orders,
        livePositions,
        transactionBuckets,
        bucketName: name,
      })
    );
    const allocations = new Map<
      string,
      { amount: number; cost: number | null }
    >();
    const liveKeys = new Set(
      livePositions.map((position) =>
        getPositionDisplayKey(position.ticker, position.currency)
      ),
    );
    for (const position of bucketed) {
      const key = getPositionDisplayKey(position.ticker, position.currency);
      if (!liveKeys.has(key)) {
        throw new HistoryMismatchError(`${position.ticker}: bucket ${position.amount}, broker 0 shares. Ask admin to check the history.`,
          `Bucket holding ${position.ticker} is absent from the live portfolio.`);
      }
      const allocation = allocations.get(key) ?? { amount: 0, cost: 0 };
      allocation.amount += position.amount;
      allocation.cost = allocation.cost === null || position.totalInput === null
        ? null
        : allocation.cost + position.totalInput;
      allocations.set(key, allocation);
    }

    // Holdings, quantities and book cost come from the broker. Purchase history
    // cannot reconstruct splits, ticker changes, transfers or truncated history.
    return getSortedIntegratedPositions(
      livePositions.flatMap((position) => {
        const allocation = allocations.get(
          getPositionDisplayKey(position.ticker, position.currency),
        );
        if (!allocation) return [position];
        const amount = position.amount - allocation.amount;
        if (amount < -FLOAT_EPSILON) {
          throw new HistoryMismatchError(`${position.ticker}: bucket ${allocation.amount}, broker ${position.amount} shares. Ask admin to check the history.`,
            `Bucket quantity for ${position.ticker} exceeds the live holding.`);
        }
        if (amount <= FLOAT_EPSILON) return [];
        const share = amount / position.amount;
        const totalInput =
          position.totalInput === null || allocation.cost === null
            ? null
            : position.totalInput - allocation.cost;
        const totalNow = isCfdAllocation(position)
          ? totalInput
          : position.totalNow === null
          ? null
          : position.totalNow * share;
        return [
          {
            ...position,
            amount,
            brokerValuations: undefined,
            averageUnitPrice: totalInput === null ? null : totalInput / amount,
            ...(isCfdAllocation(position)
              ? { currentPrice: totalInput === null ? null : totalInput / amount }
              : {}),
            totalInput,
            totalNow,
            unrealizedPnl: totalNow === null || totalInput === null
              ? null
              : totalNow - totalInput,
            dailyPnl: position.dailyPnl === null
              ? null
              : position.dailyPnl * share,
            dailyPnlBaseline: position.dailyPnlBaseline === null
              ? null
              : position.dailyPnlBaseline * share,
            dailyPnlTotalBaseline: position.dailyPnlTotalBaseline == null
              ? position.dailyPnlTotalBaseline
              : position.dailyPnlTotalBaseline * share,
          },
        ];
      }),
    );
  }

  type OpenLot = {
    integrationId: number;
    integrationKind: string;
    account: string;
    ticker: string;
    currency: string;
    quantity: number;
    price: number;
    date: Date;
    bucketName: string | null;
  };

  type PositionDraft = {
    integrationId: number;
    integrationKind: string;
    accounts: Set<string>;
    ticker: string;
    currency: string;
    amount: number;
    totalInput: number;
    openedAt: Date | null;
  };

  const livePositionsByKey = new Map<string, IntegrationPortfolioPosition>();
  for (const position of livePositions) {
    const key = getPositionDisplayKey(position.ticker, position.currency);
    if (!livePositionsByKey.has(key)) {
      livePositionsByKey.set(key, position);
    }
  }

  const lotsByKey = new Map<string, OpenLot[]>();
  const sortedOrders = [...orders]
    .filter(isDisplayableOrder)
    .sort((orderA, orderB) => orderA.date.getTime() - orderB.date.getTime());

  for (const order of sortedOrders) {
    const key = getBucketLotKey(order);
    const lots = lotsByKey.get(key) ?? [];

    if (order.quantity > 0) {
      lots.push({
        integrationId: order.integrationId,
        integrationKind: order.integrationKind,
        account: order.account,
        ticker: order.ticker,
        currency: order.currency,
        quantity: order.quantity,
        price: order.price,
        date: order.date,
        bucketName: transactionBuckets.get(getOrderTransactionKey(order)) ??
          null,
      });
      lotsByKey.set(key, lots);
      continue;
    }

    let remainingSellQuantity = Math.abs(order.quantity);
    while (remainingSellQuantity > FLOAT_EPSILON && lots.length > 0) {
      const lot = lots[0];
      const consumedQuantity = Math.min(lot.quantity, remainingSellQuantity);
      lot.quantity -= consumedQuantity;
      remainingSellQuantity -= consumedQuantity;
      if (lot.quantity <= FLOAT_EPSILON) {
        lots.shift();
      }
    }

    lotsByKey.set(key, lots);
  }

  const drafts = new Map<string, PositionDraft>();
  for (const lots of lotsByKey.values()) {
    for (const lot of lots) {
      if (lot.quantity <= FLOAT_EPSILON || lot.bucketName !== bucketName) {
        continue;
      }

      const key = getPositionDisplayKey(lot.ticker, lot.currency);
      const draft = drafts.get(key) ?? {
        integrationId: lot.integrationId,
        integrationKind: lot.integrationKind,
        accounts: new Set<string>(),
        ticker: lot.ticker,
        currency: lot.currency,
        amount: 0,
        totalInput: 0,
        openedAt: null,
      };

      if (lot.account) {
        draft.accounts.add(lot.account);
      }
      draft.amount += lot.quantity;
      draft.totalInput += lot.quantity * lot.price;
      draft.openedAt = draft.openedAt === null || lot.date < draft.openedAt
        ? lot.date
        : draft.openedAt;
      drafts.set(key, draft);
    }
  }

  const positions = [...drafts.entries()].flatMap(([key, draft]) => {
    if (draft.amount <= FLOAT_EPSILON) {
      return [];
    }

    const livePosition = livePositionsByKey.get(key);
    if (!livePosition) {
      throw new HistoryMismatchError(`${draft.ticker}: bucket ${draft.amount}, broker 0 shares. Ask admin to check the history.`,
        `Bucket holding ${draft.ticker} is absent from the live portfolio.`);
    }
    if (draft.amount > livePosition.amount + FLOAT_EPSILON) {
      throw new HistoryMismatchError(`${draft.ticker}: bucket ${draft.amount}, broker ${livePosition.amount} shares. Ask admin to check the history.`,
        `Bucket quantity for ${draft.ticker} exceeds the live holding.`);
    }

    const currentPrice = isCfdAllocation(livePosition)
      ? draft.totalInput / draft.amount
      : livePosition.currentPrice;
    const totalNow = currentPrice === null ? null : draft.amount * currentPrice;
    const liveAmount = Math.abs(livePosition?.amount ?? 0);
    const liveShare = liveAmount <= FLOAT_EPSILON
      ? null
      : draft.amount / liveAmount;
    const dailyPnl = liveShare === null ||
        livePosition?.dailyPnl === null ||
        livePosition?.dailyPnl === undefined
      ? null
      : livePosition.dailyPnl * liveShare;
    const dailyPnlBaseline = liveShare === null ||
        livePosition?.dailyPnlBaseline === null ||
        livePosition?.dailyPnlBaseline === undefined
      ? null
      : livePosition.dailyPnlBaseline * liveShare;

    return [
      {
        integrationId: draft.integrationId,
        integrationKind: draft.integrationKind,
        account: [...draft.accounts].join(", ") || livePosition?.account || "",
        ticker: draft.ticker,
        ...(livePosition.assetCategory !== undefined
          ? { assetCategory: livePosition.assetCategory }
          : {}),
        amount: draft.amount,
        ...(Math.abs(draft.amount - liveAmount) <= FLOAT_EPSILON && livePosition.brokerValuations
          ? { brokerValuations: livePosition.brokerValuations } : {}),
        averageUnitPrice: draft.totalInput / draft.amount,
        currentPrice,
        currentPriceSource: livePosition.currentPriceSource,
        currentPriceAsOf: livePosition.currentPriceAsOf,
        currentPriceCached: livePosition.currentPriceCached,
        ...(livePosition.dailyPnlCached ? { dailyPnlCached: true } : {}),
        currency: draft.currency,
        totalInput: draft.totalInput,
        totalNow,
        unrealizedPnl: totalNow === null ? null : totalNow - draft.totalInput,
        realizedPnl: null,
        dailyPnl,
        dailyPnlPercentage: dailyPnl === null ||
            dailyPnlBaseline === null ||
            dailyPnlBaseline === 0
          ? null
          : (dailyPnl / dailyPnlBaseline) * 100,
        dailyPnlBaseline,
        dailyPnlTotalBaseline:
          liveShare === null || livePosition?.dailyPnlTotalBaseline == null
            ? livePosition?.dailyPnlTotalBaseline
            : livePosition.dailyPnlTotalBaseline * liveShare,
        openedAt: draft.openedAt,
        ...(livePosition.historicalPriceMultiplier !== undefined ? { historicalPriceMultiplier: livePosition.historicalPriceMultiplier } : {}),
      },
    ];
  });

  return getSortedIntegratedPositions(positions);
}

function getOrderBuyFees(order: IntegrationOrder) {
  const orderCurrency = order.currency.trim().toUpperCase();
  if (order.commission !== undefined) {
    const fee = -order.commission.amount;
    const feeCurrency = order.commission.currency.trim().toUpperCase();
    return feeCurrency === orderCurrency
      ? { exact: true, sameCurrencyFee: fee, extraFees: [] as { currency: string; amount: number }[] }
      : { exact: true, sameCurrencyFee: 0, extraFees: [{ currency: feeCurrency, amount: fee }] };
  }
  if (order.walletImpact !== undefined) {
    let sameCurrencyFee = 0;
    const extraFees: { currency: string; amount: number }[] = [];
    for (const tax of order.walletImpact.taxes) {
      const fee = -tax.quantity;
      const feeCurrency = tax.currency.trim().toUpperCase();
      if (feeCurrency === orderCurrency) sameCurrencyFee += fee;
      else extraFees.push({ currency: feeCurrency, amount: fee });
    }
    return { exact: true, sameCurrencyFee, extraFees };
  }
  if (isCfdAllocation(order) || order.receipt === "gift") {
    return { exact: true, sameCurrencyFee: 0, extraFees: [] as { currency: string; amount: number }[] };
  }
  return { exact: false, sameCurrencyFee: 0, extraFees: [] as { currency: string; amount: number }[] };
}

export async function buildBoughtDailyPositions({
  orders,
  positions,
  transactionBuckets,
  bucketName,
  bought,
  filter = null,
  request,
  today = new Date(),
}: {
  orders: IntegrationOrder[];
  positions: IntegrationPortfolioPosition[];
  transactionBuckets: Map<string, string>;
  bucketName: string | null;
  bought: BoughtFilter;
  filter?: ReportFilter;
  request?: typeof fetch;
  today?: Date;
}): Promise<IntegrationPortfolioPosition[]> {
  type OpenBoughtLot = {
    integrationId: number;
    integrationKind: string;
    account: string;
    ticker: string;
    currency: string;
    assetCategory: string | null;
    quantity: number;
    originalQuantity: number;
    price: number;
    sameCurrencyFee: number;
    extraFees: { currency: string; amount: number }[];
    exactCost: boolean;
    date: Date;
    dayKey: string;
    transactionKey: string;
    bucketName: string | null;
    orderIndex: number;
  };

  const livePositionsByKey = new Map<string, IntegrationPortfolioPosition>();
  for (const position of positions) {
    const key = getPositionDisplayKey(position.ticker, position.currency);
    if (!livePositionsByKey.has(key)) livePositionsByKey.set(key, position);
  }

  const lotsByKey = new Map<string, OpenBoughtLot[]>();
  const indexedOrders = orders
    .map((order, orderIndex) => ({ order, orderIndex }))
    .filter((item): item is { order: IntegrationOrder & { price: number }; orderIndex: number } =>
      isDisplayableOrder(item.order)
    )
    .sort((a, b) => a.order.date.getTime() - b.order.date.getTime() || a.orderIndex - b.orderIndex);

  for (const { order, orderIndex } of indexedOrders) {
    const key = getBucketLotKey(order);
    const lots = lotsByKey.get(key) ?? [];
    if (order.quantity > 0) {
      const fees = getOrderBuyFees(order);
      const transactionKey = getOrderTransactionKey(order);
      lots.push({
        integrationId: order.integrationId,
        integrationKind: order.integrationKind,
        account: order.account,
        ticker: order.ticker,
        currency: order.currency,
        assetCategory: order.assetCategory,
        quantity: order.quantity,
        originalQuantity: order.quantity,
        price: order.price,
        sameCurrencyFee: fees.sameCurrencyFee,
        extraFees: fees.extraFees,
        exactCost: fees.exact,
        date: order.date,
        dayKey: order.date.toISOString().slice(0, 10),
        transactionKey,
        bucketName: transactionBuckets.get(transactionKey) ?? null,
        orderIndex,
      });
      lotsByKey.set(key, lots);
      continue;
    }

    let remainingSellQuantity = Math.abs(order.quantity);
    while (remainingSellQuantity > FLOAT_EPSILON && lots.length > 0) {
      const lot = lots[0];
      const consumedQuantity = Math.min(lot.quantity, remainingSellQuantity);
      lot.quantity -= consumedQuantity;
      remainingSellQuantity -= consumedQuantity;
      if (lot.quantity <= FLOAT_EPSILON) lots.shift();
    }
    lotsByKey.set(key, lots);
  }

  const matchesFilter = filter === "stocks" ? isStockPosition
    : filter === "options" ? isOptionPosition : () => true;
  const todayKey = today.toISOString().slice(0, 10);

  const openLots: OpenBoughtLot[] = [];
  const allTodayLotsByKey = new Map<string, OpenBoughtLot[]>();
  for (const lots of lotsByKey.values()) {
    for (const lot of lots) {
      if (lot.quantity <= FLOAT_EPSILON || lot.bucketName !== bucketName) continue;
      const displayKey = getPositionDisplayKey(lot.ticker, lot.currency);
      const livePosition = livePositionsByKey.get(displayKey);
      if (!livePosition) continue;
      if (lot.dayKey === todayKey) {
        const list = allTodayLotsByKey.get(displayKey) ?? [];
        list.push(lot);
        allTodayLotsByKey.set(displayKey, list);
      }
      if (!matchesFilter(livePosition)) continue;
      openLots.push(lot);
    }
  }

  // Convert cross-currency fees into each lot's instrument currency when needed.
  const feeRatesByTarget = new Map<string, Map<string, number>>();
  const feeCurrenciesByTarget = new Map<string, Set<string>>();
  for (const lots of [...allTodayLotsByKey.values(), openLots]) {
    for (const lot of lots) {
      if (!lot.extraFees.length) continue;
      const target = lot.currency.trim().toUpperCase();
      const set = feeCurrenciesByTarget.get(target) ?? new Set<string>();
      for (const fee of lot.extraFees) set.add(fee.currency);
      feeCurrenciesByTarget.set(target, set);
    }
  }
  for (const [target, currencies] of feeCurrenciesByTarget) {
    feeRatesByTarget.set(target, await fetchConversionRates([...currencies], target, request));
  }

  const lotCost = (lot: OpenBoughtLot) => {
    const fraction = lot.quantity / lot.originalQuantity;
    const rates = feeRatesByTarget.get(lot.currency.trim().toUpperCase());
    const extraFeeTotal = rates
      ? lot.extraFees.reduce((sum, fee) => sum + fee.amount * conversionFactor(fee.currency, rates), 0)
      : 0;
    return lot.quantity * lot.price + (lot.sameCurrencyFee + extraFeeTotal) * fraction;
  };

  type PurchaseGroup = {
    transactionKey: string;
    dayKey: string;
    latestTime: number;
    lastOrderIndex: number;
    lots: OpenBoughtLot[];
  };
  const purchaseGroups = new Map<string, PurchaseGroup>();
  for (const lot of openLots) {
    const group = purchaseGroups.get(lot.transactionKey) ?? {
      transactionKey: lot.transactionKey,
      dayKey: lot.dayKey,
      latestTime: lot.date.getTime(),
      lastOrderIndex: lot.orderIndex,
      lots: [],
    };
    group.latestTime = Math.max(group.latestTime, lot.date.getTime());
    group.lastOrderIndex = Math.max(group.lastOrderIndex, lot.orderIndex);
    group.lots.push(lot);
    purchaseGroups.set(lot.transactionKey, group);
  }

  const selectedGroups = bought.mode === "today"
    ? [...purchaseGroups.values()].filter((group) => group.dayKey === todayKey)
    : [...purchaseGroups.values()]
      .sort((a, b) =>
        b.dayKey.localeCompare(a.dayKey) ||
        b.latestTime - a.latestTime ||
        b.lastOrderIndex - a.lastOrderIndex
      )
      .slice(0, bought.count);

  if (selectedGroups.length === 0) return [];

  const todaySummaryByKey = new Map<string, { amount: number; cost: number }>();
  for (const [displayKey, lots] of allTodayLotsByKey) {
    todaySummaryByKey.set(displayKey, {
      amount: lots.reduce((sum, lot) => sum + lot.quantity, 0),
      cost: lots.reduce((sum, lot) => sum + lotCost(lot), 0),
    });
  }

  type AggregatedBoughtPosition = {
    livePosition: IntegrationPortfolioPosition;
    accounts: Set<string>;
    amount: number;
    totalInput: number;
    totalNow: number | null;
    dailyPnl: number | null;
    dailyPnlBaseline: number | null;
    dailyPnlTotalBaseline: number | null;
    dailyPnlCached: boolean;
    openedAt: Date | null;
  };
  const aggregated = new Map<string, AggregatedBoughtPosition>();

  for (const group of selectedGroups) {
    for (const lot of group.lots) {
      const displayKey = getPositionDisplayKey(lot.ticker, lot.currency);
      const livePosition = livePositionsByKey.get(displayKey)!;
      const liveAmount = Math.abs(livePosition.amount);
      const cost = lotCost(lot);
      const now = livePosition.currentPrice === null ? null : lot.quantity * livePosition.currentPrice;

      let lotDailyPnl: number | null = null;
      let lotDailyBaseline: number | null = null;
      let lotDailyTotalBaseline: number | null = null;
      let lotDailyCached = false;

      if (lot.dayKey === todayKey) {
        lotDailyPnl = now === null ? null : now - cost;
        lotDailyBaseline = cost;
        lotDailyTotalBaseline = cost;
        lotDailyCached = !lot.exactCost || Boolean(livePosition.currentPriceCached);
      } else if (livePosition.dailyPnl !== null && liveAmount > FLOAT_EPSILON) {
        const todaySummary = todaySummaryByKey.get(displayKey);
        const todayAmount = todaySummary?.amount ?? 0;
        const oldAmount = liveAmount - todayAmount;
        if (
          todayAmount > FLOAT_EPSILON &&
          oldAmount > FLOAT_EPSILON &&
          livePosition.currentPrice !== null &&
          (livePosition.integrationKind === "ibkr" || livePosition.integrationKind === "f24")
        ) {
          const todayPnl = todayAmount * livePosition.currentPrice - todaySummary!.cost;
          const oldDailyPnl = livePosition.dailyPnl - todayPnl;
          const oldBaseline = livePosition.dailyPnlBaseline === null
            ? null
            : livePosition.dailyPnlBaseline - todaySummary!.cost;
          const share = lot.quantity / oldAmount;
          lotDailyPnl = oldDailyPnl * share;
          lotDailyBaseline = oldBaseline === null ? null : oldBaseline * share;
          lotDailyTotalBaseline = livePosition.dailyPnlTotalBaseline == null
            ? lotDailyBaseline
            : livePosition.dailyPnlTotalBaseline * (lot.quantity / liveAmount);
        } else {
          const share = lot.quantity / liveAmount;
          lotDailyPnl = livePosition.dailyPnl * share;
          lotDailyBaseline = livePosition.dailyPnlBaseline === null
            ? null
            : livePosition.dailyPnlBaseline * share;
          lotDailyTotalBaseline = livePosition.dailyPnlTotalBaseline == null
            ? lotDailyBaseline
            : livePosition.dailyPnlTotalBaseline * share;
        }
        lotDailyCached = Boolean(livePosition.dailyPnlCached);
      }

      const current = aggregated.get(displayKey);
      if (!current) {
        aggregated.set(displayKey, {
          livePosition,
          accounts: new Set(lot.account ? [lot.account] : []),
          amount: lot.quantity,
          totalInput: cost,
          totalNow: now,
          dailyPnl: lotDailyPnl,
          dailyPnlBaseline: lotDailyBaseline,
          dailyPnlTotalBaseline: lotDailyTotalBaseline,
          dailyPnlCached: lotDailyCached,
          openedAt: lot.date,
        });
      } else {
        if (lot.account) current.accounts.add(lot.account);
        current.amount += lot.quantity;
        current.totalInput += cost;
        current.totalNow = current.totalNow === null || now === null ? null : current.totalNow + now;
        current.dailyPnl = current.dailyPnl === null || lotDailyPnl === null ? null : current.dailyPnl + lotDailyPnl;
        current.dailyPnlBaseline = current.dailyPnlBaseline === null || lotDailyBaseline === null
          ? null
          : current.dailyPnlBaseline + lotDailyBaseline;
        current.dailyPnlTotalBaseline = current.dailyPnlTotalBaseline === null || lotDailyTotalBaseline === null
          ? null
          : current.dailyPnlTotalBaseline + lotDailyTotalBaseline;
        current.dailyPnlCached = current.dailyPnlCached || lotDailyCached;
        if (current.openedAt === null || lot.date < current.openedAt) current.openedAt = lot.date;
      }
    }
  }

  const result: IntegrationPortfolioPosition[] = [...aggregated.values()].map((item) => {
    const { livePosition } = item;
    const dailyPnlPercentage = item.dailyPnl === null || item.dailyPnlBaseline === null
      ? null
      : Math.abs(item.dailyPnlBaseline) <= FLOAT_EPSILON
      ? (Math.abs(item.dailyPnl) <= FLOAT_EPSILON ? 0 : null)
      : (item.dailyPnl / item.dailyPnlBaseline) * 100;
    const dailyPnl = dailyPnlPercentage === null ? null : item.dailyPnl;
    return {
      ...livePosition,
      account: [...item.accounts].join(", ") || livePosition.account,
      amount: item.amount,
      averageUnitPrice: item.amount > 0 ? item.totalInput / item.amount : null,
      totalInput: item.totalInput,
      totalNow: item.totalNow,
      unrealizedPnl: item.totalNow === null ? null : item.totalNow - item.totalInput,
      realizedPnl: null,
      dailyPnl,
      dailyPnlPercentage,
      dailyPnlBaseline: dailyPnl === null ? null : item.dailyPnlBaseline,
      dailyPnlTotalBaseline: dailyPnl === null ? null : item.dailyPnlTotalBaseline,
      ...(item.dailyPnlCached ? { dailyPnlCached: true } : { dailyPnlCached: undefined }),
      openedAt: item.openedAt,
    };
  });

  return getSortedIntegratedPositions(result);
}

export function buildIntegratedHistoryGroups(orders: IntegrationOrder[]) {
  const grouped = new Map<string, IntegratedHistoryGroup>();

  for (const order of orders) {
    if (order.quantity <= 0 || !isDisplayableOrder(order)) {
      continue;
    }

    const key = getOrderTransactionKey(order);
    const group = grouped.get(key) ?? {
      transactionKey: key,
      date: order.date,
      ticker: order.ticker,
      currency: order.currency,
      quantity: 0,
      total: 0,
    };
    const fees = getOrderBuyFees(order);
    group.quantity += order.quantity;
    group.total += order.quantity * order.price + fees.sameCurrencyFee;
    if (fees.extraFees.length) {
      group.fees = [...(group.fees ?? []), ...fees.extraFees];
    }
    if (!fees.exact) {
      group.approximate = true;
    }
    grouped.set(key, group);
  }

  return [...grouped.values()].sort(
    (groupA, groupB) =>
      groupA.date.getTime() - groupB.date.getTime() ||
      groupA.ticker.localeCompare(groupB.ticker),
  );
}

export async function buildIntegratedHistoryReport({
  orders,
  request,
  currency = "USD",
}: BuildIntegratedHistoryArgs) {
  const sorted = buildIntegratedHistoryGroups(orders);
  const rates = await fetchConversionRates(
    [
      ...sorted.map((g) => g.currency),
      ...sorted.flatMap((g) => g.fees?.map((fee) => fee.currency) ?? []),
    ],
    currency,
    request,
  );
  const groups = sorted.map((original) => ({
    ...original,
    currency,
    total: original.total * conversionFactor(original.currency, rates) +
      (original.fees ?? []).reduce(
        (sum, fee) => sum + fee.amount * conversionFactor(fee.currency, rates),
        0,
      ),
  }));
  return { sorted, groups };
}

export async function buildIntegratedHistory(
  args: BuildIntegratedHistoryArgs,
): Promise<string> {
  const history = await buildIntegratedHistorySections(args);
  if (!history) return "";
  const yearBlocks = history.sections.map(({ header, lines }) =>
    `${header}\n${lines.map(({ text }) => text).join("\n")}`
  );
  return `${yearBlocks.join("\n\n")}\n\n${history.total}`;
}

// Structured history lines keep their 1-based display index, which matches
// buildIntegratedHistoryGroups order, so callers can attach per-line controls.
export async function buildIntegratedHistorySections({
  orders,
  request,
  currency = "USD",
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
  formatLineSuffix,
}: BuildIntegratedHistoryArgs) {
  const { sorted, groups } = await buildIntegratedHistoryReport({ orders, request, currency });
  if (sorted.length === 0) return null;
  const grouped = new Map<number, { index: number; text: string }[]>();
  const yearTotals = new Map<number, { total: number; currency: string; approximate: boolean }>();
  let totalSpent = 0;
  let totalCurrency = currency;
  let totalApproximate = false;

  for (const [index, original] of sorted.entries()) {
    const group = groups[index];
    const year = group.date.getUTCFullYear();
    const lines = grouped.get(year) ?? [];
    const averagePrice = group.total / group.quantity;
    const tickerName = formatDecoratedTicker(
      group.ticker,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
    );
    const line = `${formatUtcDate(group.date)} ${tickerName} ${
      group.quantity.toFixed(
        4,
      )
    } x ${formatMoney(averagePrice, group.currency)} (${
      formatWholeMoney(
        group.total,
        group.currency,
      )
    })${group.approximate ? " ⚠️" : ""}`;
    const lineSuffix = formatLineSuffix?.(original, index + 1);
    lines.push({
      index: index + 1,
      text: lineSuffix && lineSuffix.length > 0 ? `${line} ${lineSuffix}` : line,
    });
    grouped.set(year, lines);

    const yearTotal = yearTotals.get(year) ?? {
      total: 0,
      currency: group.currency,
      approximate: false,
    };
    yearTotal.total += group.total;
    yearTotal.approximate = yearTotal.approximate || Boolean(group.approximate);
    yearTotals.set(year, yearTotal);
    totalSpent += group.total;
    totalCurrency = group.currency;
    totalApproximate = totalApproximate || Boolean(group.approximate);
  }

  const sections = [...grouped.entries()].map(([year, lines]) => {
    const yearTotal = yearTotals.get(year);
    const header = yearTotal
      ? `${year} - ${formatWholeMoney(yearTotal.total, yearTotal.currency)}${yearTotal.approximate ? " ⚠️" : ""}`
      : String(year);
    return { header, lines };
  });

  return {
    sections,
    total: `Total ${formatWholeMoney(totalSpent, totalCurrency)}${totalApproximate ? " ⚠️" : ""}`,
  };
}

export function parsePriceOverrides(
  input: string,
): Record<string, number> | null {
  const pairs = input.split(" ");
  const overrides: Record<string, number> = {};
  for (const pair of pairs) {
    const [ticker, priceStr] = pair.split("=");
    const price = Number(priceStr);
    if (!ticker || !priceStr || Number.isNaN(price)) {
      return null;
    }
    overrides[ticker.trim().toUpperCase()] = price;
  }
  return overrides;
}
