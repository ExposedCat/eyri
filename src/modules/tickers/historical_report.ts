import type { IntegrationAccountPerformance, IntegrationOrder, IntegrationPortfolioPosition } from "../integrations/types.ts";
import { dayAfter, type PriceHistory } from "../market_data/history.ts";
import { historicalQuoteMultiplier } from "../market_data/options.ts";
import { historicalUsdFactor } from "../../utils/exchange_rates.ts";
import { fxConversionOrders, getOrderTransactionKey, isDisplayableOrder } from "./portfolio.ts";
import { isCfdAllocation } from "./cfd_history.ts";
import type { ReportKind } from "./performance_command.ts";
import { accountFunding } from "./account_return.ts";
import {
  accountFxInputs,
  accountTopups,
  createDailyFundingTracker,
  createDailyFxTracker,
  separateWalletFxIntegrationIds,
  walletTradeFeeInInstrumentCurrency,
} from "./account_fx.ts";
import { userErrorMessage, UserFacingError } from "../../utils/user_error.ts";
import type { ChartPoint } from "./chart_points.ts";
import { HistoryMismatchError } from "./history_reconciliation.ts";

export type HistoricalReportArgs = {
  positions: IntegrationPortfolioPosition[];
  orders: IntegrationOrder[];
  transactionBuckets: Map<string, string>;
  bucketName: string | null;
  accountPerformances?: IntegrationAccountPerformance[];
  now?: Date;
  ignoreFx?: boolean;
  separateFxIntegrationIds?: ReadonlySet<number>;
  notes?: string[];
};
type Cash = Map<string, number>;
const add = (cash: Cash, currency: string, amount: number) => cash.set(currency, (cash.get(currency) ?? 0) + amount);
const dateOf = (date: Date) => date.toISOString().slice(0, 10);
const key = (item: { ticker: string; currency: string }) => JSON.stringify([item.ticker.trim().toUpperCase(), item.currency.trim().toUpperCase()]);
const lotKey = (order: IntegrationOrder) => JSON.stringify([order.integrationId, key(order)]);

export function executionCash(order: IntegrationOrder): { currency: string; amount: number }[] {
  if (order.price === null || !Number.isFinite(order.price)) throw new Error(`Missing execution cash price for ${order.ticker}`);
  const result: { currency: string; amount: number }[] = [];
  if (!isDisplayableOrder(order)) {
    const [base, quote] = order.ticker.toUpperCase().split(/[./]/);
    if (!/^[A-Z]{3}[./][A-Z]{3}$/.test(order.ticker.toUpperCase())) throw new Error(`Unsupported currency conversion ${order.ticker}`);
    if (order.price <= 0 || !Number.isFinite(order.quantity)) throw new Error(`Invalid FX execution rate for ${order.ticker}`);
    result.push({ currency: base, amount: order.quantity }, { currency: quote, amount: -order.quantity * order.price });
  } else if (order.walletImpact) {
    result.push({ currency: order.walletImpact.currency, amount: (order.quantity > 0 ? -1 : 1) * order.walletImpact.netValue });
  } else result.push({ currency: order.currency, amount: -order.quantity * order.price });
  if (order.commission) result.push({ currency: order.commission.currency, amount: order.commission.amount });
  return result;
}

export function buildHistoricalReportSeries(
  args: HistoricalReportArgs,
  histories: Map<string, PriceHistory>,
  currentRates: ReadonlyMap<string, number>,
  historicalRates: ReadonlyMap<string, { date: string; factor: number }[]>,
  kind: Exclude<ReportKind, "dpnl">,
) {
  const accounts = args.accountPerformances ?? [];
  const note = (message: string) => { if (args.notes && !args.notes.includes(message)) args.notes.push(message); };
  let ignoreFx = args.ignoreFx ?? false;
  const brokerAccounts = accounts.filter(account => account.fundingSource !== "bucket_cash");
  const fundingAccounts = args.ignoreFx ? accounts.map(account => ({ ...account, cashHistory: undefined })) : accounts;
  const missingFundingDates = kind === "alltime" && accounts.some(account => !account.fundingHistory);
  if (missingFundingDates) { ignoreFx = true; note("Currency P/L excluded; deposit dates missing. Earlier percentages are gaps."); }
  if (kind === "alltime") for (const account of brokerAccounts) {
    // Gateway executions arrive before their completed Flex statement and may
    // not have fees yet. Only require fees in the completed ledger we validate;
    // recent points are provisional and the endpoint uses the live snapshot.
    if (!account.cashHistoryIncludesTrades && args.orders.some(order => order.integrationId === account.integrationId &&
      order.integrationKind === "ibkr" && !order.commission && isDisplayableOrder(order) &&
      dateOf(order.date) <= dateOf(account.historyThrough))) {
      throw new Error("IBKR historical cash requires Commission in the Flex trade query. Include commission amounts and refresh the trade history.");
    }
  }
  const orders = [...args.orders].sort((a, b) => +a.date - +b.date);
  const selected = (order: IntegrationOrder) => (args.transactionBuckets.get(getOrderTransactionKey(order)) ?? null) === args.bucketName;
  const purchases = orders.filter(isDisplayableOrder).filter(order => order.quantity > 0 && selected(order));
  const selectedInstruments = new Set(purchases.map(order => JSON.stringify([order.integrationId, key(order)])));
  let fundingReason: string | null;
  try { fundingReason = accountFunding(fundingAccounts, new Set([...purchases, ...args.positions].map(item => item.integrationId)), currentRates).reason; }
  catch (error) {
    if (!(error instanceof Error) || !/Currency conversion unavailable/.test(error.message)) throw error;
    fundingReason = "Funding conversion is missing.";
  }
  if (missingFundingDates) fundingReason = "Deposit dates are missing.";
  const fxOrders = fxConversionOrders(orders);
  let fxInputs: ReturnType<typeof accountFxInputs> = [];
  if (kind === "alltime" && !ignoreFx) try { fxInputs = accountFxInputs(accounts, fxOrders); }
  catch (error) { ignoreFx = true; note(`Currency P/L excluded: ${userErrorMessage(error)}`); }
  const nativeFxIds = kind === "alltime"
    ? new Set([
      ...(ignoreFx ? [] : separateWalletFxIntegrationIds(accounts, orders, fxInputs)),
      ...(args.separateFxIntegrationIds ?? []),
    ])
    : new Set<number>();
  const fxCurrencies = new Set([...accounts.map(account => account.currency),
    ...accountTopups(fundingAccounts).map(topup => topup.currency),
    ...fxInputs.flatMap(input =>
      [...input.funding, ...input.conversions].map(event => event.currency)),
    ...(ignoreFx ? [] : fxOrders.flatMap(order => !isDisplayableOrder(order)
      ? order.ticker.split(/[./]/).filter(currency => /^[A-Z]{3}$/.test(currency)) : []))]);
  const dates = [...purchases.map(order => dateOf(order.date)),
    ...(kind === "alltime" ? accounts.flatMap(account => [
      ...(account.fundingHistory?.map(flow => flow.date) ?? []), ...(account.cashHistory?.map(flow => flow.date) ?? []),
    ]) : [])].sort();
  if (!dates.length) throw new Error("No dated portfolio history to chart.");
  const first = dayAfter(dates[0], -1), last = dateOf(args.now ?? new Date());
  const rateCursors = new Map<string, number>();
  const factor = (currency: string, date: string) => {
    if (currency === "USD") return 1;
    if (!args.ignoreFx) {
      const rows = historicalRates.get(currency);
      if (rows?.length) {
        let cursor = rateCursors.get(currency) ?? 0;
        if (rows[cursor].date > date) cursor = 0;
        while (cursor + 1 < rows.length && rows[cursor + 1].date <= date) cursor++;
        rateCursors.set(currency, cursor);
        const row = rows[cursor];
        if (row.date <= date && (row.date === date || Date.parse(date) - Date.parse(row.date) <= 7 * 86_400_000)) {
          return row.factor;
        }
      }
      try { return historicalUsdFactor(historicalRates, currency, date); }
      catch { /* Use a known conversion rate, never assume currencies are equal. */ }
    }
    const known = currentRates.get(currency);
    if (known !== undefined && Number.isFinite(known) && known > 0) return known;
    throw new UserFacingError(`${currency} conversion rate is missing. Affected dates are gaps.`, { code: "chart_rate" });
  };
  const dailyFxPnl = kind === "alltime" ? createDailyFxTracker(accounts, fxOrders) : null;
  const dailyFunding = kind === "alltime" ? createDailyFundingTracker(fundingAccounts) : null;
  const value = (cash: Cash, date: string) => [...cash].reduce((sum, [currency, amount]) =>
    sum + (amount === 0 ? 0 : amount * factor(currency, date)), 0);
  type Lot = {
    instrument: string;
    integrationId: number;
    quantity: number;
    unitCost: number;
    nativeUnitCost: number;
    hasWallet: boolean;
    currency: string;
    selected: boolean;
    multiplier: number;
    atCost: boolean;
  };
  const lots = new Map<string, Lot[]>(), prices = new Map<string, number>();
  const historyEntries = [...histories.entries()].map(([instrument, history]) => ({
    instrument,
    history,
    barIndex: 0,
    splitIndex: 0,
  }));
  type OpenHolding = {
    instrument: string;
    history: PriceHistory | undefined;
    quantity: number;
    multiplier: number;
    atCost: boolean;
    costByCurrency: Map<string, number>;
  };
  let openHoldingsDirty = false;
  let openHoldings: OpenHolding[] = [];
  const rebuildOpenHoldings = () => {
    const grouped = new Map<string, OpenHolding>();
    for (const list of lots.values()) {
      for (const lot of list) {
        if (!lot.selected || lot.quantity < 1e-7) continue;
        const groupKey = `${lot.instrument}\0${lot.multiplier}\0${lot.atCost ? 1 : 0}`;
        let holding = grouped.get(groupKey);
        if (!holding) {
          holding = {
            instrument: lot.instrument,
            history: histories.get(lot.instrument),
            quantity: 0,
            multiplier: lot.multiplier,
            atCost: lot.atCost,
            costByCurrency: new Map(),
          };
          grouped.set(groupKey, holding);
        }
        holding.quantity += lot.quantity;
        holding.costByCurrency.set(
          lot.currency,
          (holding.costByCurrency.get(lot.currency) ?? 0) + lot.quantity * lot.unitCost,
        );
      }
    }
    openHoldings = [...grouped.values()];
    openHoldingsDirty = false;
  };
  const realized = new Map<string, number>();
  const points: ChartPoint[] = [];
  let orderIndex = 0;
  const replayStart = [first, ...orders.map(order => dateOf(order.date))].sort()[0];
  for (let date = replayStart; date <= last; date = dayAfter(date)) {
    for (const entry of historyEntries) {
      const { instrument, history } = entry;
      while (entry.barIndex < history.bars.length && history.bars[entry.barIndex].date <= date) {
        prices.set(instrument, history.bars[entry.barIndex++].close);
      }
      while (entry.splitIndex < history.splits.length && history.splits[entry.splitIndex].date <= date) {
        const split = history.splits[entry.splitIndex++];
        for (const list of lots.values()) for (const lot of list) if (lot.instrument === instrument) {
          lot.quantity *= split.ratio; lot.unitCost /= split.ratio; lot.nativeUnitCost /= split.ratio;
          if (lot.selected) openHoldingsDirty = true;
        }
      }
    }
    while (orderIndex < orders.length && dateOf(orders[orderIndex].date) <= date) {
      const order = orders[orderIndex++];
      if (!isDisplayableOrder(order)) continue;
      if (!selectedInstruments.has(JSON.stringify([order.integrationId, key(order)]))) continue;
      const instrument = key(order), id = lotKey(order), list = lots.get(id) ?? [];
      if (order.quantity > 0) {
        const included = selected(order);
        const separateWalletFx = Boolean(order.walletImpact && nativeFxIds.has(order.integrationId));
        let fee = 0;
        try {
          fee = order.walletImpact
            ? walletTradeFeeInInstrumentCurrency(order)
            : order.commission ? order.commission.currency === order.currency ? order.commission.amount
            : order.commission.amount * factor(order.commission.currency, date) / factor(order.currency, date) : 0;
        }
        catch (error) {
          if (!(error instanceof UserFacingError) || error.code !== "chart_rate") throw error;
          note("Foreign-currency fees excluded: conversion rate missing.");
        }
        const wallet = separateWalletFx ? undefined : order.walletImpact;
        const nativeUnitCost = order.price - fee / order.quantity;
        list.push({ instrument, integrationId: order.integrationId, quantity: order.quantity,
          unitCost: wallet ? wallet.netValue / order.quantity : nativeUnitCost,
          nativeUnitCost,
          hasWallet: Boolean(wallet),
          currency: wallet?.currency ?? order.currency, selected: included,
          multiplier: historicalQuoteMultiplier(args.positions.find(position => key(position) === instrument) ?? order), atCost: isCfdAllocation(order) });
        if (included) openHoldingsDirty = true;
      } else {
        let left = -order.quantity;
        const separateWalletFx = Boolean(order.walletImpact && nativeFxIds.has(order.integrationId));
        const sellFee = separateWalletFx
          ? walletTradeFeeInInstrumentCurrency(order)
          : order.commission?.currency === order.currency ? order.commission.amount : 0;
        while (left > 1e-7 && list.length) {
          const lot = list[0], quantity = Math.min(left, lot.quantity), fraction = quantity / -order.quantity;
          if (lot.selected) {
            openHoldingsDirty = true;
            const wallet = separateWalletFx ? undefined : order.walletImpact;
            if (wallet) {
              const proceeds = wallet.netValue * fraction;
              const cost = lot.hasWallet
                ? lot.currency === wallet.currency
                  ? quantity * lot.unitCost
                  : (quantity * lot.nativeUnitCost) / wallet.fxRate
                : wallet.realisedProfitLoss !== undefined
                ? proceeds - wallet.realisedProfitLoss * fraction
                : (quantity * lot.nativeUnitCost) / wallet.fxRate;
              add(realized, wallet.currency, proceeds - cost);
            } else {
              const proceeds = quantity * order.price + sellFee * fraction;
              add(realized, lot.currency, proceeds - quantity * lot.unitCost);
            }
          }
          lot.quantity -= quantity; left -= quantity;
          if (lot.quantity < 1e-7) list.shift();
        }
        if (left > 1e-7) throw new HistoryMismatchError(
          `${order.ticker}: sold ${-order.quantity}; earlier buys cover ${-order.quantity - left}. Refresh trade history.`,
          `Purchase history missing for sale of ${order.ticker}`);
      }
      lots.set(id, list);
    }
    if (date < first) continue;
    if (openHoldingsDirty) rebuildOpenHoldings();
    try {
    let openValue = 0, openCost = 0;
    for (const holding of openHoldings) {
      const history = holding.history, close = prices.get(holding.instrument);
      let cost = 0;
      for (const [currency, nativeCost] of holding.costByCurrency) {
        cost += nativeCost * factor(currency, date);
      }
      if (!holding.atCost && (close === undefined || !history || history.missing?.some(range => range.start <= date && date < range.end))) throw new UserFacingError(
        `${JSON.parse(holding.instrument)[0]} prices missing; affected dates are gaps.`, { code: "chart_price" });
      const marked = holding.atCost ? cost : holding.quantity * close! * holding.multiplier * factor(history!.currency, date);
      openValue += marked; openCost += cost;
    }
    let gain: number, percentage: number | null;
    let extra: { fx: number | null; capital: number | null } | null = null;
    if (kind === "perf") {
      gain = openValue - openCost; percentage = openCost ? gain / openCost * 100 : 0;
    } else if (kind === "alltime") {
      const dayRates = new Map<string, number>();
      for (const currency of fxCurrencies) try { dayRates.set(currency, factor(currency, date)); }
      catch { ignoreFx = true; note("Currency P/L excluded: conversion rate missing."); }
      let fxPnl = 0;
      if (!ignoreFx && dailyFxPnl) try { fxPnl = dailyFxPnl(date, dayRates); }
      catch { ignoreFx = true; note("Currency P/L excluded: FX data could not be read."); }
      gain = openValue - openCost + value(realized, date) + fxPnl;
      let deposits = 0;
      if (dailyFunding) try {
        deposits = dailyFunding(date, (currency) => dayRates.get(currency) ?? factor(currency, date)).contributedCapital ?? 0;
      } catch (error) {
        if (!(error instanceof Error) || !/Currency conversion unavailable/.test(error.message)) throw error;
      }
      percentage = fundingReason ? null : deposits > 0 ? gain / deposits * 100 : gain === 0 ? 0 : null;
      extra = { fx: ignoreFx ? null : fxPnl, capital: fundingReason ? null : deposits };
    } else {
      gain = openValue;
      percentage = null;
    }
    points.push({ date, gain, percentage, ...extra });
    } catch (error) {
      if (!(error instanceof UserFacingError) || !["chart_price", "chart_rate"].includes(error.code)) throw error;
      note(error.userMessage);
      points.push({ date, gain: null, percentage: null });
    }
  }
  const held = new Map<string, number>();
  for (const list of lots.values()) for (const lot of list) if (lot.selected) held.set(lot.instrument, (held.get(lot.instrument) ?? 0) + lot.quantity);
  const live = new Map<string, number>();
  for (const position of args.positions) live.set(key(position), (live.get(key(position)) ?? 0) + position.amount);
  for (const instrument of new Set([...held.keys(), ...live.keys()])) {
    if (Math.abs((held.get(instrument) ?? 0) - (live.get(instrument) ?? 0)) > 1e-6 * Math.max(1, live.get(instrument) ?? 0)) {
      throw new HistoryMismatchError(`${JSON.parse(instrument)[0]}: history ${held.get(instrument) ?? 0}, broker ${live.get(instrument) ?? 0} shares after refresh. Ask admin to check the missing trade or split.`,
        `Historical quantity does not reconcile for ${JSON.parse(instrument)[0]}`);
    }
  }
  return points;
}
