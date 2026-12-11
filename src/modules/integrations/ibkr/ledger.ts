import type { Integration } from "../../database/integration.ts";
import type { Database } from "../../database/setup.ts";
import type { AccountPerformanceOptions, IntegrationAccountPerformance } from "../types.ts";
import {
  type FlexStatementRange,
  getFlexStatementRange,
  getXmlElements,
  flexDetailLevel,
  selectFlexDetailRows,
  parseDate,
} from "./flex.ts";
import { parseIbkrCredentials } from "./credentials.ts";
import { UserFacingError } from "../../../utils/user_error.ts";

type Attributes = Record<string, string>;
const configurationError =
  "IBKR funding requires an XML Activity Flex Query with Account Information (Account ID, Currency, Date Opened, Date Funded), Cash Transactions (Account ID, Currency, FX Rate to Base, Report Date, Date/Time, Amount, Type, Transaction ID), Cash Report (Base Currency Summary, deposits, withdrawals, starting/ending cash) and Change in NAV (starting value, deposits/withdrawals). The configured query only supplies trades or omits required funding fields.";
function requiredNumber(value: string | undefined, field: string) {
  if (value === undefined || !value.trim() || !Number.isFinite(Number(value))) {
    throw new UserFacingError(`IBKR omitted ${field}. Add it to the Activity Flex query.`,
      { detail: `IBKR funding report is missing ${field}. ${configurationError}` });
  }
  return Number(value);
}
function requiredDate(value: string | undefined, field: string) {
  const result = parseDate(value ?? null);
  const normalized = value?.match(/^(\d{4}-\d{2}-\d{2}|\d{8})/)?.[1].replaceAll(
    "-",
    "",
  );
  if (
    !result || !Number.isFinite(+result) ||
    result.toISOString().slice(0, 10).replaceAll("-", "") !== normalized
  ) {
    throw new UserFacingError(`IBKR ${value ? `sent date “${value.slice(0, 20)}”` : "omitted the date"} for ${field}. Check the Activity Flex date format.`,
      { detail: `IBKR funding report is missing a valid ${field}. ${configurationError}` });
  }
  return result;
}
function one(rows: { attrs: Attributes }[], field: string): Attributes {
  if (rows.length !== 1) {
    throw new UserFacingError(rows.length === 0
      ? `IBKR omitted ${field}. Enable it in Activity Flex.`
      : `IBKR returned ${rows.length} ${field}s. Select one account; disable segment totals.`,
      { detail: `IBKR funding requires exactly one ${field} for the selected account. ${configurationError}` });
  }
  return rows[0].attrs;
}
export type IbkrFundingBatch = {
  accountId: string;
  currency: string;
  openedAt: string;
  fundedAt?: string;
  from: string;
  through: string;
  deposits: number;
  withdrawals: number;
  fundingHistory: { date: string; amount: number }[];
  cashHistory: NonNullable<IntegrationAccountPerformance["cashHistory"]>;
  startingCash: number;
  endingCash: number;
  startingValue: number;
  startingCashByCurrency?: Record<string, number>;
  endingCashByCurrency?: Record<string, number>;
};
export function parseIbkrFundingBatch(
  xml: string,
  range: { from: Date; to: Date },
  accountId?: string,
): IbkrFundingBatch {
  if (!/<FlexQueryResponse\b[^>]*\btype=["']AF["']/.test(xml)) {
    throw new Error(configurationError);
  }
  const statements = [
    ...xml.matchAll(/<FlexStatement\b([^>]*)>([\s\S]*?)<\/FlexStatement>/g),
  ];
  const selected = statements.filter((match) => {
    const attrs = getXmlElements(`<FlexStatement ${match[1]}>`, [
      "FlexStatement",
    ])[0]?.attrs;
    return !accountId || attrs?.accountId === accountId;
  });
  if (selected.length !== 1) {
    throw new Error(
      "IBKR funding query must include exactly the Gateway account; select it in the Flex Query settings",
    );
  }
  const [statement] = selected;
  const header = one(
    getXmlElements(`<FlexStatement ${statement[1]}>`, ["FlexStatement"]),
    "statement",
  );
  const body = statement[2];
  const from = requiredDate(header.fromDate, "statement fromDate");
  const through = requiredDate(header.toDate, "statement toDate");
  const info = one(
    getXmlElements(body, ["AccountInformation"]),
    "Account Information row",
  );
  if (
    !header.accountId || (info.accountId && header.accountId !== info.accountId)
  ) throw new Error("IBKR funding account identity mismatch");
  const openedAt = requiredDate(info.dateOpened, "account dateOpened");
  const fundedAt = info.dateFunded?.trim()
    ? requiredDate(info.dateFunded, "account dateFunded")
    : undefined;
  if (fundedAt && (fundedAt < openedAt || fundedAt > through)) {
    throw new Error("IBKR account funding date is outside its lifetime");
  }
  const currency = info.currency?.toUpperCase();
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error(configurationError);
  }
  const historyStart = fundedAt ?? openedAt;
  const expectedFrom = range.from > historyStart ? range.from : historyStart;
  if (
    from > expectedFrom || through < range.to || through > range.to ||
    from < range.from
  ) {
    throw new Error(
      "IBKR funding query returned a truncated or overlapping period; enable custom date ranges",
    );
  }
  if (!/<CashTransactions\b/.test(body)) throw new Error(configurationError);
  const nav = one(getXmlElements(body, ["ChangeInNAV"]), "Change in NAV row");
  const cashRows = getXmlElements(body, ["CashReportCurrency"]);
  const cash = one(
    cashRows.filter((r) => r.attrs.currency === "BASE_SUMMARY")
      .concat(
        cashRows.some((r) => r.attrs.currency === "BASE_SUMMARY")
          ? []
          : cashRows.filter((r) => r.attrs.currency === currency),
      ),
    "base-currency Cash Report row",
  );
  for (const attrs of [info, nav, cash]) {
    if (attrs.accountId && attrs.accountId !== header.accountId) {
      throw new Error("IBKR funding account identity mismatch");
    }
  }
  // Account/security transfers are separate from cash deposits in IBKR's NAV
  // totals. Without their contribution basis, treating them as P/L is unsafe.
  for (
    const [attrs, fields] of [
      [nav, [
        "assetTransfers",
        "internalCashTransfers",
        "paxosTransfers",
        "excessFundSweep",
        "linkingAdjustments",
      ]],
      [cash, [
        "accountTransfers",
        "internalTransfers",
        "paxosTransfers",
        "excessFundSweep",
        "linkingAdjustments",
      ]],
    ] as const
  ) {
    for (const field of fields) {
      if (
        attrs[field] !== undefined &&
        Math.abs(requiredNumber(attrs[field], field)) > .005
      ) {
        throw new Error(
          "IBKR security/account transfers require verified contribution values before an account return can be calculated",
        );
      }
    }
  }
  // Grants are awards, not money moved into the account by its owner. Their
  // value stays in account gain (NAV minus net deposits), like other income;
  // they do not change the cash ledger or external contributions.
  if (nav.grantActivity !== undefined) requiredNumber(nav.grantActivity, "grant activity");
  const externalTypes = new Set([
    "Deposits/Withdrawals",
    "Deposits & Withdrawals",
    "Deposit",
    "Withdrawal",
  ]);
  // Income and costs stay in account P/L; they are not new external funding.
  const otherTypes = new Set([
    "Dividends",
    "Withholding Tax",
    "Broker Interest Paid",
    "Broker Interest Received",
    "Other Fees",
    "Other Income",
    "Payment In Lieu Of Dividends",
    "Bond Interest Paid",
    "Bond Interest Received",
    "Transaction Tax",
    "Commission Adjustments",
    "Sales Tax",
  ]);
  const seen = new Map<string, string>();
  let deposits = 0, withdrawals = 0;
  const fundingHistory: { date: string; amount: number }[] = [];
  const cashHistory: NonNullable<IntegrationAccountPerformance["cashHistory"]> = [];
  const cashTransactions = getXmlElements(body, ["CashTransaction"]);
  const detailTransactions = selectFlexDetailRows(cashTransactions, "DETAIL", "Cash Transactions");
  const detailAttrs = new Set(detailTransactions.map(row => row.attrs));
  for (const { attrs } of cashTransactions) {
    const level = flexDetailLevel(attrs);
    if (level !== "SUMMARY" && !detailAttrs.has(attrs)) continue;
    const cashAccount = level === "SUMMARY" && attrs.accountId === "-"
      ? header.accountId : attrs.accountId ?? header.accountId;
    if (cashAccount !== header.accountId) {
      throw new Error(
        "IBKR funding contains another account's cash transaction",
      );
    }
    if (level === "SUMMARY") {
      // Flex can emit daily summaries alongside their transactions. Accept a
      // summary only when its unique detail rows independently reproduce it.
      // Never count both, or accept a summary-only cash ledger.
      const at = requiredDate(attrs.reportDate ?? attrs.dateTime, "cash transaction report date");
      const details = new Map<string, number>();
      for (const { attrs: detail } of detailTransactions) {
        if (detail.type !== attrs.type ||
          detail.currency !== attrs.currency ||
          (detail.accountId ?? header.accountId) !== cashAccount) continue;
        const id = detail.transactionID ?? detail.transactionId;
        if (id && +requiredDate(detail.reportDate ?? detail.dateTime, "cash transaction report date") === +at) {
          details.set(id, requiredNumber(detail.amount, "cash transaction amount"));
        }
      }
      if (!details.size || Math.abs([...details.values()].reduce((sum, amount) => sum + amount, 0) -
        requiredNumber(attrs.amount, "cash summary amount")) > .02) {
        throw new Error("IBKR Cash Transactions summary is missing matching detail rows; include DETAIL rows in the Flex Query.");
      }
      continue;
    }
    if (!otherTypes.has(attrs.type) && !externalTypes.has(attrs.type)) {
      throw new Error(
        `Unsupported IBKR cash transaction type: ${attrs.type || "missing"}`,
      );
    }
    // Statement membership uses the broker's report date. A late-night
    // transaction can have a timestamp on the preceding calendar day.
    const at = requiredDate(
      attrs.reportDate ?? attrs.dateTime,
      "cash transaction report date",
    );
    if (at < from || at > through) {
      throw new Error(
        "IBKR funding cash transaction is outside the report period",
      );
    }
    const id = attrs.transactionID ?? attrs.transactionId;
    if (!id) {
      throw new Error(
        `IBKR funding transaction ID is missing. ${configurationError}`,
      );
    }
    const serialized = JSON.stringify(attrs);
    if (seen.has(id)) {
      if (seen.get(id) !== serialized) {
        throw new Error("Conflicting IBKR funding transactions");
      }
      continue;
    }
    seen.set(id, serialized);
    const native = requiredNumber(attrs.amount, "cash transaction amount");
    if (!/^[A-Z]{3}$/.test(attrs.currency)) throw new Error("Invalid IBKR cash transaction currency");
    cashHistory.push({ date: at.toISOString().slice(0, 10), currency: attrs.currency,
      amount: native, type: attrs.type, reference: id });
    if (otherTypes.has(attrs.type)) continue;
    const rate = attrs.currency === currency
      ? 1
      : requiredNumber(attrs.fxRateToBase, "cash transaction FX Rate to Base");
    if (!attrs.currency || rate <= 0) {
      throw new Error("Invalid IBKR funding currency conversion");
    }
    const amount = native * rate;
    fundingHistory.push({ date: at.toISOString().slice(0, 10), amount });
    if (amount >= 0) deposits += amount;
    else withdrawals -= amount;
  }
  // Cross-check against independent broker totals; filtered/partial transaction
  // sections must never silently turn into zero lifetime contributions.
  const net = deposits - withdrawals;
  const navFunding = requiredNumber(
    nav.depositsWithdrawals,
    "Change in NAV depositsWithdrawals",
  );
  const cashDeposits = requiredNumber(cash.deposits, "Cash Report deposits");
  const cashWithdrawals = Math.abs(
    requiredNumber(cash.withdrawals, "Cash Report withdrawals"),
  );
  const close = (a: number, b: number) => Math.abs(a - b) <= .02;
  if (
    !close(net, navFunding) || !close(deposits, cashDeposits) ||
    !close(withdrawals, cashWithdrawals)
  ) {
    throw new UserFacingError(!close(net, navFunding)
      ? `IBKR funding: entries ${net.toFixed(2)}, NAV ${navFunding.toFixed(2)}. Remove Flex filters.`
      : `IBKR deposits ${deposits.toFixed(2)}/${cashDeposits.toFixed(2)}, withdrawals ${withdrawals.toFixed(2)}/${cashWithdrawals.toFixed(2)} (entries/statement). Remove Flex filters.`,
      { detail: "IBKR funding transactions do not reconcile with Cash Report and Change in NAV; remove report filters and include all funding transactions" });
  }
  for (const { attrs } of getXmlElements(body, ["Transfer"])) {
    if (
      requiredNumber(attrs.quantity ?? "0", "transfer quantity") !== 0 ||
      requiredNumber(
          attrs.cashTransfer ?? attrs.cashAmount ?? "0",
          "cash transfer amount",
        ) !== 0
    ) {
      throw new Error(
        "IBKR security/account transfers require verified contribution values before an account return can be calculated",
      );
    }
  }
  const startingCashByCurrency: Record<string, number> = {};
  const endingCashByCurrency: Record<string, number> = {};
  for (
    const { attrs } of cashRows.filter(({ attrs }) =>
      /^[A-Z]{3}$/.test(attrs.currency)
    )
  ) {
    if (attrs.accountId && attrs.accountId !== header.accountId) {
      throw new Error("IBKR funding account identity mismatch");
    }
    if (attrs.currency in endingCashByCurrency) {
      throw new Error(
        "IBKR Cash Report must exclude segments and MTD/YTD breakout",
      );
    }
    startingCashByCurrency[attrs.currency] = requiredNumber(
      attrs.startingCash,
      "native starting cash",
    );
    endingCashByCurrency[attrs.currency] = requiredNumber(
      attrs.endingCash,
      "native ending cash",
    );
  }
  return {
    accountId: header.accountId,
    currency,
    openedAt: openedAt.toISOString(),
    ...(fundedAt ? { fundedAt: fundedAt.toISOString() } : {}),
    from: from.toISOString(),
    through: through.toISOString(),
    deposits,
    withdrawals,
    fundingHistory,
    cashHistory,
    startingCash: requiredNumber(cash.startingCash, "starting cash"),
    endingCash: requiredNumber(cash.endingCash, "ending cash"),
    startingValue: requiredNumber(nav.startingValue, "starting account value"),
    ...(Object.keys(endingCashByCurrency).length
      ? { startingCashByCurrency, endingCashByCurrency }
      : {}),
  };
}

export type IbkrAccountSnapshot = {
  accountId: string;
  currency: string;
  totalValue: number;
  cash: number;
  cashByCurrency?: Record<string, number>;
};
function cashMatches(a: Record<string, number>, b: Record<string, number>) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (currency) =>
      Number.isFinite(a[currency] ?? 0) && Number.isFinite(b[currency] ?? 0) &&
      Math.abs((a[currency] ?? 0) - (b[currency] ?? 0)) <= .02,
  );
}
export function ensureIbkrFundingSchema(database: Database) {
  database.exec(`CREATE TABLE IF NOT EXISTS ibkr_funding_batches (
    integration_id INTEGER NOT NULL, query_id TEXT NOT NULL, from_date TEXT NOT NULL,
    to_date TEXT NOT NULL, payload TEXT NOT NULL, fetched_at REAL NOT NULL,
    PRIMARY KEY (integration_id, query_id, from_date, to_date))`);
}

export function readLatestIbkrFundingBatch(database: Database, integration: Integration, now = new Date()) {
  ensureIbkrFundingSchema(database);
  const credentials = parseIbkrCredentials(integration.credentials);
  const rows = database.prepare(
    "SELECT payload FROM ibkr_funding_batches WHERE integration_id=? AND query_id=? AND to_date<=? ORDER BY to_date DESC,fetched_at DESC",
  ).all(integration.id, credentials.fundingFlexQueryId ?? credentials.flexQueryId, now.toISOString()) as { payload: string }[];
  for (const row of rows) {
    const batch = JSON.parse(row.payload) as IbkrFundingBatch;
    if (Array.isArray(batch.cashHistory)) return batch;
  }
}

export function readIbkrNetDividendPayouts(
  database: Database,
  integration: Integration,
): { date: string; currency: string; amount: number }[] {
  ensureIbkrFundingSchema(database);
  const credentials = parseIbkrCredentials(integration.credentials);
  const queryId = credentials.fundingFlexQueryId ?? credentials.flexQueryId;
  if (!queryId) return [];
  const rows = database.prepare(
    "SELECT payload FROM ibkr_funding_batches WHERE integration_id=? AND query_id=?",
  ).all(integration.id, queryId) as { payload: string }[];
  const dividendTypes = new Set(["Dividends", "Payment In Lieu Of Dividends"]);
  const entries = new Map<string, { date: string; currency: string; amount: number; type: string; refNum: number | null }>();
  for (const row of rows) {
    const batch = JSON.parse(row.payload) as IbkrFundingBatch;
    for (const item of batch.cashHistory ?? []) {
      if (!dividendTypes.has(item.type) && item.type !== "Withholding Tax") continue;
      const key = item.reference ?? `${item.date}:${item.currency}:${item.type}:${item.amount}`;
      if (entries.has(key)) continue;
      const parsedRef = item.reference && /^\d+$/.test(item.reference) ? Number(item.reference) : null;
      entries.set(key, {
        date: item.date,
        currency: item.currency.trim().toUpperCase(),
        amount: item.amount,
        type: item.type,
        refNum: parsedRef,
      });
    }
  }
  const byDayCurrency = new Map<string, {
    date: string;
    currency: string;
    dividends: { amount: number; refNum: number | null }[];
    taxes: { amount: number; refNum: number | null }[];
  }>();
  for (const item of entries.values()) {
    const key = `${item.date}:${item.currency}`;
    let bucket = byDayCurrency.get(key);
    if (!bucket) {
      bucket = { date: item.date, currency: item.currency, dividends: [], taxes: [] };
      byDayCurrency.set(key, bucket);
    }
    if (dividendTypes.has(item.type)) bucket.dividends.push({ amount: item.amount, refNum: item.refNum });
    else bucket.taxes.push({ amount: item.amount, refNum: item.refNum });
  }
  const payouts: { date: string; currency: string; amount: number }[] = [];
  for (const bucket of byDayCurrency.values()) {
    const totalDiv = bucket.dividends.reduce((sum, entry) => sum + entry.amount, 0);
    const totalTax = bucket.taxes.reduce((sum, entry) => sum + entry.amount, 0);
    if (bucket.dividends.length === 1) {
      const net = totalDiv + totalTax;
      if (net > 0) payouts.push({ date: bucket.date, currency: bucket.currency, amount: net });
      continue;
    }
    const remainingTaxes = [...bucket.taxes];
    for (const div of bucket.dividends) {
      if (div.amount <= 0) continue;
      let bestIndex = -1;
      let bestDistance = Infinity;
      for (const [index, tax] of remainingTaxes.entries()) {
        if (tax.amount >= 0 || Math.abs(tax.amount) / div.amount > 0.36) continue;
        const distance = div.refNum !== null && tax.refNum !== null ? Math.abs(tax.refNum - div.refNum) : index;
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = index;
        }
      }
      const matchedTax = bestIndex >= 0 ? remainingTaxes.splice(bestIndex, 1)[0].amount : 0;
      const net = div.amount + matchedTax;
      if (net > 0) payouts.push({ date: bucket.date, currency: bucket.currency, amount: net });
    }
  }
  return payouts;
}

function fundingRanges(metadata: IbkrFundingBatch, latestRange: FlexStatementRange) {
  const start = new Date(metadata.fundedAt ?? metadata.openedAt);
  if (start >= latestRange.from) return [latestRange];
  // Full years start at first funding, keeping late-night funding and its
  // report day together. Historical ranges remain stable as new days arrive.
  const ranges: FlexStatementRange[] = [];
  for (let from = start; from <= latestRange.to;) {
    if (ranges.length >= 100) throw new Error("IBKR funding history exceeds 100 annual statements");
    const to = new Date(Math.min(+latestRange.to, +from + 364 * 86_400_000));
    ranges.push({ from, to });
    from = new Date(+to + 86_400_000);
  }
  return ranges.reverse();
}

export function getIbkrFundingSyncRanges(database: Database, integration: Integration, now = new Date()) {
  const latestRange = getFlexStatementRange(0, now);
  const metadata = readLatestIbkrFundingBatch(database, integration, now);
  return metadata ? fundingRanges(metadata, latestRange) : [latestRange];
}

export function cacheIbkrFundingBatch(database: Database, integration: Integration, range: FlexStatementRange, xml: string, now = new Date()) {
  ensureIbkrFundingSchema(database);
  const credentials = parseIbkrCredentials(integration.credentials);
  const batch = parseIbkrFundingBatch(xml, range, credentials.accountId);
  database.prepare("INSERT OR REPLACE INTO ibkr_funding_batches VALUES (?,?,?,?,?,?)").run(
    integration.id, credentials.fundingFlexQueryId ?? credentials.flexQueryId,
    range.from.toISOString(), range.to.toISOString(), JSON.stringify(batch), +now,
  );
  return batch;
}

const fundingPending = "IBKR funding history is syncing in the background; a complete cached statement is not available yet. Retry after the next scheduled sync.";

function fundingUnavailable(database: Database, integration: Integration, queryId: string, range: FlexStatementRange) {
  if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ibkr_flex_poll_jobs'").get()) {
    const job = database.prepare(`SELECT last_error,next_attempt_at FROM ibkr_flex_poll_jobs
      WHERE integration_id=? AND kind='funding' AND query_id=? AND from_date=? AND to_date=?`)
      .get(integration.id, queryId, range.from.toISOString().slice(0, 10), range.to.toISOString().slice(0, 10)) as {
        last_error: string | null; next_attempt_at: number;
      } | undefined;
    if (job?.last_error) {
      const token = parseIbkrCredentials(integration.credentials).flexToken;
      const reason = token ? job.last_error.replaceAll(token, "[redacted]") : job.last_error;
      return new Error(`IBKR funding history import failed: ${reason}\nNext scheduled retry: ${new Date(job.next_attempt_at).toISOString()}`);
    }
  }
  return new Error(fundingPending);
}

export async function fetchIbkrAccountPerformance(
  database: Database,
  integration: Integration,
  snapshot: IbkrAccountSnapshot,
  now = new Date(),
  _options: AccountPerformanceOptions = {},
): Promise<IntegrationAccountPerformance> {
  const credentials = parseIbkrCredentials(integration.credentials);
  const token = credentials.flexToken;
  const queryId = credentials.fundingFlexQueryId ?? credentials.flexQueryId;
  if (!token || !queryId) throw new Error(configurationError);
  ensureIbkrFundingSchema(database);
  const metadata = readLatestIbkrFundingBatch(database, integration, now);
  if (!metadata) throw fundingUnavailable(database, integration, queryId, getFlexStatementRange(0, now));
  const statementThrough = new Date(metadata.through);
  const latestRange = { from: new Date(+statementThrough - 364 * 86_400_000), to: statementThrough };
  const loadBatch = (range: FlexStatementRange) => {
    const cached = database.prepare(
      "SELECT payload FROM ibkr_funding_batches WHERE integration_id=? AND query_id=? AND from_date=? AND to_date=?",
    ).get(integration.id, queryId, range.from.toISOString(), range.to.toISOString()) as { payload: string } | undefined;
    if (cached) {
      const batch = JSON.parse(cached.payload) as IbkrFundingBatch;
      if (Array.isArray(batch.cashHistory)) return batch;
    }
    throw fundingUnavailable(database, integration, queryId, range);
  };
  if (
    metadata.accountId !== snapshot.accountId ||
    metadata.currency !== snapshot.currency
  ) {
    throw new Error(
      "IBKR funding statement does not match the live Gateway account and base currency",
    );
  }
  const ranges = fundingRanges(metadata, latestRange);
  let latest: IbkrFundingBatch | undefined,
    previous: IbkrFundingBatch | undefined;
  let deposits = 0, withdrawals = 0;
  const fundingHistory: { date: string; amount: number }[] = [];
  const cashHistory: NonNullable<IntegrationAccountPerformance["cashHistory"]> = [];
  for (const range of ranges) {
    const batch = loadBatch(range);
    if (
      batch.accountId !== snapshot.accountId ||
      batch.currency !== snapshot.currency ||
      (batch.openedAt !== metadata.openedAt ||
        batch.fundedAt !== metadata.fundedAt)
    ) {
      throw new Error(
        "IBKR funding statement does not match the live Gateway account and base currency",
      );
    }
    if (
      previous &&
      !(batch.endingCashByCurrency && previous.startingCashByCurrency
        ? cashMatches(
          batch.endingCashByCurrency,
          previous.startingCashByCurrency,
        )
        : Math.abs(batch.endingCash - previous.startingCash) <= .02)
    ) {
      throw new Error(
        "IBKR funding history has a cash discontinuity between annual statements",
      );
    }
    latest ??= batch;
    previous = batch;
    deposits += batch.deposits;
    withdrawals += batch.withdrawals;
    fundingHistory.push(...batch.fundingHistory);
    cashHistory.push(...batch.cashHistory);
    if (range.from <= new Date(batch.fundedAt ?? batch.openedAt)) {
      if (
        Math.abs(batch.startingValue) > .005 ||
        Math.abs(batch.startingCash) > .005 ||
        Object.values(batch.startingCashByCurrency ?? {}).some((value) =>
          Math.abs(value) > .005
        )
      ) {
        throw new Error(
          "IBKR account starts with assets; lifetime contributions are incomplete",
        );
      }
      // Flex trails live trading, income and funding. Keep every report usable
      // with live balances and completed funding; never infer a deposit from
      // the cash difference. Consumers can label the resulting return estimate.
      const fundingProvisional = !(snapshot.cashByCurrency && latest.endingCashByCurrency
        ? cashMatches(snapshot.cashByCurrency, latest.endingCashByCurrency)
        : Math.abs(snapshot.cash - latest.endingCash) <= .02);
      const netContributions = deposits - withdrawals;
      return {
        integrationId: integration.id,
        currency: snapshot.currency,
        totalValue: snapshot.totalValue,
        cash: snapshot.cash,
        pnl: snapshot.totalValue - netContributions,
        deposits,
        withdrawals,
        fundingHistory,
        cashHistory,
        ...(fundingProvisional ? { fundingProvisional: true } : {}),
        statementCash: latest.endingCashByCurrency ?? { [snapshot.currency]: latest.endingCash },
        netContributions,
        ledgerCash: snapshot.cashByCurrency ?? { [snapshot.currency]: snapshot.cash },
        openedAt: new Date(batch.openedAt),
        historyThrough: new Date(latest.through),
        positionValue: snapshot.totalValue - snapshot.cash,
        investmentValue: snapshot.totalValue - snapshot.cash,
      };
    }
  }
  throw new Error("IBKR funding history exceeds 100 annual statements");
}
