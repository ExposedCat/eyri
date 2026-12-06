import { EventName, IBApi, SecType } from "@stoqey/ib";
import type { Integration } from "../../database/integration.ts";
import { logFetch } from "../../../utils/fetch_logging.ts";
import { UserFacingError } from "../../../utils/user_error.ts";
import { getIbkrHostPort, parseIbkrCredentials } from "./credentials.ts";
import { assertGatewayReady } from "./gateway.ts";
import { isIbkrStatusMessage } from "./connection.ts";
import { type ReportGatewayRecovery, retryIbkrReport } from "./recovery.ts";

export type StockQuote = {
  price?: number;
  delayed: boolean;
  frozen: boolean;
  previousClose: boolean;
  error?: string;
};

const LAST = 4;
const CLOSE = 9;
const DELAYED_LAST = 68;
const DELAYED_CLOSE = 75;

export async function fetchIntegratedIbkrStockQuotes(
  integrations: Integration[],
  tickers: string[],
  fetchQuotes = fetchIbkrStockQuotes,
  report?: ReportGatewayRecovery,
) {
  let results = await Promise.allSettled(
    integrations.map((integration) => fetchQuotes(integration, tickers)),
  );
  if (report && results.some((result) => result.status === "rejected") &&
    tickers.some((ticker) => !results.some((result) =>
      result.status === "fulfilled" && result.value.get(ticker)?.price !== undefined
    ))) {
    results = await Promise.allSettled(results.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      const integration = integrations[index];
      return retryIbkrReport(integration, result.reason, () => fetchQuotes(integration, tickers), report);
    }));
  }
  const quotes = new Map<string, StockQuote>();
  const quality = (quote: StockQuote) =>
    (quote.price === undefined ? 0 : 8) + Number(!quote.delayed) * 4 +
    Number(!quote.frozen) * 2 + Number(!quote.previousClose);
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const [ticker, quote] of result.value) {
      const current = quotes.get(ticker);
      if (!current || quality(quote) > quality(current)) {
        quotes.set(ticker, quote);
      }
    }
  }
  if (
    integrations.length &&
    results.every((result) => result.status === "rejected")
  ) {
    const failures: unknown[] = results.map((result) => result.reason);
    const messages = new Set(failures.flatMap((error) =>
      error instanceof UserFacingError ? [error.userMessage] : []
    ));
    const summary = "Prices unavailable from all IBKR integrations.";
    const action = messages.size ? [...messages].join("\n") : "Retry.";
    throw new UserFacingError(`${summary} ${action}`, {
      cause: new AggregateError(failures, summary),
    });
  }
  return quotes;
}

export async function fetchIbkrStockQuotes(
  integration: Integration,
  tickers: string[],
  createApi = (host: string, port: number) => new IBApi({ host, port }),
) {
  const operation = `IBKR stock quotes integration=${integration.id} tickers=${
    [...new Set(tickers)].join(",")
  }`;
  return logFetch(operation, async () => {
    const credentials = parseIbkrCredentials(integration.credentials);
    const { host, port } = getIbkrHostPort(credentials.instanceUrl);
    const quotes = new Map<string, StockQuote>();
    const symbols = [...new Set(tickers)];
    if (!symbols.length) return quotes;
    await assertGatewayReady(host);
    const api = createApi(host, port);
    let connectionError: Error | undefined;
    const onError = (error: Error, code: number, requestId: number) => {
      if (
        (requestId === undefined || requestId < 0) &&
        !isIbkrStatusMessage(code)
      ) {
        connectionError = error;
      }
    };
    api.on(EventName.error, onError);
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          api.off(EventName.nextValidId, onReady);
          api.off(EventName.error, onConnectError);
          api.off(EventName.disconnected, onDisconnected);
          if (error) reject(error);
          else resolve();
        };
        const onReady = () => finish();
        const onDisconnected = () =>
          finish(new Error("IBKR Gateway disconnected."));
        const onConnectError = (error: Error, code: number) => {
          if (!isIbkrStatusMessage(code)) finish(error);
        };
        const timer = setTimeout(
          () => finish(new Error("Timed out connecting to IBKR Gateway.")),
          credentials.timeoutMs,
        );
        api.on(EventName.nextValidId, onReady);
        api.on(EventName.error, onConnectError);
        api.on(EventName.disconnected, onDisconnected);
        try {
          api.connect(
            10_000 +
              crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000_000,
          );
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      api.reqMarketDataType(4);
      for (let offset = 0; offset < symbols.length; offset += 20) {
        const batch = symbols.slice(offset, offset + 20);
        const ticks = new Map<number, Map<number, number>>();
        const quoteById = new Map<number, StockQuote>();
        const deferredErrors = new Map<number, string>();
        batch.forEach((ticker, index) => {
          const requestId = offset + index + 1;
          const quote: StockQuote = {
            delayed: true,
            frozen: true,
            previousClose: false,
          };
          quotes.set(ticker, quote);
          quoteById.set(requestId, quote);
          ticks.set(requestId, new Map());
        });
        let finishBatch!: () => void;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        const checkComplete = () => {
          const complete = [...quoteById].every(([id, quote]) => {
            const values = ticks.get(id) ?? new Map<number, number>();
            return values.has(LAST) || values.has(DELAYED_LAST) ||
              values.has(CLOSE) || values.has(DELAYED_CLOSE) || quote.error;
          });
          // A short grace period allows last/type ticks to follow a close tick.
          // No batch waits the full timeout after all symbols have answered.
          if (complete && settleTimer === undefined) {
            settleTimer = setTimeout(finishBatch, 150);
          }
        };
        const onPrice = (
          requestId: number,
          tickType: number,
          price: number,
        ) => {
          if (Number.isFinite(price) && price > 0 && price < Number.MAX_VALUE) {
            ticks.get(requestId)?.set(tickType, price);
            checkComplete();
          }
        };
        const onType = (requestId: number, dataType: number) => {
          const quote = quoteById.get(requestId);
          if (quote) {
            quote.delayed = dataType === 3 || dataType === 4;
            quote.frozen = dataType === 2 || dataType === 4;
          }
        };
        const onQuoteError = (
          error: Error,
          code: number,
          requestId: number,
        ) => {
          if (isIbkrStatusMessage(code) || code === 10167) return;
          const quote = quoteById.get(requestId);
          if (!quote) return;
          if (code === 10089) {
            deferredErrors.set(requestId, error.message);
            return;
          }
          quote.error = error.message;
          checkComplete();
        };
        let batchTimer: ReturnType<typeof setTimeout> | undefined;
        const batchReady = new Promise<void>((resolve) => {
          finishBatch = resolve;
          batchTimer = setTimeout(resolve, credentials.timeoutMs);
        });
        const onDisconnect = () => {
          connectionError = new Error(
            "IBKR Gateway disconnected while reading prices.",
          );
          finishBatch();
        };
        api.on(EventName.disconnected, onDisconnect);
        api.on(EventName.tickPrice, onPrice);
        api.on(EventName.marketDataType, onType);
        api.on(EventName.error, onQuoteError);
        try {
          for (const [index, ticker] of batch.entries()) {
            api.reqMktData(
              offset + index + 1,
              {
                symbol: ticker,
                secType: SecType.STK,
                exchange: "SMART",
                currency: "USD",
              },
              "",
              false,
              false,
            );
          }
          await batchReady;
        } finally {
          clearTimeout(batchTimer);
          clearTimeout(settleTimer);
          api.off(EventName.disconnected, onDisconnect);
          api.off(EventName.tickPrice, onPrice);
          api.off(EventName.marketDataType, onType);
          api.off(EventName.error, onQuoteError);
          for (const requestId of quoteById.keys()) {
            api.cancelMktData(requestId);
          }
        }
        for (const [requestId, quote] of quoteById) {
          const values = ticks.get(requestId) ?? new Map<number, number>();
          const last = values.get(LAST) ?? values.get(DELAYED_LAST);
          const close = values.get(CLOSE) ?? values.get(DELAYED_CLOSE);
          quote.price = last ?? close;
          quote.previousClose = last === undefined && close !== undefined;
          if (quote.price !== undefined) delete quote.error;
          else {
            quote.error ??= deferredErrors.get(requestId) ??
              connectionError?.message ??
              "No price returned by IBKR.";
          }
        }
      }
      return quotes;
    } finally {
      api.disconnect();
      api.off(EventName.error, onError);
    }
  });
}
