import {
  type CommissionReport,
  type Contract,
  EventName,
  type Execution,
  type ExecutionFilter,
  type IBApi,
} from "@stoqey/ib";
import { getAllIntegrations } from "../../database/integration.ts";
import type { Integration } from "../../database/integration.ts";
import type { Database } from "../../database/setup.ts";
import type {
  IntegrationAdapter,
  IntegrationOrder,
  IntegrationPortfolioPosition,
} from "../types.ts";
import { getIbkrHostPort, parseIbkrCredentials } from "./credentials.ts";
import { ibkrSessions } from "./session.ts";
import { readIbkrStockGrants } from "./grants.ts";
import { readFlexOrderRecords } from "./flex.ts";
import { reconcileIbkrPendingCash } from "./cash.ts";
import { ibkrOptionMultiplier, isIbkrDripExchange, normalizeIbkrOrder } from "./units.ts";
import {
  fetchIbkrAccountPerformance,
  type IbkrAccountSnapshot,
  readIbkrNetDividendPayouts,
} from "./ledger.ts";
import { logFetch } from "../../../utils/fetch_logging.ts";
import {
  connectIbkrOnce,
  ibkrRequestError,
  type IbkrConnectionConfig,
  isForeignIbkrError,
  isIbkrStatusMessage,
} from "./connection.ts";

const EXECUTION_SYNC_INTERVAL_MS = 15 * 1000;
const EXECUTION_CLIENT_ID_OFFSET = 1000;
const EXECUTION_SYNC_REQUEST_ID = 90_000;
const DAILY_PNL_TIMEOUT_MS = 5_000;
const executionSyncs = new WeakMap<Database, Map<string, { pending?: Promise<void>; syncedAt?: number }>>();

type IbkrPortfolioPosition = IntegrationPortfolioPosition & {
  conId?: number;
};

type IbkrExecutionRow = {
  integration_id: number;
  account: string | null;
  ticker: string;
  date: string;
  quantity: number;
  price: number | null;
  currency: string | null;
  asset_category: string | null;
  contract_multiplier: number | null;
  commission: number | null;
  commission_currency: string | null;
  exchange: string | null;
};

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
) {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  });
}

function normalizeError(error: unknown, code?: number) {
  return ibkrRequestError(error, code);
}

function normalizeIbkrCallbackError(args: unknown[]) {
  const code = typeof args[1] === "number" ? args[1] : undefined;
  const message = args.find((arg): arg is string => typeof arg === "string");
  if (message) {
    return normalizeError(message, code);
  }

  const error = args.find((arg): arg is Error => arg instanceof Error);
  return normalizeError(error ?? args.map(String).join(" "), code);
}

async function getManagedAccount(api: IBApi, config: IbkrConnectionConfig) {
  if (config.accountId) return config.accountId;
  let cleanup = () => {};
  try {
    const accountIds = await withTimeout(
      new Promise<string[]>((resolve, reject) => {
        const onAccounts = (accounts: string) =>
          resolve(accounts.split(",").filter(Boolean));
        const onError = (error: unknown, code?: number, id?: number) => {
          if (isIbkrStatusMessage(code) || isForeignIbkrError(id)) return;
          reject(normalizeError(error, code));
        };
        const onDisconnected = () =>
          reject(
            new Error(
              "IBKR Gateway disconnected while reading managed accounts",
            ),
          );
        cleanup = () => {
          api.off(EventName.managedAccounts, onAccounts);
          api.off(EventName.error, onError);
          api.off(EventName.disconnected, onDisconnected);
        };
        api.on(EventName.managedAccounts, onAccounts);
        api.on(EventName.error, onError);
        api.on(EventName.disconnected, onDisconnected);
        api.reqManagedAccts();
      }),
      config.timeoutMs,
      "Timed out waiting for IBKR managed accounts",
    );
    if (!accountIds[0]) {
      throw new Error("IBKR Gateway returned no managed accounts");
    }
    return accountIds[0];
  } finally {
    cleanup();
  }
}

function getTicker(contract: Contract) {
  return contract.localSymbol ?? contract.symbol ?? String(contract.conId);
}

function formatDateKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function getTodayUtc() {
  const today = new Date();
  return new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
  );
}

function normalizeNumber(value: number | undefined) {
  return value === undefined || value === Number.MAX_VALUE ? null : value;
}

function normalizePnlNumber(value: number | undefined) {
  return value === undefined ||
      !Number.isFinite(value) ||
      value === Number.MAX_VALUE
    ? null
    : value;
}

function normalizeExecutionNumber(value: number | undefined) {
  return value === undefined ||
      !Number.isFinite(value) ||
      value === Number.MAX_VALUE
    ? null
    : value;
}

function getSignedExecutionQuantity(execution: Execution) {
  const shares = normalizeExecutionNumber(execution.shares);
  if (shares === null || shares === 0) {
    return null;
  }

  const side = execution.side?.toUpperCase();
  if (side === "SLD" || side === "SELL" || side === "S") {
    return -Math.abs(shares);
  }
  if (side === "BOT" || side === "BUY" || side === "B") {
    return Math.abs(shares);
  }

  return shares;
}

function parseExecutionDate(value: string | undefined) {
  if (!value) {
    return getTodayUtc();
  }

  const datePart = value.match(/\d{4}-?\d{2}-?\d{2}/)?.[0];
  if (!datePart) {
    return getTodayUtc();
  }

  const normalized = datePart.replaceAll("-", "");
  const year = Number(normalized.slice(0, 4));
  const month = Number(normalized.slice(4, 6));
  const day = Number(normalized.slice(6, 8));
  if ([year, month, day].some(Number.isNaN)) {
    return getTodayUtc();
  }

  return new Date(Date.UTC(year, month - 1, day));
}

function ensureExecutionSchema(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ibkr_executions (
      integration_id INTEGER NOT NULL,
      exec_id TEXT NOT NULL,
      account TEXT,
      ticker TEXT NOT NULL,
      date TEXT NOT NULL,
      quantity REAL NOT NULL,
      price REAL,
      currency TEXT,
      asset_category TEXT,
      contract_multiplier REAL,
      commission REAL,
      commission_currency TEXT,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (integration_id, exec_id)
    );

    CREATE INDEX IF NOT EXISTS ibkr_executions_integration_date_idx
      ON ibkr_executions(integration_id, date);
  `);
  const columns = database.prepare("PRAGMA table_info(ibkr_executions)").all() as { name: string }[];
  if (!columns.some(column => column.name === "contract_multiplier")) {
    database.exec("ALTER TABLE ibkr_executions ADD COLUMN contract_multiplier REAL");
  }
  if (!columns.some(column => column.name === "commission")) {
    database.exec("ALTER TABLE ibkr_executions ADD COLUMN commission REAL");
  }
  if (!columns.some(column => column.name === "commission_currency")) {
    database.exec("ALTER TABLE ibkr_executions ADD COLUMN commission_currency TEXT");
  }
  if (!columns.some(column => column.name === "exchange")) {
    database.exec("ALTER TABLE ibkr_executions ADD COLUMN exchange TEXT");
  }
}

function toExecutionOrder(
  integration: Integration,
  contract: Contract,
  execution: Execution,
) {
  const execId = execution.execId;
  const quantity = getSignedExecutionQuantity(execution);
  if (!execId || quantity === null) {
    return null;
  }
  const multiplier = Number(contract.multiplier);
  const exchange = execution.exchange?.trim() || contract.exchange?.trim() || null;

  return {
    execId,
    exchange,
    order: {
      integrationId: integration.id,
      integrationKind: integration.kind,
      account: execution.acctNumber ?? "",
      ticker: getTicker(contract),
      date: parseExecutionDate(execution.time),
      quantity,
      price: normalizeExecutionNumber(execution.price),
      currency: contract.currency ?? "USD",
      assetCategory: contract.secType ?? null,
      ...(Number.isFinite(multiplier) && multiplier > 0 ? { contractMultiplier: multiplier } : {}),
      ...(quantity > 0 && isIbkrDripExchange(exchange) ? { reinvestment: true as const } : {}),
    },
  };
}

function writeExecutionOrders(
  database: Database,
  integration: Integration,
  orders: { execId: string; exchange: string | null; order: IntegrationOrder }[],
) {
  ensureExecutionSchema(database);
  const syncedAt = new Date().toISOString();
  const insertExecution = database.prepare(`
    INSERT INTO ibkr_executions (
      integration_id,
      exec_id,
      account,
      ticker,
      date,
      quantity,
      price,
      currency,
      asset_category,
      contract_multiplier,
      commission,
      commission_currency,
      exchange,
      synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(integration_id, exec_id) DO UPDATE SET
      account = excluded.account,
      ticker = excluded.ticker,
      date = excluded.date,
      quantity = excluded.quantity,
      price = excluded.price,
      currency = excluded.currency,
      asset_category = excluded.asset_category,
      contract_multiplier = COALESCE(excluded.contract_multiplier, ibkr_executions.contract_multiplier),
      commission = COALESCE(excluded.commission, ibkr_executions.commission),
      commission_currency = COALESCE(excluded.commission_currency, ibkr_executions.commission_currency),
      exchange = COALESCE(excluded.exchange, ibkr_executions.exchange),
      synced_at = excluded.synced_at
  `);

  for (const { execId, exchange, order } of orders) {
    insertExecution.run(
      integration.id,
      execId,
      order.account,
      order.ticker,
      formatDateKey(order.date),
      order.quantity,
      order.price,
      order.currency,
      order.assetCategory,
      order.contractMultiplier ?? null,
      order.commission?.amount ?? null,
      order.commission?.currency ?? null,
      exchange,
      syncedAt,
    );
  }
}

const COMMISSION_REPORT_GRACE_MS = 150;

function normalizeCommissionReport(report: CommissionReport) {
  if (
    !report?.execId ||
    typeof report.commission !== "number" ||
    !Number.isFinite(report.commission) ||
    Math.abs(report.commission) >= 1e300
  ) {
    return null;
  }
  return {
    execId: report.execId,
    amount: report.commission === 0 ? 0 : -report.commission,
    currency: report.currency?.trim().toUpperCase() || "",
  };
}

async function fetchTodayExecutions(
  api: IBApi,
  integration: Integration,
  accountId: string,
  config: IbkrConnectionConfig,
) {
  const orders: { execId: string; exchange: string | null; order: IntegrationOrder }[] = [];
  const commissions = new Map<string, { amount: number; currency: string }>();
  const filter: ExecutionFilter = { acctCode: accountId };

  let cleanup = () => {};
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        let detailsEnded = false;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        cleanup = () => {
          clearTimeout(graceTimer);
          api.off(EventName.execDetails, onExecDetails);
          api.off(EventName.execDetailsEnd, onExecDetailsEnd);
          api.off(EventName.commissionReport, onCommissionReport);
          api.off(EventName.error, onError);
        };
        const finish = () => {
          cleanup();
          resolve();
        };
        const hasAllCommissions = () =>
          orders.every(({ execId }) => commissions.has(execId));
        const onExecDetails = (
          reqId: number,
          contract: Contract,
          execution: Execution,
        ) => {
          if (reqId !== EXECUTION_SYNC_REQUEST_ID) {
            return;
          }

          const order = toExecutionOrder(integration, contract, execution);
          if (order) {
            orders.push(order);
          }
        };
        const onCommissionReport = (report: CommissionReport) => {
          const parsed = normalizeCommissionReport(report);
          if (!parsed) return;
          commissions.set(parsed.execId, {
            amount: parsed.amount,
            currency: parsed.currency,
          });
          if (detailsEnded && hasAllCommissions()) {
            finish();
          }
        };
        const onExecDetailsEnd = (reqId: number) => {
          if (reqId !== EXECUTION_SYNC_REQUEST_ID) {
            return;
          }

          detailsEnded = true;
          if (orders.length === 0 || hasAllCommissions()) {
            finish();
            return;
          }
          // IB Gateway often emits CommissionReport callbacks right after execDetailsEnd.
          graceTimer = setTimeout(finish, COMMISSION_REPORT_GRACE_MS);
        };
        const onError = (...args: unknown[]) => {
          const code = args[1];
          if (typeof code === "number" && isIbkrStatusMessage(code)) return;
          if (isForeignIbkrError(args[2], EXECUTION_SYNC_REQUEST_ID)) return;
          cleanup();
          reject(normalizeIbkrCallbackError(args));
        };

        api.on(EventName.execDetails, onExecDetails);
        api.on(EventName.execDetailsEnd, onExecDetailsEnd);
        api.on(EventName.commissionReport, onCommissionReport);
        api.on(EventName.error, onError);
        api.reqExecutions(EXECUTION_SYNC_REQUEST_ID, filter);
      }),
      config.timeoutMs,
      `Timed out waiting for IBKR executions for ${accountId}`,
    );
  } finally {
    cleanup();
  }

  for (const item of orders) {
    const report = commissions.get(item.execId);
    if (report) {
      item.order.commission = {
        amount: report.amount,
        currency: report.currency || item.order.currency,
      };
    }
  }

  return orders;
}

async function syncIntegrationExecutions(
  database: Database,
  integration: Integration,
  force = true,
) {
  let states = executionSyncs.get(database);
  if (!states) executionSyncs.set(database, states = new Map());
  const key = JSON.stringify([integration.id, integration.credentials]);
  let state = states.get(key);
  if (!state) states.set(key, state = {});
  if (state.pending) return await state.pending;
  const now = Date.now(), age = now - (state.syncedAt ?? 0);
  if (!force && state.syncedAt !== undefined && age >= 0 && age < EXECUTION_SYNC_INTERVAL_MS &&
    new Date(state.syncedAt).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)) return;
  state.pending = logFetch(
    `IBKR execution sync integration=${integration.id}`,
    async () => {
      const { config } = getConnectionConfig(integration);
      const executionConfig = {
        ...config,
        clientId: config.clientId + EXECUTION_CLIENT_ID_OFFSET,
      };
      return await ibkrSessions.run(executionConfig, async (api) => {
        const accountId = await getManagedAccount(api, executionConfig);
        const orders = await fetchTodayExecutions(
          api,
          integration,
          accountId,
          executionConfig,
        );
        writeExecutionOrders(database, integration, orders);
      });
    },
  ).then(() => { state.syncedAt = Date.now(); }).finally(() => { state.pending = undefined; });
  return await state.pending;
}

function toPortfolioPosition(
  integration: Integration,
  contract: Contract,
  amount: number,
  marketPrice: number,
  marketValue: number,
  averageCost: number | undefined,
  unrealizedPnl: number | undefined,
  realizedPnl: number | undefined,
  accountName: string | undefined,
): IbkrPortfolioPosition {
  const multiplier = ibkrOptionMultiplier({ ticker: getTicker(contract), assetCategory: contract.secType ?? null,
    ...(Number(contract.multiplier) > 0 ? { contractMultiplier: Number(contract.multiplier) } : {}) });
  const premium = normalizeNumber(marketPrice);
  const currentPrice = premium === null ? null : premium * (multiplier ?? 1);
  const totalNow = normalizeNumber(marketValue);
  const averageUnitPrice = normalizeNumber(averageCost);
  const resolvedCurrentPrice = currentPrice ??
    (totalNow !== null && amount !== 0 ? totalNow / amount : null);
  const resolvedTotalNow = totalNow ??
    (resolvedCurrentPrice !== null ? resolvedCurrentPrice * amount : null);
  const totalInput = averageUnitPrice === null
    ? null
    : averageUnitPrice * amount;

  return {
    integrationId: integration.id,
    integrationKind: integration.kind,
    account: accountName ?? "",
    ticker: getTicker(contract),
    exchange: contract.primaryExch ?? contract.exchange,
    assetCategory: contract.secType ?? null,
    amount,
    averageUnitPrice,
    currentPrice: resolvedCurrentPrice,
    currency: contract.currency ?? "USD",
    totalInput,
    totalNow: resolvedTotalNow,
    unrealizedPnl: normalizeNumber(unrealizedPnl),
    realizedPnl: normalizeNumber(realizedPnl),
    dailyPnl: null,
    dailyPnlPercentage: null,
    dailyPnlBaseline: null,
    openedAt: null,
    conId: contract.conId,
    ...(multiplier === undefined ? {} : { historicalPriceMultiplier: multiplier }),
  };
}

function getPositionOrderKey(ticker: string, currency: string) {
  return `${ticker.trim().toUpperCase()}:${currency.trim().toUpperCase()}`;
}

function getOpenLotCostBasis(
  position: IntegrationPortfolioPosition,
  orders: IntegrationOrder[],
) {
  const matchingOrders = orders
    .filter(
      (order) =>
        getPositionOrderKey(order.ticker, order.currency) ===
          getPositionOrderKey(position.ticker, position.currency) &&
        order.price !== null,
    )
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const lots: { quantity: number; price: number; date: Date }[] = [];
  const gifted = matchingOrders.some(order => order.receipt === "gift");

  for (const order of matchingOrders) {
    if (order.quantity > 0) {
      lots.push({
        quantity: order.quantity,
        price: (order.price ?? 0) - (gifted && order.commission?.currency === order.currency ? order.commission.amount / order.quantity : 0),
        date: order.date,
      });
      continue;
    }

    let remainingSellQuantity = Math.abs(order.quantity);
    while (remainingSellQuantity > 0 && lots.length > 0) {
      const lot = lots[0];
      const consumedQuantity = Math.min(lot.quantity, remainingSellQuantity);
      lot.quantity -= consumedQuantity;
      remainingSellQuantity -= consumedQuantity;
      if (lot.quantity <= 0) {
        lots.shift();
      }
    }
  }

  const targetQuantity = Math.abs(position.amount);
  let remainingQuantity = targetQuantity;
  let totalInput = 0;
  const openLotDate = lots.reduce(
    (earliest, lot) =>
      earliest === null || lot.date.getTime() < earliest.getTime()
        ? lot.date
        : earliest,
    null as Date | null,
  );

  for (
    let index = lots.length - 1;
    index >= 0 && remainingQuantity > 0;
    index--
  ) {
    const lot = lots[index];
    const usedQuantity = Math.min(lot.quantity, remainingQuantity);
    totalInput += usedQuantity * lot.price;
    remainingQuantity -= usedQuantity;
  }

  if (targetQuantity === 0 || remainingQuantity > 0) {
    return {
      averageUnitPrice: null,
      totalInput: null,
      openedAt: openLotDate,
      gifted,
    };
  }

  return {
    averageUnitPrice: totalInput / targetQuantity,
    totalInput,
    openedAt: openLotDate,
    gifted,
  };
}

function enrichPortfolioWithOrders(
  positions: IbkrPortfolioPosition[],
  orders: IntegrationOrder[],
) {
  if (orders.length === 0) {
    return positions;
  }

  return positions.map((position) => {
    const basis = getOpenLotCostBasis(position, orders);
    if (!basis) {
      return position;
    }

    const giftBasis = basis.gifted && basis.totalInput !== null;
    return {
      ...position,
      averageUnitPrice: giftBasis ? basis.averageUnitPrice : position.averageUnitPrice ?? basis.averageUnitPrice,
      totalInput: giftBasis ? basis.totalInput : position.totalInput ?? basis.totalInput,
      ...(giftBasis && position.totalNow !== null ? { unrealizedPnl: position.totalNow - basis.totalInput! } : {}),
      openedAt: position.openedAt ?? basis.openedAt,
    };
  });
}

export async function readDailyPnl(
  api: IBApi,
  positions: IbkrPortfolioPosition[],
  accountId: string,
  timeoutMs = DAILY_PNL_TIMEOUT_MS,
) {
  const requestIdByConId = new Map<number, number>();
  const dailyPnlByConId = new Map<
    number,
    { dailyPnl: number | null; marketValue: number | null }
  >();

  positions.forEach((position, index) => {
    if (position.conId === undefined) {
      return;
    }
    requestIdByConId.set(position.conId, 50_000 + index);
  });

  if (requestIdByConId.size === 0) {
    return dailyPnlByConId;
  }

  await new Promise<void>((resolve) => {
    const pending = new Set(requestIdByConId.values());
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    const onError = (_error: unknown, code?: number, reqId?: number) => {
      if (isIbkrStatusMessage(code)) return;
      if (reqId !== undefined && reqId >= 0) pending.delete(reqId);
      else pending.clear();
      if (!pending.size) finish();
    };
    const onPnlSingle = (
      reqId: number,
      _position: number,
      dailyPnL: number,
      _unrealizedPnL: number | undefined,
      _realizedPnL: number | undefined,
      value: number,
    ) => {
      const conId = [...requestIdByConId.entries()].find(
        ([, requestId]) => requestId === reqId,
      )?.[0];
      if (conId === undefined) {
        return;
      }

      // IBKR can send unset values before the subscription has usable data.
      // Keep listening, retaining usable fields from earlier partial updates.
      const previous = dailyPnlByConId.get(conId);
      const result = {
        dailyPnl: normalizePnlNumber(dailyPnL) ?? previous?.dailyPnl ?? null,
        marketValue: normalizePnlNumber(value) ?? previous?.marketValue ?? null,
      };
      dailyPnlByConId.set(conId, result);

      if (result.dailyPnl !== null && result.marketValue !== null) {
        pending.delete(reqId);
      }
      if (!pending.size) finish();
    };
    const cleanup = () => {
      clearTimeout(timeoutId);
      api.off(EventName.pnlSingle, onPnlSingle);
      api.off(EventName.error, onError);
      api.off(EventName.disconnected, finish);
      for (const reqId of requestIdByConId.values()) {
        try {
          api.cancelPnLSingle(reqId);
        } catch {
          // Ignore cancellation failures; PnL enrichment is best-effort.
        }
      }
    };

    const timeoutId = setTimeout(finish, timeoutMs);
    api.on(EventName.error, onError);
    api.on(EventName.disconnected, finish);
    api.on(EventName.pnlSingle, onPnlSingle);
    for (const [conId, reqId] of requestIdByConId.entries()) {
      if (finished) break;
      try {
        api.reqPnLSingle(reqId, accountId, "", conId);
      } catch {
        finish();
        break;
      }
    }
  });

  return dailyPnlByConId;
}

async function enrichPortfolioWithDailyPnl(
  api: IBApi,
  positions: IbkrPortfolioPosition[],
  accountId: string,
): Promise<IbkrPortfolioPosition[]> {
  const dailyPnlByConId = await readDailyPnl(api, positions, accountId);

  return positions.map((position) => {
    const dailyPnl = position.conId
      ? (dailyPnlByConId.get(position.conId)?.dailyPnl ?? null)
      : null;
    const marketValue = position.conId
      ? (dailyPnlByConId.get(position.conId)?.marketValue ?? position.totalNow)
      : null;
    const baseline = dailyPnl === null || marketValue === null
      ? null
      : marketValue - dailyPnl;

    return {
      ...position,
      dailyPnl,
      dailyPnlBaseline: baseline,
      dailyPnlPercentage:
        dailyPnl === null || baseline === null || baseline === 0
          ? null
          : (dailyPnl / baseline) * 100,
    };
  });
}

async function getAccountPortfolio(
  api: IBApi,
  integration: Integration,
  accountId: string,
  config: IbkrConnectionConfig,
) {
  const positions = new Map<string, IbkrPortfolioPosition>();

  let cleanup = () => {};
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        cleanup = () => {
          api.off(EventName.updatePortfolio, onUpdatePortfolio);
          api.off(EventName.accountDownloadEnd, onAccountDownloadEnd);
          api.off(EventName.error, onError);
        };
        const onUpdatePortfolio = (
          contract: Contract,
          amount: number,
          marketPrice: number,
          marketValue: number,
          averageCost?: number,
          unrealizedPnl?: number,
          realizedPnl?: number,
          accountName?: string,
        ) => {
          if (amount === 0 || (accountName && accountName !== accountId)) {
            return;
          }

          const position = toPortfolioPosition(
            integration,
            contract,
            amount,
            marketPrice,
            marketValue,
            averageCost,
            unrealizedPnl,
            realizedPnl,
            accountName,
          );
          positions.set(`${position.account}:${position.ticker}`, position);
        };
        const onAccountDownloadEnd = (account: string) => {
          if (account !== accountId) return;
          cleanup();
          resolve();
        };
        const onError = (error: unknown, code?: number, id?: number) => {
          if (isIbkrStatusMessage(code) || isForeignIbkrError(id)) return;
          cleanup();
          reject(normalizeError(error, code));
        };

        api.on(EventName.updatePortfolio, onUpdatePortfolio);
        api.on(EventName.accountDownloadEnd, onAccountDownloadEnd);
        api.on(EventName.error, onError);
        api.reqAccountUpdates(true, accountId);
      }),
      config.timeoutMs,
      `Timed out waiting for IBKR account portfolio for ${accountId}`,
    );
  } finally {
    cleanup();
    api.reqAccountUpdates(false, accountId);
  }

  return [...positions.values()].sort((a, b) =>
    a.ticker.localeCompare(b.ticker)
  );
}

function getConnectionConfig(integration: Integration) {
  const credentials = parseIbkrCredentials(integration.credentials);
  const { host, port } = getIbkrHostPort(credentials.instanceUrl);
  return {
    credentials,
    config: {
      host,
      port,
      accountId: credentials.accountId,
      clientId: credentials.clientId,
      timeoutMs: credentials.timeoutMs,
    },
  };
}

export async function syncIbkrExecutions(database: Database) {
  const integrations = getAllIntegrations(database).filter(
    (integration) => integration.kind === "ibkr",
  );

  await Promise.all(integrations.map(async (integration) => {
    try {
      await syncIntegrationExecutions(database, integration);
    } catch (error) {
      console.error(
        `Failed to sync IBKR executions integration=${integration.id}:`,
        error,
      );
    }
  }));
}

let isExecutionSyncRunning = false;
let executionSyncTimer: ReturnType<typeof setInterval> | null = null;

export function startIbkrExecutionSyncLoop(database: Database) {
  ensureExecutionSchema(database);
  if (executionSyncTimer !== null) {
    return;
  }

  const run = async () => {
    if (isExecutionSyncRunning) {
      return;
    }

    isExecutionSyncRunning = true;
    try {
      await syncIbkrExecutions(database);
    } catch (error) {
      console.error("IBKR execution sync failed:", error);
    } finally {
      isExecutionSyncRunning = false;
    }
  };

  executionSyncTimer = setInterval(run, EXECUTION_SYNC_INTERVAL_MS);
  run();
}

function readExecutionOrderRecords(
  database: Database,
  integration: Integration,
): { order: IntegrationOrder; explicitExchange: boolean }[] {
  ensureExecutionSchema(database);
  const rows = database
    .prepare(`
      SELECT
        integration_id,
        account,
        ticker,
        date,
        quantity,
        price,
        currency,
        asset_category,
        contract_multiplier,
        commission,
        commission_currency,
        exchange
      FROM ibkr_executions
      WHERE integration_id = ?
      ORDER BY date
    `)
    .all(integration.id) as IbkrExecutionRow[];

  return rows.map((row) => ({
    explicitExchange: row.exchange !== null,
    order: normalizeIbkrOrder({
      integrationId: row.integration_id,
      integrationKind: integration.kind,
      account: row.account ?? "",
      ticker: row.ticker,
      date: new Date(row.date),
      quantity: row.quantity,
      price: row.price,
      currency: row.currency ?? "USD",
      assetCategory: row.asset_category,
      ...(row.contract_multiplier !== null ? { contractMultiplier: row.contract_multiplier } : {}),
      ...(row.commission !== null ? {
        commission: {
          amount: row.commission,
          currency: row.commission_currency ?? row.currency ?? "USD",
        },
      } : {}),
      ...(row.quantity > 0 && isIbkrDripExchange(row.exchange) ? { reinvestment: true as const } : {}),
    }),
  }));
}

export function readExecutionOrders(
  database: Database,
  integration: Integration,
): IntegrationOrder[] {
  return readExecutionOrderRecords(database, integration).map((record) => record.order);
}

function sameExecutionFill(a: IntegrationOrder, b: IntegrationOrder): boolean {
  return formatDateKey(a.date) === formatDateKey(b.date) &&
    a.ticker.trim().toUpperCase() === b.ticker.trim().toUpperCase() &&
    a.currency.trim().toUpperCase() === b.currency.trim().toUpperCase() &&
    Math.abs(a.quantity - b.quantity) <= 1e-6 &&
    a.price !== null && b.price !== null &&
    Math.abs(a.price - b.price) <= 1e-4;
}

function isIbkrDripCommissionCandidate(order: IntegrationOrder): order is IntegrationOrder & {
  price: number;
  commission: { amount: number; currency: string };
} {
  if (order.quantity <= 0 || order.price === null || !Number.isFinite(order.price) || order.price <= 0) {
    return false;
  }
  if ((order.assetCategory?.toUpperCase() ?? "STK") !== "STK") {
    return false;
  }
  if (!order.commission || order.commission.amount >= 0) {
    return false;
  }
  if (order.commission.currency.trim().toUpperCase() !== order.currency.trim().toUpperCase()) {
    return false;
  }
  const gross = order.quantity * order.price;
  return gross > 0 && Math.abs(Math.abs(order.commission.amount) / gross - 0.001) <= 1e-5;
}

function calendarDayDiff(laterDate: Date, earlierIsoDate: string): number {
  const earlier = Date.parse(`${earlierIsoDate}T00:00:00Z`);
  if (!Number.isFinite(earlier)) return Infinity;
  return Math.round((Date.UTC(laterDate.getUTCFullYear(), laterDate.getUTCMonth(), laterDate.getUTCDate()) - earlier) / 86_400_000);
}

function readIbkrOrders(database: Database, integration: Integration) {
  const flexRecords = readFlexOrderRecords(database, integration);
  const executionRecords = readExecutionOrderRecords(database, integration);
  const latestFlexDate = flexRecords.reduce(
    (latest, { order }) =>
      latest === null || order.date > latest ? order.date : latest,
    null as Date | null,
  );

  const dripExecutions = executionRecords
    .map((record) => record.order)
    .filter((order) => order.reinvestment);
  const usedDripExecutions = new Set<number>();

  let payouts: { date: string; currency: string; amount: number }[] | null = null;
  const usedPayouts = new Set<number>();
  const matchesDividendPayout = (order: IntegrationOrder): boolean => {
    if (!isIbkrDripCommissionCandidate(order)) return false;
    payouts ??= readIbkrNetDividendPayouts(database, integration);
    const currency = order.currency.trim().toUpperCase();
    const spent = order.quantity * order.price - order.commission.amount;
    const oneStep = 0.0001 * order.price * 1.001;
    let bestIndex = -1;
    let bestDiff = Infinity;
    for (const [index, payout] of payouts.entries()) {
      if (usedPayouts.has(index) || payout.currency !== currency) continue;
      const days = calendarDayDiff(order.date, payout.date);
      if (days < 0 || days > 4) continue;
      if (spent > payout.amount + 0.02 || spent + oneStep < payout.amount - 0.02) continue;
      const diff = Math.abs(payout.amount - spent);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) return false;
    usedPayouts.add(bestIndex);
    return true;
  };

  const flexOrders = flexRecords.map(({ order, explicitReinvestment }) => {
    if (order.reinvestment || explicitReinvestment || order.quantity <= 0) return order;
    const matchIndex = dripExecutions.findIndex((exec, index) =>
      !usedDripExecutions.has(index) && sameExecutionFill(exec, order)
    );
    if (matchIndex >= 0) {
      usedDripExecutions.add(matchIndex);
      return { ...order, reinvestment: true as const };
    }
    return matchesDividendPayout(order) ? { ...order, reinvestment: true as const } : order;
  });

  // Stored rows already have unique Flex trade keys or execution IDs. Equal
  // dates, quantities and prices do not mean two fills are the same trade.
  const merged = [...flexOrders, ...readIbkrStockGrants(database, integration)];
  for (const { order, explicitExchange } of executionRecords) {
    if (latestFlexDate && order.date <= latestFlexDate) {
      continue;
    }

    merged.push(
      !order.reinvestment && !explicitExchange && matchesDividendPayout(order)
        ? { ...order, reinvestment: true as const }
        : order,
    );
  }

  return merged.sort(
    (a, b) => a.date.getTime() - b.date.getTime(),
  );
}

export async function readIbkrAccountSnapshot(
  api: IBApi,
  accountId: string,
  timeoutMs: number,
): Promise<IbkrAccountSnapshot> {
  const requestId = 91_000;
  const values = new Map<string, { value: number; currency: string }>();
  let rejectRequest!: (error: Error) => void;
  let resolveRequest!: () => void;
  const onSummary = (
    id: number,
    account: string,
    tag: string,
    value: string,
    currency: string,
  ) => {
    if (id !== requestId || account !== accountId) return;
    if (
      !value.trim() || !Number.isFinite(Number(value)) ||
      Number(value) === Number.MAX_VALUE
    ) {
      rejectRequest(
        new Error(`IBKR account summary returned an invalid ${tag}`),
      );
      return;
    }
    values.set(tag, { value: Number(value), currency: currency.toUpperCase() });
  };
  const onEnd = (id: number) => {
    if (id === requestId) resolveRequest();
  };
  const onError = (error: unknown, code?: number, id?: number) => {
    if (isIbkrStatusMessage(code) || isForeignIbkrError(id, requestId)) return;
    rejectRequest(normalizeError(error, code));
  };
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        resolveRequest = resolve;
        rejectRequest = reject;
        api.on(EventName.accountSummary, onSummary);
        api.on(EventName.accountSummaryEnd, onEnd);
        api.on(EventName.error, onError);
        api.reqAccountSummary(
          requestId,
          "All",
          "NetLiquidation,TotalCashValue",
        );
      }),
      timeoutMs,
      "Timed out waiting for IBKR account net liquidation and cash",
    );
  } finally {
    api.off(EventName.accountSummary, onSummary);
    api.off(EventName.accountSummaryEnd, onEnd);
    api.off(EventName.error, onError);
    api.cancelAccountSummary(requestId);
  }
  const nav = values.get("NetLiquidation"), cash = values.get("TotalCashValue");
  if (
    !nav || !cash || nav.currency !== cash.currency ||
    !/^[A-Z]{3}$/.test(nav.currency)
  ) {
    throw new Error(
      "IBKR account summary is missing matching base-currency net liquidation and total cash",
    );
  }
  return {
    accountId,
    currency: nav.currency,
    totalValue: nav.value,
    cash: cash.value,
  };
}

export async function readIbkrCashBalances(
  api: IBApi,
  accountId: string,
  timeoutMs: number,
) {
  const balances: Record<string, number> = {};
  let resolveRequest!: () => void, rejectRequest!: (error: Error) => void;
  const onValue = (
    key: string,
    value: string,
    currency: string,
    account: string,
  ) => {
    if (
      account !== accountId || key !== "CashBalance" ||
      !/^[A-Z]{3}$/.test(currency)
    ) return;
    if (
      !value.trim() || !Number.isFinite(Number(value)) ||
      Number(value) === Number.MAX_VALUE
    ) {
      rejectRequest(new Error("IBKR returned invalid native cash"));
    } else balances[currency] = Number(value);
  };
  const onEnd = (account: string) => {
    if (account === accountId) resolveRequest();
  };
  const onError = (error: unknown, code?: number, id?: number) => {
    if (isIbkrStatusMessage(code) || isForeignIbkrError(id)) return;
    rejectRequest(normalizeError(error, code));
  };
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        resolveRequest = resolve;
        rejectRequest = reject;
        api.on(EventName.updateAccountValue, onValue);
        api.on(EventName.accountDownloadEnd, onEnd);
        api.on(EventName.error, onError);
        api.reqAccountUpdates(true, accountId);
      }),
      timeoutMs,
      "Timed out waiting for IBKR cash by currency",
    );
  } finally {
    api.off(EventName.updateAccountValue, onValue);
    api.off(EventName.accountDownloadEnd, onEnd);
    api.off(EventName.error, onError);
    api.reqAccountUpdates(false, accountId);
  }
  if (!Object.keys(balances).length) {
    throw new Error("IBKR returned no cash balances by currency");
  }
  return balances;
}

export async function enrichContractIdentity(
  database: Database,
  api: IBApi,
  positions: IbkrPortfolioPosition[],
  timeoutMs: number,
) {
  database.exec(
    "CREATE TABLE IF NOT EXISTS ibkr_contract_identities(con_id INTEGER PRIMARY KEY,payload TEXT NOT NULL)",
  );
  for (let offset = 0; offset < positions.length; offset += 3) {
    await Promise.all(
      positions.slice(offset, offset + 3).map(async (position) => {
        if (!position.conId || position.assetCategory !== "STK") return;
        const cached = database.prepare(
          "SELECT payload FROM ibkr_contract_identities WHERE con_id=?",
        ).get(position.conId) as { payload: string } | undefined;
        let identity: { exchange?: string; isin?: string };
        if (cached) identity = JSON.parse(cached.payload);
        else {
          const requestId = position.conId;
          identity = await new Promise((resolve, reject) => {
            let found: { exchange?: string; isin?: string } | undefined;
            const cleanup = () => {
              clearTimeout(timer);
              api.off(EventName.contractDetails, onDetails);
              api.off(EventName.contractDetailsEnd, onEnd);
              api.off(EventName.error, onError);
            };
            const timer = setTimeout(() => {
              cleanup();
              reject(
                new Error(
                  `IBKR contract identity unavailable for ${position.ticker}`,
                ),
              );
            }, timeoutMs);
            const onDetails = (
              id: number,
              details: {
                contract: Contract;
                secIdList?: { tag: string; value: string }[];
              },
            ) => {
              if (id !== requestId) return;
              found = {
                exchange: details.contract.primaryExch ??
                  details.contract.exchange,
                isin: details.secIdList?.find((item) => item.tag === "ISIN")
                  ?.value,
              };
            };
            const onEnd = (id: number) => {
              if (id !== requestId) return;
              cleanup();
              if (!found?.exchange) {
                reject(
                  new Error(
                    `IBKR contract identity unavailable for ${position.ticker}`,
                  ),
                );
              } else resolve(found);
            };
            const onError = (error: unknown, code?: number, id?: number) => {
              if (isIbkrStatusMessage(code)) return;
              if (id !== undefined && id >= 0 && id !== requestId) return;
              cleanup();
              reject(normalizeError(error, code));
            };
            api.on(EventName.error, onError);
            api.on(EventName.contractDetails, onDetails);
            api.on(EventName.contractDetailsEnd, onEnd);
            api.reqContractDetails(requestId, { conId: position.conId });
          });
          database.prepare(
            "INSERT OR REPLACE INTO ibkr_contract_identities VALUES(?,?)",
          ).run(position.conId, JSON.stringify(identity));
        }
        if (identity.exchange) position.exchange = identity.exchange;
        if (identity.isin) position.isin = identity.isin;
      }),
    );
  }
}

// Recovery verifies the socket API independently of HTTP health. A broken
// health URL must never cause a restart of an otherwise working broker.
export async function probeIbkrApi(integration: Integration) {
  const { config } = getConnectionConfig(integration);
  const api = await connectIbkrOnce({
    ...config,
    clientId: 10_000 +
      crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000_000,
  });
  try {
    await getManagedAccount(api, { ...config, accountId: undefined });
  } finally {
    api.disconnect();
  }
}

export const ibkrAdapter: IntegrationAdapter = {
  async fetchAccountPerformance(
    database,
    integration,
    _positions,
    orders,
    options,
  ) {
    const { config } = getConnectionConfig(integration);
    const snapshot = await ibkrSessions.run(config, async (api) => {
      const accountId = await getManagedAccount(api, config);
      const [snapshot, cashByCurrency] = await Promise.all([
        readIbkrAccountSnapshot(api, accountId, config.timeoutMs),
        readIbkrCashBalances(api, accountId, config.timeoutMs),
      ]);
      return { ...snapshot, cashByCurrency };
    });
    const account = await fetchIbkrAccountPerformance(
      database,
      integration,
      snapshot,
      undefined,
      options,
    );
    return reconcileIbkrPendingCash(account, orders);
  },
  async fetchPortfolio(database: Database, integration: Integration) {
    const { config } = getConnectionConfig(integration);
    return await ibkrSessions.run(config, async (api) => {
      const accountId = await getManagedAccount(api, config);
      const positions = await getAccountPortfolio(
        api,
        integration,
        accountId,
        config,
      );
      const [, positionsWithDailyPnl] = await Promise.all([
        enrichContractIdentity(database, api, positions, config.timeoutMs),
        enrichPortfolioWithDailyPnl(api, positions, accountId),
      ]);
      // Identity enrichment mutates the original positions. Copy its fields only
      // after both requests complete so the P/L result retains exchange/ISIN.
      return enrichPortfolioWithOrders(
        positionsWithDailyPnl.map((position, index) => ({
          ...positions[index],
          dailyPnl: position.dailyPnl,
          dailyPnlBaseline: position.dailyPnlBaseline,
          dailyPnlPercentage: position.dailyPnlPercentage,
        })),
        readIbkrOrders(database, integration),
      );
    });
  },

  async fetchOrderHistory(database: Database, integration: Integration, options) {
    if (options?.refresh || options?.recent) await syncIntegrationExecutions(database, integration, !!options?.refresh);
    return readIbkrOrders(database, integration);
  },

  async probe(integration: Integration) {
    const { config } = getConnectionConfig(integration);
    await ibkrSessions.run(config, async (api) => {
      await getManagedAccount(api, config);
    });
  },
};
