import { deepStrictEqual, equal, rejects, throws } from "node:assert/strict";
import { cacheFlexCommissions, FlexReportPending, getFlexCommissionRange, getFlexStatement, getFlexStatementRange, parseTrades, readFlexOrders } from "./flex.ts";
import { Database } from "@db/sqlite";

const tradeRow = (level: string, quantity = 2, fee = -1, tag = "Trade") =>
  `<${tag} levelOfDetail="${level}" symbol="A" tradeDate="20250101" quantity="${quantity}" buySell="BUY" tradePrice="10" currency="USD" assetCategory="STK" ibCommission="${fee}" ibCommissionCurrency="USD" />`;

Deno.test("mixed Flex Trades count executions only, including legitimate identical fills", () => {
  const mixed = `<Trades>${tradeRow("EXECUTION")}${tradeRow("EXECUTION")}${
    ["ORDER", "SYMBOL_SUMMARY", "ASSET_CLASS", "CLOSED_LOT", "WASH_SALE"].map(level => tradeRow(level, 4, -2)).join("")
  }${tradeRow("", 100, -50)}</Trades>`;
  const trades = parseTrades(mixed);
  equal(trades.length, 2);
  equal(trades.reduce((sum, trade) => sum + trade.quantity, 0), 4);
  equal(trades.reduce((sum, trade) => sum + trade.commission!, 0), -2);
  deepStrictEqual(parseTrades(`<Trades>${tradeRow("ORDER", 100)}${tradeRow(" execution ", 3, -.5, "TradeConfirm")}</Trades>`).map(trade => trade.quantity), [3]);
  equal(parseTrades('<Trades><Trade symbol="A" tradeDate="20250101" quantity="2" tradePrice="10" /></Trades>').length, 1);
  deepStrictEqual(parseTrades("<Trades />"), []);
});

Deno.test("summary-only Flex reports fail before replacing cached trade or commission history", () => {
  const db = new Database(":memory:");
  const integration = { id: 1, userId: 1, kind: "ibkr" as const,
    credentials: { instanceUrl: "tcp://localhost:4001", flexToken: "token", flexQueryId: "trades" }, createdAt: new Date(), updatedAt: new Date() };
  try {
    readFlexOrders(db, integration);
    db.prepare("INSERT INTO ibkr_flex_trades(integration_id,query_id,trade_key,ticker,date,quantity,price,currency,asset_category,synced_at) VALUES(1,'trades','legacy','A','2025-01-01',2,10,'USD','STK','2025-01-02')").run();
    const before = readFlexOrders(db, integration);
    const range = getFlexCommissionRange(db, integration)!;
    throws(() => cacheFlexCommissions(db, integration, range, `<Trades>${tradeRow("ORDER")}</Trades>`), /no EXECUTION rows.*Enable Execution/);
    deepStrictEqual(readFlexOrders(db, integration), before);
    cacheFlexCommissions(db, integration, range, `<Trades>${tradeRow("EXECUTION")}${tradeRow("ORDER", 4, -2)}${tradeRow("CLOSED_LOT", 4, -2)}</Trades>`);
    equal(readFlexOrders(db, integration).length, 1);
    equal(readFlexOrders(db, integration)[0].quantity, 2);
    equal(readFlexOrders(db, integration)[0].commission!.amount, -1);
  } finally { db.close(); }
});

Deno.test("legacy Flex fills backfill execution fees without changing bucket identity or double counting fills", async () => {
  const db = new Database(":memory:");
  const integration = { id: 1, userId: 1, kind: "ibkr" as const,
    credentials: { instanceUrl: "tcp://localhost:4001", flexToken: "token", flexQueryId: "trades" }, createdAt: new Date(), updatedAt: new Date() };
  try {
    readFlexOrders(db, integration);
    db.prepare("INSERT INTO ibkr_flex_trades(integration_id,query_id,trade_key,ticker,date,quantity,price,currency,asset_category,synced_at) VALUES(1,'trades','legacy','A','2025-01-01',2,10,'EUR','STK','2025-01-02')").run();
    const range = getFlexCommissionRange(db, integration)!;
    cacheFlexCommissions(db, integration, range, '<FlexQueryResponse><Trade symbol="A" tradeDate="20250101" quantity="2" buySell="BUY" tradePrice="10" currency="EUR" assetCategory="STK" ibCommission="-1" ibCommissionCurrency="USD" /></FlexQueryResponse>');
    const orders = readFlexOrders(db, integration);
    equal(orders.length, 1);
    equal(orders[0].price, 10);
    deepStrictEqual(orders[0].commission, { amount: -1, currency: "USD" });
    equal(getFlexCommissionRange(db, integration), undefined);
  } finally { db.close(); }
});

Deno.test("missing commission fields remain unknown, without breaking existing position reports or repeatedly downloading", async () => {
  const db = new Database(":memory:");
  const integration = { id: 1, userId: 1, kind: "ibkr" as const,
    credentials: { instanceUrl: "tcp://localhost:4001", flexToken: "token", flexQueryId: "trades" }, createdAt: new Date(), updatedAt: new Date() };
  try {
    readFlexOrders(db, integration);
    db.prepare("INSERT INTO ibkr_flex_trades(integration_id,query_id,trade_key,ticker,date,quantity,price,currency,asset_category,synced_at) VALUES(1,'trades','legacy','A','2025-01-01',2,10,'USD','STK','2025-01-02')").run();
    const range = getFlexCommissionRange(db, integration)!;
    cacheFlexCommissions(db, integration, range, '<FlexQueryResponse><Trade symbol="A" tradeDate="20250101" quantity="2" buySell="BUY" tradePrice="10" currency="USD" /></FlexQueryResponse>');
    equal(getFlexCommissionRange(db, integration), undefined);
    equal(readFlexOrders(db, integration)[0].commission, undefined);
  } finally { db.close(); }
});

function getRangeDates(batchIndex: number, now: string) {
  const range = getFlexStatementRange(batchIndex, new Date(now));
  return [range.from, range.to].map((date) => date.toISOString().slice(0, 10));
}

Deno.test("IBKR Flex batches end on the last completed UTC day without gaps", () => {
  deepStrictEqual(getRangeDates(0, "2026-10-08T12:00:00Z"), [
    "2025-10-08",
    "2026-10-07",
  ]);
  deepStrictEqual(getRangeDates(1, "2026-10-08T12:00:00Z"), [
    "2024-10-08",
    "2025-10-07",
  ]);
  deepStrictEqual(getRangeDates(0, "2026-10-08T23:30:00-04:00"), [
    "2025-10-09",
    "2026-10-08",
  ]);
});

Deno.test("IBKR Flex keeps polling the same report while generation is in progress", async () => {
  const report =
    '<FlexQueryResponse><FlexStatements count="1"><FlexStatement><Trades><Trade symbol="VY8GTE" tradeDate="20261006" quantity="49" /></Trades></FlexStatement></FlexStatements></FlexQueryResponse>';
  const responses = [
    "<FlexStatementResponse><Status>Success</Status><ReferenceCode>reference</ReferenceCode></FlexStatementResponse>",
    "<FlexStatementResponse><Status>Warn</Status><ErrorCode>1019</ErrorCode><ErrorMessage>Statement generation in progress. Please try again shortly.</ErrorMessage></FlexStatementResponse>",
    report,
  ];
  const urls: URL[] = [];
  const sleeps: number[] = [];
  let time = 0;

  const statement = await getFlexStatement(
    "token",
    "query",
    getFlexStatementRange(0, new Date("2026-10-08T12:00:00Z")),
    (input) => {
      urls.push(new URL(String(input)));
      return Promise.resolve(new Response(responses.shift()));
    },
    (milliseconds) => {
      sleeps.push(milliseconds);
      time += milliseconds;
      return Promise.resolve();
    },
    () => time,
  );

  equal(statement, report);
  deepStrictEqual(
    urls.map((url) => [
      url.pathname.split("/").at(-1),
      url.searchParams.get("q"),
      url.searchParams.get("fd"),
      url.searchParams.get("td"),
    ]),
    [
      ["SendRequest", "query", "20251008", "20261007"],
      ["GetStatement", "reference", null, null],
      ["GetStatement", "reference", null, null],
    ],
  );
  deepStrictEqual(sleeps, [6_100, 3_000, 3_100]);
});

Deno.test("IBKR Flex shares request pacing across concurrent queries with the same token", async () => {
  let time = 0;
  const starts: number[] = [];
  const request: typeof fetch = (input) => {
    starts.push(time);
    return Promise.resolve(
      new Response(
        String(input).includes("SendRequest")
          ? "<FlexStatementResponse><Status>Success</Status><ReferenceCode>reference</ReferenceCode></FlexStatementResponse>"
          : '<FlexQueryResponse type="AF" />',
      ),
    );
  };
  const sleep = (milliseconds: number) => {
    time += milliseconds;
    return Promise.resolve();
  };
  const range = getFlexStatementRange(0);
  await Promise.all([
    getFlexStatement("shared", "trades", range, request, sleep, () => time),
    getFlexStatement("shared", "funding", range, request, sleep, () => time),
  ]);
  equal(starts.length, 4);
  for (let index = 1; index < starts.length; index++) {
    equal(starts[index] - starts[index - 1] >= 6_100, true);
  }
});

Deno.test("background retrieval saves a pending reference and resumes without another SendRequest", async () => {
  const calls: string[] = [];
  let reference: string | undefined;
  let ready = false;
  let time = 0;
  const request: typeof fetch = input => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1)!;
    calls.push(method);
    if (method === "SendRequest") return Promise.resolve(new Response(
      "<FlexStatementResponse><Status>Success</Status><ReferenceCode>saved</ReferenceCode></FlexStatementResponse>",
    ));
    equal(url.searchParams.get("q"), "saved");
    return Promise.resolve(new Response(ready ? '<FlexQueryResponse type="AF" />' :
      "<FlexStatementResponse><Status>Warn</Status><ErrorCode>1019</ErrorCode></FlexStatementResponse>"));
  };
  const sleep = (ms: number) => { time += ms; return Promise.resolve(); };
  const range = getFlexStatementRange(0);
  await rejects(getFlexStatement("token", "query", range, request, sleep, () => time, {
    pollAttempts: 1, onReference: value => { reference = value; },
  }), FlexReportPending);
  equal(reference, "saved");
  ready = true;
  equal(await getFlexStatement("token", "query", range, request, sleep, () => time, {
    pollAttempts: 1, referenceCode: reference,
  }), '<FlexQueryResponse type="AF" />');
  deepStrictEqual(calls, ["SendRequest", "GetStatement", "GetStatement"]);
});

Deno.test("parseTrades marks IBKR DRIP trades from notes R or DRIP exchange without flagging recurring buys", () => {
  const xml = `
    <FlexQueryResponse>
      <FlexStatements>
        <FlexStatement>
          <Trades>
            <Trade symbol="IBM" tradeDate="20261211" quantity="0.0427" price="281.79" currency="USD" assetCategory="STK" notes="O;R;F" />
            <Trade symbol="NVDA" tradeDate="20261002" quantity="0.0014" price="236.1" currency="USD" assetCategory="STK" exchange="IBDRIPUS" />
            <Trade symbol="SPY" tradeDate="20261005" quantity="1" price="500" currency="USD" assetCategory="STK" notes="O;RI" />
            <Trade symbol="AAPL" tradeDate="20261006" quantity="2" price="200" currency="USD" assetCategory="STK" />
          </Trades>
        </FlexStatement>
      </FlexStatements>
    </FlexQueryResponse>
  `;
  const trades = parseTrades(xml);
  deepStrictEqual(
    trades.map((trade) => ({ ticker: trade.ticker, reinvestment: trade.reinvestment })),
    [
      { ticker: "IBM", reinvestment: true },
      { ticker: "NVDA", reinvestment: true },
      { ticker: "SPY", reinvestment: false },
      { ticker: "AAPL", reinvestment: undefined },
    ],
  );
});
