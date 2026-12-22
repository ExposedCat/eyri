import type { IntegrationAccountPerformance, IntegrationOrder } from "../integrations/types.ts";
import { conversionFactor } from "../integrations/usd.ts";
import { requireReportNumber } from "../../utils/report_value.ts";

const fundingTypes = new Set([
  "deposits/withdrawals", "deposits & withdrawals", "deposit", "withdrawal",
  "bank", "card", "cash", "intercompany", "internal_holding", "digital_assets",
]);

type FxAccount = Pick<IntegrationAccountPerformance, "integrationId" | "currency" | "fundingSource" |
  "cashHistory" | "cashHistoryIncludesTrades" | "fundingHistory" | "deposits" | "withdrawals">;
type Topup = { currency: string; deposits: number; withdrawals: number; source: "top_up" | "bucket" | "unknown" };

function nativeFunding(account: FxAccount) {
  return account.cashHistory?.filter(event => event.kind === "funding" ||
    !event.kind && fundingTypes.has(event.type.toLowerCase()));
}

export function nativeFundingFlows(account: FxAccount) {
  const funding = nativeFunding(account);
  const verified = account.fundingHistory?.filter(flow => !flow.allocation && !flow.provisional);
  const matched = funding && verified && funding.length === verified.length &&
    funding.every((event, index) => event.date === verified[index].date && Math.sign(event.amount) === Math.sign(verified[index].amount));
  let index = 0;
  return (account.fundingHistory ?? []).map(flow => {
    const event = !flow.allocation && !flow.provisional && matched ? funding[index++] : undefined;
    return { ...flow, nativeCurrency: event?.currency ?? account.currency, nativeAmount: event?.amount ?? flow.amount };
  });
}

// The parsers append native funding events and account-base funding flows in
// the same order. Pair them only when dates/signs agree; old or incomplete
// snapshots retain their existing account-currency denominator.
export function accountTopups(accounts: FxAccount[]) {
  return accounts.flatMap<Topup>(account => {
    const funding = nativeFunding(account);
    const flows = account.fundingHistory?.filter(flow => !flow.allocation && !flow.provisional);
    const allocations = (account.fundingHistory ?? []).filter(flow => flow.allocation)
      .reduce((sum, flow) => sum + flow.amount, 0);
    if (account.fundingSource === "bucket_cash" || !funding || !flows || funding.length !== flows.length ||
      funding.some((event, index) => event.date !== flows[index].date || Math.sign(event.amount) !== Math.sign(flows[index].amount))) {
      return [{ currency: account.currency, deposits: account.deposits, withdrawals: account.withdrawals,
        source: account.fundingSource === "bucket_cash" ? "bucket" as const : "unknown" as const }];
    }
    const gross = flows.reduce((sum, flow) => sum + Math.max(0, flow.amount), 0);
    const withdrawn = flows.reduce((sum, flow) => sum + Math.max(0, -flow.amount), 0);
    const pendingDeposits = (account.fundingHistory ?? []).filter(flow => flow.provisional)
      .reduce((sum, flow) => sum + Math.max(0, flow.amount), 0);
    const pendingWithdrawals = (account.fundingHistory ?? []).filter(flow => flow.provisional)
      .reduce((sum, flow) => sum + Math.max(0, -flow.amount), 0);
    const removed = Math.max(0, -allocations);
    if (Math.abs(gross + allocations - (account.deposits - pendingDeposits)) > .02 ||
      Math.abs(withdrawn - (account.withdrawals - pendingWithdrawals)) > .02 ||
      gross + .02 < removed || funding.every(event => event.currency === account.currency) &&
      Math.abs(funding.reduce((sum, event) => sum + event.amount, 0) -
        flows.reduce((sum, flow) => sum + flow.amount, 0)) > .02) {
      return [{ currency: account.currency, deposits: account.deposits, withdrawals: account.withdrawals, source: "unknown" as const }];
    }
    const share = gross ? Math.max(0, (gross - removed) / gross) : 1;
    return funding.map(event => ({ currency: event.currency,
      deposits: Math.max(0, event.amount) * share, withdrawals: Math.max(0, -event.amount), source: "top_up" as const }));
  });
}

export function proportionalCurrencyReturns(
  topups: ReturnType<typeof accountTopups>, pnl: number, rates: ReadonlyMap<string, number>,
) {
  if (topups.some(topup => topup.source === "unknown")) return [];
  const currencies = new Map<string, { currency: string; deposits: number; withdrawals: number; weight: number }>();
  for (const topup of topups) {
    const item = currencies.get(topup.currency) ?? { currency: topup.currency, deposits: 0, withdrawals: 0, weight: 0 };
    item.deposits += topup.deposits;
    item.withdrawals += topup.withdrawals;
    item.weight += topup.deposits * conversionFactor(topup.currency, rates);
    currencies.set(item.currency, item);
  }
  const items = [...currencies.values()];
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) return [];
  // This is a hypothetical liquidation model, built from invested capital and
  // performance. Account NAV and live cash are deliberately not inputs.
  // Current-rate weights preserve the original native currency basket: with
  // no withdrawals, each top-up currency receives the same percentage return.
  const proceeds = pnl + items.reduce((sum, item) =>
    sum + (item.deposits - item.withdrawals) * conversionFactor(item.currency, rates), 0);
  return items.map(item => {
    const share = item.weight / totalWeight;
    const saleProceeds = proceeds * share / conversionFactor(item.currency, rates);
    const gain = saleProceeds + item.withdrawals - item.deposits;
    return { currency: item.currency, share, deposits: item.deposits, withdrawals: item.withdrawals,
      saleProceeds, pnl: gain, percentage: item.deposits > 0 ? gain / item.deposits * 100 : null };
  });
}

export function tradeFxConversions(order: IntegrationOrder) {
  const wallet = order.walletImpact;
  if (!wallet) return [];
  const instrumentCurrency = order.currency.trim().toUpperCase();
  const walletCurrency = wallet.currency.trim().toUpperCase();
  if (instrumentCurrency === walletCurrency) return [];
  const price = requireReportNumber(order.price, `${order.ticker} execution price`);
  const fxRate = requireReportNumber(wallet.fxRate, `${order.ticker} FX execution rate`);
  if (price < 0 || fxRate <= 0 || !Number.isFinite(order.quantity) || order.quantity === 0) {
    throw new Error(`Invalid FX execution rate for ${order.ticker}`);
  }
  const grossInstrument = Math.abs(order.quantity) * price;
  if (grossInstrument === 0) return [];
  const grossWallet = grossInstrument / fxRate;
  const date = order.date.toISOString().slice(0, 10);
  const buy = order.quantity > 0;
  return [
    { date, currency: walletCurrency, amount: buy ? -grossWallet : grossWallet },
    { date, currency: instrumentCurrency, amount: buy ? grossInstrument : -grossInstrument },
  ];
}

export function walletTradeFeeInInstrumentCurrency(order: IntegrationOrder) {
  const wallet = order.walletImpact;
  if (!wallet) return 0;
  const instrumentCurrency = order.currency.trim().toUpperCase();
  const walletCurrency = wallet.currency.trim().toUpperCase();
  let total = 0;
  for (const tax of wallet.taxes) {
    const currency = tax.currency.trim().toUpperCase();
    if (currency === instrumentCurrency) total += tax.quantity;
    else if (currency === walletCurrency) total += tax.quantity * wallet.fxRate;
    else throw new Error(`Unsupported Trading 212 tax currency ${tax.currency} on ${order.ticker}`);
  }
  return total;
}

export function separateWalletFxIntegrationIds(
  accounts: FxAccount[],
  orders: IntegrationOrder[],
  fxInputs: ReturnType<typeof accountFxInputs>,
) {
  const activeIds = new Set(fxInputs.map(input => input.integrationId));
  const ids = new Set<number>();
  for (const order of orders) {
    if (order.walletImpact && activeIds.has(order.integrationId)) ids.add(order.integrationId);
  }
  for (const account of accounts) {
    if (activeIds.has(account.integrationId) && account.cashHistoryIncludesTrades &&
      account.cashHistory?.some(event => event.kind === "fx")) {
      ids.add(account.integrationId);
    }
  }
  return ids;
}

export function accountFxInputs(accounts: FxAccount[], fxOrders: IntegrationOrder[]) {
  return accounts.filter(account => account.fundingSource !== "bucket_cash").flatMap(account => {
    if (!account.cashHistory || !account.fundingHistory) return [];
    const funding = nativeFunding(account)!;
    // Older CSV snapshots combined conversion principal and fees. They cannot
    // supply an independent FX figure until rebuilt from the original export.
    if (account.cashHistoryIncludesTrades && account.cashHistory.some(event =>
      event.type === "Currency conversion" && !event.kind)) return [];
    const flows = account.fundingHistory.filter(flow => !flow.allocation && !flow.provisional);
    // Do not invent native deposits when only account-currency totals exist.
    if (flows.some(flow => !funding.some(event => event.date === flow.date))) return [];
    const allocations = account.fundingHistory.filter(flow => flow.allocation)
      .reduce((sum, flow) => sum + flow.amount, 0);
    const pending = account.fundingHistory.filter(flow => flow.provisional)
      .reduce((sum, flow) => sum + flow.amount, 0);
    const basis = account.deposits - account.withdrawals - allocations - pending;
    if (funding.every(event => event.currency === account.currency) &&
      Math.abs(funding.reduce((sum, event) => sum + event.amount, 0) - basis) > .02) return [];
    const conversions = account.cashHistoryIncludesTrades
      ? [
        ...account.cashHistory.filter(event => event.kind === "fx")
          .map(event => ({ date: event.date, currency: event.currency, amount: event.amount })),
        ...fxOrders.filter(order => order.integrationId === account.integrationId && order.walletImpact)
          .flatMap(tradeFxConversions),
      ]
      : fxOrders.filter(order => order.integrationId === account.integrationId && !order.walletImpact).flatMap(order => {
        const [base, quote] = order.ticker.toUpperCase().split(/[./]/);
        if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(quote)) {
          throw new Error(`Unsupported currency conversion ${order.ticker}`);
        }
        const price = requireReportNumber(order.price, `${order.ticker} FX execution rate`);
        if (price <= 0) throw new Error(`Invalid FX execution rate for ${order.ticker}`);
        const date = order.date.toISOString().slice(0, 10);
        // Commissions are costs, not currency principal or exchange-rate gains.
        return [{ date, currency: base, amount: order.quantity },
          { date, currency: quote, amount: -order.quantity * price }];
      });
    return [{ integrationId: account.integrationId, currency: account.currency, basis, funding, conversions }];
  });
}

export function accountFxPnl(inputs: ReturnType<typeof accountFxInputs>, rates: ReadonlyMap<string, number>) {
  return inputs.map(input => {
    const value = (events: { currency: string; amount: number }[]) => events.reduce((sum, event) =>
      sum + requireReportNumber(event.amount, "currency cash flow") * conversionFactor(event.currency, rates), 0);
    // Original top-up currencies are the reference basket. Merely holding a
    // deposited currency earns no FX P/L because the broker uses another base.
    // Both sides of actual conversions measure the move away from that basket.
    const funding = 0;
    const conversions = value(input.conversions);
    return { integrationId: input.integrationId, funding, conversions, pnl: funding + conversions };
  });
}

export function accountFxPnlAtDate(
  accounts: FxAccount[], fxOrders: IntegrationOrder[],
  rates: ReadonlyMap<string, number>, date: string,
) {
  const dated = datedFxAccounts(accounts, date);
  return accountFxPnl(accountFxInputs(dated, fxOrders.filter(order => order.date.toISOString().slice(0, 10) <= date)), rates);
}

export function datedFxAccounts(accounts: FxAccount[], date: string) {
  return accounts.map(account => {
    const fundingHistory = account.fundingHistory?.filter(flow => flow.date <= date);
    const deposits = (fundingHistory ?? []).filter(flow => flow.allocation || flow.amount > 0)
      .reduce((sum, flow) => sum + flow.amount, 0);
    const withdrawals = -(fundingHistory ?? []).filter(flow => !flow.allocation && flow.amount < 0)
      .reduce((sum, flow) => sum + flow.amount, 0);
    return { integrationId: account.integrationId, currency: account.currency,
      fundingSource: account.fundingSource, cashHistoryIncludesTrades: account.cashHistoryIncludesTrades,
      deposits, withdrawals, fundingHistory, cashHistory: account.cashHistory?.filter(event => event.date <= date) };
  });
}

// Reuses the exact `accountFxInputs` / `datedFxAccounts` semantics while only
// refreshing conversion totals on dates where a funding, cash, or FX event occurs.
export function createDailyFxTracker(accounts: FxAccount[], fxOrders: IntegrationOrder[]) {
  const eventDates = new Set<string>();
  for (const account of accounts) {
    for (const flow of account.fundingHistory ?? []) eventDates.add(flow.date);
    for (const event of account.cashHistory ?? []) eventDates.add(event.date);
  }
  const datedOrders = fxOrders.map((order) => ({ date: order.date.toISOString().slice(0, 10), order }))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const item of datedOrders) eventDates.add(item.date);
  const sortedDates = [...eventDates].sort();

  let eventCursor = 0;
  let orderCursor = 0;
  let initialized = false;
  let activeOrders: IntegrationOrder[] = [];
  let netByCurrency = new Map<string, number>();

  return (date: string, rates: ReadonlyMap<string, number>) => {
    let dirty = !initialized;
    while (eventCursor < sortedDates.length && sortedDates[eventCursor] <= date) {
      eventCursor++;
      dirty = true;
    }
    if (dirty) {
      initialized = true;
      while (orderCursor < datedOrders.length && datedOrders[orderCursor].date <= date) {
        activeOrders.push(datedOrders[orderCursor++].order);
      }
      const inputs = accountFxInputs(datedFxAccounts(accounts, date), activeOrders);
      const next = new Map<string, number>();
      for (const input of inputs) {
        for (const event of input.conversions) {
          const amount = requireReportNumber(event.amount, "currency cash flow");
          next.set(event.currency, (next.get(event.currency) ?? 0) + amount);
        }
      }
      netByCurrency = next;
    }
    let total = 0;
    for (const [currency, amount] of netByCurrency) {
      total += amount * conversionFactor(currency, rates);
    }
    return total;
  };
}

// Recomputes funding buckets only on dates with a funding/cash event; daily
// valuation against changing FX rates runs in O(currencies) (or O(flowDays) when withdrawals exist).
export function createDailyFundingTracker(accounts: FxAccount[]) {
  const eventDates = new Set<string>();
  for (const account of accounts) {
    for (const flow of account.fundingHistory ?? []) eventDates.add(flow.date);
    for (const event of account.cashHistory ?? []) eventDates.add(event.date);
  }
  const sortedDates = [...eventDates].sort();

  type DayBucket = {
    entries: Map<string, { deposits: number; withdrawals: number; allocations: number }>;
  };

  let eventCursor = 0;
  let initialized = false;
  let topupDeposits = new Map<string, number>();
  let topupWithdrawals = new Map<string, number>();
  let flowCapitalByCurrency = new Map<string, number>();
  let flowDays: DayBucket[] = [];
  let allDated = true;
  let hasWithdrawals = false;

  const refresh = (date: string) => {
    const dated = datedFxAccounts(accounts, date);
    const ids = new Set<number>();
    for (const account of dated) {
      if (ids.has(account.integrationId)) {
        throw new Error(`Duplicate account reconciliation for ${account.integrationId}`);
      }
      ids.add(account.integrationId);
      const contributed = requireReportNumber(account.deposits, "account deposits");
      const withdrawn = requireReportNumber(account.withdrawals, "account withdrawals");
      if (contributed < 0 || withdrawn < 0) {
        throw new Error(`Account deposits and withdrawals must be nonnegative`);
      }
    }
    const nextDeposits = new Map<string, number>();
    const nextWithdrawals = new Map<string, number>();
    for (const topup of accountTopups(dated)) {
      nextDeposits.set(topup.currency, (nextDeposits.get(topup.currency) ?? 0) + topup.deposits);
      nextWithdrawals.set(topup.currency, (nextWithdrawals.get(topup.currency) ?? 0) + topup.withdrawals);
    }
    topupDeposits = nextDeposits;
    topupWithdrawals = nextWithdrawals;

    allDated = dated.every((account) => {
      if (!account.fundingHistory) return account.deposits === 0 && account.withdrawals === 0;
      const gross = account.fundingHistory.filter((f) => f.allocation || f.amount > 0).reduce((s, f) => s + f.amount, 0);
      const withdrawn = -account.fundingHistory.filter((f) => !f.allocation && f.amount < 0).reduce((s, f) => s + f.amount, 0);
      return Math.abs(gross - account.deposits) <= 0.02 && Math.abs(withdrawn - account.withdrawals) <= 0.02;
    });
    hasWithdrawals = dated.some((account) => account.withdrawals > 0);

    const nextFlowCapital = new Map<string, number>();
    const byDate = new Map<string, DayBucket>();
    if (allDated) {
      for (const account of dated) {
        for (const flow of nativeFundingFlows(account)) {
          const parsed = Date.parse(flow.date);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(flow.date) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== flow.date) {
            throw new Error(`Funding date "${flow.date}" is invalid.`);
          }
          if (!Number.isFinite(flow.nativeAmount)) {
            throw new Error(`Funding amount on ${flow.date} is not a number.`);
          }
          nextFlowCapital.set(
            flow.nativeCurrency,
            (nextFlowCapital.get(flow.nativeCurrency) ?? 0) + flow.nativeAmount,
          );
          let bucket = byDate.get(flow.date);
          if (!bucket) {
            bucket = { entries: new Map() };
            byDate.set(flow.date, bucket);
          }
          const entry = bucket.entries.get(flow.nativeCurrency) ?? { deposits: 0, withdrawals: 0, allocations: 0 };
          if (flow.allocation) entry.allocations += flow.nativeAmount;
          else if (flow.nativeAmount < 0) entry.withdrawals -= flow.nativeAmount;
          else entry.deposits += flow.nativeAmount;
          bucket.entries.set(flow.nativeCurrency, entry);
        }
      }
    }
    flowCapitalByCurrency = nextFlowCapital;
    flowDays = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, bucket]) => bucket);
  };

  return (
    date: string,
    ratesOrLookup: ReadonlyMap<string, number> | ((currency: string) => number),
  ) => {
    let dirty = !initialized;
    while (eventCursor < sortedDates.length && sortedDates[eventCursor] <= date) {
      eventCursor++;
      dirty = true;
    }
    if (dirty) {
      initialized = true;
      refresh(date);
    }
    const rateOf = typeof ratesOrLookup === "function"
      ? (currency: string) => currency === "USD" ? 1 : ratesOrLookup(currency)
      : (currency: string) => currency === "USD" ? 1 : conversionFactor(currency, ratesOrLookup);
    let deposits = 0;
    for (const [currency, amount] of topupDeposits) {
      deposits += amount * rateOf(currency);
    }
    let withdrawals = 0;
    for (const [currency, amount] of topupWithdrawals) {
      withdrawals += amount * rateOf(currency);
    }
    let contributedCapital: number | null;
    if (!allDated) {
      contributedCapital = hasWithdrawals ? null : deposits;
    } else if (!hasWithdrawals) {
      contributedCapital = 0;
      for (const [currency, amount] of flowCapitalByCurrency) {
        contributedCapital += amount * rateOf(currency);
      }
    } else {
      let withdrawnBalance = 0;
      let capital = 0;
      for (const bucket of flowDays) {
        let dayDeposits = 0, dayWithdrawals = 0, dayAllocations = 0;
        for (const [currency, entry] of bucket.entries) {
          const factor = rateOf(currency);
          dayDeposits += entry.deposits * factor;
          dayWithdrawals += entry.withdrawals * factor;
          dayAllocations += entry.allocations * factor;
        }
        withdrawnBalance -= dayWithdrawals;
        withdrawnBalance += dayDeposits;
        if (withdrawnBalance > 1e-8) { capital += withdrawnBalance; withdrawnBalance = 0; }
        if (Math.abs(withdrawnBalance) < 1e-8) withdrawnBalance = 0;
        capital += dayAllocations;
      }
      contributedCapital = capital;
    }
    return { deposits, withdrawals, contributedCapital };
  };
}
