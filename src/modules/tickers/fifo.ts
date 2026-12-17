import type { Database } from "../database/setup.ts";
import type {
  IntegrationOrder,
  IntegrationPortfolioPosition,
} from "../integrations/types.ts";
import {
  adjustOrderForCorporateActions,
  currentStockTicker,
} from "../market_data/corporate_actions.ts";
import { sharedYahooHistoryCache } from "../market_data/yahoo.ts";
import { walletTradeFeeInInstrumentCurrency } from "./account_fx.ts";
import { isCfdAllocation } from "./cfd_history.ts";

const LOT_EPSILON = 1e-7;
const RECONCILE_TOLERANCE = 1e-5;

export type PositionSplit = {
  date: string;
  ratio: number;
};

export type ApplyFifoOptions = {
  splitsByTicker?: ReadonlyMap<string, readonly PositionSplit[]>;
  through?: string;
};

type FifoLot = {
  quantity: number;
  nativeUnitCost: number;
  walletCurrency: string | null;
  walletUnitCost: number | null;
  date: Date;
};

function normalizeKeyPart(value: string) {
  return value.trim().toUpperCase();
}

function positionLotKey(integrationId: number, ticker: string, currency: string) {
  return JSON.stringify([
    integrationId,
    normalizeKeyPart(ticker),
    normalizeKeyPart(currency),
  ]);
}

function isNonTradeCategory(assetCategory: string | null | undefined) {
  const category = assetCategory?.trim().toUpperCase();
  return category === "CASH" || category === "FOREX";
}

export function orderBuyFeeInInstrumentCurrency(order: IntegrationOrder) {
  if (order.walletImpact) {
    return walletTradeFeeInInstrumentCurrency(order);
  }
  return order.commission?.currency === order.currency ? order.commission.amount : 0;
}

export function readSplitsByTicker(
  db: Database,
  positions: readonly Pick<
    IntegrationPortfolioPosition,
    "ticker" | "currency" | "exchange" | "yahooSymbol" | "isin" | "assetCategory"
  >[],
): Map<string, PositionSplit[]> {
  const splitsByTicker = new Map<string, PositionSplit[]>();
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'yahoo_splits'")
    .get();
  if (!hasTable) return splitsByTicker;
  const market = sharedYahooHistoryCache(db);
  const readSplits = db.prepare("SELECT date, ratio FROM yahoo_splits WHERE symbol = ? ORDER BY date");
  for (const position of positions) {
    const category = position.assetCategory?.trim().toUpperCase();
    if (position.ticker.trim().startsWith("+") || category === "OPT" || category === "WAR") continue;
    const symbol = market.portfolioSymbol(position);
    const splits = readSplits.all(symbol) as PositionSplit[];
    if (splits.length) {
      splitsByTicker.set(
        normalizeKeyPart(currentStockTicker(position.ticker, position.currency)),
        splits,
      );
    }
  }
  return splitsByTicker;
}

function applySplits(
  lots: FifoLot[],
  splits: readonly PositionSplit[] | undefined,
  startIndex: number,
  throughDate: string,
) {
  if (!splits) return startIndex;
  let index = startIndex;
  while (index < splits.length && splits[index].date <= throughDate) {
    const ratio = splits[index++].ratio;
    if (Number.isFinite(ratio) && ratio > 0) {
      for (const lot of lots) {
        lot.quantity *= ratio;
        lot.nativeUnitCost /= ratio;
        if (lot.walletUnitCost !== null) lot.walletUnitCost /= ratio;
      }
    }
  }
  return index;
}

export function applyFifoPositionCostBasis<T extends IntegrationPortfolioPosition>(
  positions: readonly T[],
  orders: readonly IntegrationOrder[],
  options: ApplyFifoOptions = {},
): T[] {
  if (positions.length === 0 || orders.length === 0) {
    return [...positions];
  }

  const through = options.through ?? new Date().toISOString().slice(0, 10);
  const ordersByKey = new Map<string, IntegrationOrder[]>();
  const sortedOrders = [...orders].sort((a, b) => a.date.getTime() - b.date.getTime());

  for (const rawOrder of sortedOrders) {
    if (
      !Number.isFinite(rawOrder.quantity) ||
      rawOrder.quantity === 0 ||
      rawOrder.price === null ||
      !Number.isFinite(rawOrder.price) ||
      isNonTradeCategory(rawOrder.assetCategory)
    ) {
      continue;
    }
    const adjusted = adjustOrderForCorporateActions(rawOrder, through);
    const key = positionLotKey(adjusted.integrationId, adjusted.ticker, adjusted.currency);
    const list = ordersByKey.get(key) ?? [];
    list.push(adjusted);
    ordersByKey.set(key, list);
  }

  return positions.map((position) => {
    if (position.amount <= 0 || isCfdAllocation(position)) {
      return position;
    }

    const currentTicker = currentStockTicker(position.ticker, position.currency);
    const matchingOrders = ordersByKey.get(
      positionLotKey(position.integrationId, currentTicker, position.currency),
    );
    if (!matchingOrders?.length) {
      return position;
    }

    const splits = options.splitsByTicker?.get(normalizeKeyPart(currentTicker));
    const lots: FifoLot[] = [];
    let splitIndex = 0;
    let gifted = false;
    let hadPartialSale = false;
    let unmatchedSell = false;

    for (const order of matchingOrders) {
      splitIndex = applySplits(lots, splits, splitIndex, order.date.toISOString().slice(0, 10));
      if (order.receipt === "gift") gifted = true;

      if (order.quantity > 0) {
        const buyFee = orderBuyFeeInInstrumentCurrency(order);
        lots.push({
          quantity: order.quantity,
          nativeUnitCost: (order.price ?? 0) - buyFee / order.quantity,
          walletCurrency: order.walletImpact?.currency ?? null,
          walletUnitCost: order.walletImpact ? order.walletImpact.netValue / order.quantity : null,
          date: order.date,
        });
        continue;
      }

      let remainingSell = Math.abs(order.quantity);
      while (remainingSell > LOT_EPSILON && lots.length > 0) {
        const lot = lots[0];
        const consumed = Math.min(lot.quantity, remainingSell);
        lot.quantity -= consumed;
        remainingSell -= consumed;
        if (lot.quantity <= LOT_EPSILON) {
          lots.shift();
        }
      }
      if (remainingSell > LOT_EPSILON) {
        unmatchedSell = true;
      }
      const remainingQty = lots.reduce((sum, lot) => sum + lot.quantity, 0);
      hadPartialSale = remainingQty > LOT_EPSILON;
    }

    applySplits(lots, splits, splitIndex, through);

    const targetQty = position.amount;
    const openQty = lots.reduce((sum, lot) => sum + lot.quantity, 0);
    const reconciled = !unmatchedSell &&
      Math.abs(openQty - targetQty) <= RECONCILE_TOLERANCE * Math.max(1, targetQty);

    let trailingQty = targetQty;
    let trailingInput = 0;
    let trailingOpenedAt: Date | null = null;
    for (let index = lots.length - 1; index >= 0 && trailingQty > LOT_EPSILON; index--) {
      const lot = lots[index];
      const used = Math.min(lot.quantity, trailingQty);
      trailingInput += used * lot.nativeUnitCost;
      if (used > LOT_EPSILON && (trailingOpenedAt === null || lot.date < trailingOpenedAt)) {
        trailingOpenedAt = lot.date;
      }
      trailingQty -= used;
    }

    const hasTrailingBasis = trailingQty <= RECONCILE_TOLERANCE * Math.max(1, targetQty);
    const overrideCost = reconciled && (hadPartialSale || gifted);
    const fillMissingCost = hasTrailingBasis &&
      (position.averageUnitPrice === null || position.totalInput === null);

    if (!overrideCost && !fillMissingCost) {
      return {
        ...position,
        openedAt: position.openedAt ?? trailingOpenedAt,
      };
    }

    const totalInput = overrideCost
      ? lots.reduce((sum, lot) => sum + lot.quantity * lot.nativeUnitCost, 0)
      : trailingInput;
    const averageUnitPrice = totalInput / targetQty;
    const totalNow = position.totalNow ??
      (position.currentPrice === null ? null : position.currentPrice * targetQty);
    const unrealizedPnl = totalNow === null ? null : totalNow - totalInput;
    const openedAt = overrideCost
      ? (lots[0]?.date ?? position.openedAt)
      : (position.openedAt ?? trailingOpenedAt);

    let brokerValuations = position.brokerValuations;
    if (overrideCost && position.brokerValuations?.length === 1) {
      const [valuation] = position.brokerValuations;
      let walletTotalInput: number | null = 0;
      for (const lot of lots) {
        if (lot.walletUnitCost === null || lot.walletCurrency !== valuation.currency) {
          walletTotalInput = null;
          break;
        }
        walletTotalInput += lot.quantity * lot.walletUnitCost;
      }
      if (walletTotalInput !== null) {
        brokerValuations = [{
          ...valuation,
          totalInput: walletTotalInput,
          unrealizedPnl: valuation.totalNow === null ? null : valuation.totalNow - walletTotalInput,
        }];
      } else {
        brokerValuations = undefined;
      }
    }

    return {
      ...position,
      brokerValuations,
      averageUnitPrice,
      totalInput,
      unrealizedPnl,
      openedAt,
    };
  });
}
