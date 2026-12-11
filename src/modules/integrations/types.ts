import type { Database } from "../database/setup.ts";
import type { Integration } from "../database/integration.ts";

// Every monetary field uses the instrument's currency. Option prices are per
// contract, including the multiplier; USD conversion belongs to reporting.
export type IntegrationPortfolioPosition = {
  integrationId: number;
  integrationKind: string;
  account: string;
  ticker: string;
  exchange?: string;
  assetCategory?: string | null;
  amount: number;
  averageUnitPrice: number | null;
  currentPrice: number | null;
  currentPriceSource?: string;
  currentPriceAsOf?: string;
  currentPriceCached?: boolean;
  currency: string;
  // Account-currency valuations supplied by the broker, including historical FX.
  // Keep components separate when merging accounts with different currencies.
  brokerValuations?: {
    currency: string;
    totalInput: number | null;
    totalNow: number | null;
    unrealizedPnl: number | null;
  }[];
  totalInput: number | null;
  totalNow: number | null;
  unrealizedPnl: number | null;
  realizedPnl: number | null;
  dailyPnl: number | null;
  dailyPnlPercentage: number | null;
  dailyPnlBaseline: number | null;
  // Some brokers use current value for the portfolio-level daily percentage.
  dailyPnlTotalBaseline?: number | null;
  // Daily P/L derived from stored closes because live market data failed.
  dailyPnlCached?: boolean;
  openedAt: Date | null;
  yahooSymbol?: string;
  isin?: string;
  historicalPriceMultiplier?: number;
};

export type IntegrationOrder = {
  // Broker contract metadata. Adapters expose price per contract, with this
  // multiplier already applied; commissions remain monetary amounts.
  contractMultiplier?: number;
  // A share award/return moves securities without spending or receiving cash.
  receipt?: "gift";
  reinvestment?: true;
  // Signed broker commission, normally negative; never add it to a live book
  // cost that already includes fees.
  commission?: { amount: number; currency: string };
  executionId?: string;
  walletImpact?: {
    currency: string;
    netValue: number;
    fxRate: number;
    realisedProfitLoss?: number;
    taxes: { name: string; quantity: number; currency: string }[];
  };
  // Synthesized history entries keep their bucket identity across refreshes.
  transactionKey?: string;
  integrationId: number;
  integrationKind: string;
  account: string;
  ticker: string;
  date: Date;
  quantity: number;
  price: number | null;
  currency: string;
  assetCategory: string | null;
  yahooSymbol?: string;
  isin?: string;
  historicalPriceMultiplier?: number;
};

export type AccountPerformanceOptions = {
  // Position benchmarks use completed funding plus estimated recent purchases.
  purpose?: "benchmark";
};

export type IntegrationAdapter = {
  fetchAccountPerformance?: (
    database: Database,
    integration: Integration,
    positions: IntegrationPortfolioPosition[],
    orders: IntegrationOrder[],
    options?: AccountPerformanceOptions,
  ) => Promise<IntegrationAccountPerformance>;
  fetchCashHistory?: (
    database: Database,
    integration: Integration,
  ) => Promise<IntegrationCashTransaction[]>;
  fetchPortfolio: (
    database: Database,
    integration: Integration,
  ) => Promise<IntegrationPortfolioPosition[]>;
  fetchOrderHistory: (
    database: Database,
    integration: Integration,
    options?: { refresh?: boolean; recent?: boolean },
  ) => Promise<IntegrationOrder[]>;
  probe?: (integration: Integration) => Promise<void>;
};

export type IntegrationAccountPerformance = {
  fxUnavailableReason?: string;
  // Live balances paired with completed funding while broker statements lag.
  fundingProvisional?: boolean;
  pendingCashAdjustment?: { date: string; amount: number; balances: Record<string, number> };
  // Native cash at historyThrough, for validating completed history separately
  // from cash movements that have not appeared in a statement yet.
  statementCash?: Record<string, number>;
  // Complete cash ledger. IBKR stores non-trade events here; execution cash is
  // replayed from orders. CSV ledgers can include trade cash directly.
  cashHistory?: { date: string; currency: string; amount: number; type: string; reference?: string;
    kind?: "funding" | "fx" | "fee" | "transfer" }[];
  cashHistoryIncludesTrades?: boolean;
  // Original broker balances when cash-funded buckets have been excluded.
  sourceCashBalances?: Record<string, number>;
  fundingSource?: "bucket_cash" | "account_allocated";
  fundingHistory?: { date: string; amount: number; allocation?: boolean; provisional?: boolean }[];
  integrationId: number;
  currency: string;
  totalValue: number;
  netContributions: number;
  pnl: number;
  deposits: number;
  withdrawals: number;
  cash: number;
  ledgerCash: Record<string, number>;
  openedAt: Date;
  historyThrough: Date;
  positionValue: number;
  investmentValue: number;
  // The matching snapshot, kept in each component's currency until reporting.
  reportedComponents?: { currency: string; cost: number; pnl: number }[];
};

export type IntegrationCashTransaction = {
  integrationId: number;
  reference: string;
  date: Date;
  amount: number;
  currency: string;
  type: string;
};
