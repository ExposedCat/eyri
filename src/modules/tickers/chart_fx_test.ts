import { deepStrictEqual, equal, match, rejects } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { loadChartFx } from "./chart_fx.ts";
import { historicalUsdFactor } from "../../utils/exchange_rates.ts";

const start = "2025-01-02", end = "2025-01-04";
const online: typeof fetch = async input => {
  const url = new URL(String(input));
  return Response.json(url.pathname.includes("/rate/")
    ? { base: "USD", quote: "EUR", rate: .8 }
    : [{ base: "USD", quote: "EUR", date: "2025-01-01", rate: 1 },
      { base: "USD", quote: "EUR", date: end, rate: .8 }]);
};

Deno.test("chart FX keeps historical returns when rates are available", async () => {
  const db = new Database(":memory:");
  try {
  const fx = await loadChartFx(db, ["USD", "EUR"], start, end, online);
  equal(fx.ignoreFx, false);
  equal(fx.rates.get("EUR"), 1.25);
  equal(historicalUsdFactor(fx.historical, "EUR", start), 1);
  } finally { db.close(); }
});

Deno.test("FX outage reuses a saved conversion and excludes currency P/L consistently", async () => {
  const db = new Database(":memory:");
  try {
  await loadChartFx(db, ["EUR"], start, end, online);
  const offline: typeof fetch = async () => { throw new TypeError("fetch failed"); };
  const fx = await loadChartFx(db, ["USD", "EUR"], start, "2025-01-05", offline);
  equal(fx.ignoreFx, true);
  equal(fx.rates.get("EUR"), 1.25);
  equal(historicalUsdFactor(fx.historical, "EUR", start), 1.25);
  equal(historicalUsdFactor(fx.historical, "EUR", "2025-01-05"), 1.25);
  match(fx.notes.join(" "), /saved EUR conversion from 2025-01-04/);
  const reply = await fx.request("https://api.frankfurter.dev/v2/rate/usd/eur");
  equal((await reply.json()).rate, .8);
  } finally { db.close(); }
});

Deno.test("invalid spot FX uses historical conversion, without silently accepting the bad rate", async () => {
  const db = new Database(":memory:");
  try {
  const request: typeof fetch = (input, init) => new URL(String(input)).pathname.includes("/rate/")
    ? Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: -1 })) : online(input, init);
  const fx = await loadChartFx(db, ["EUR"], start, end, request);
  equal(fx.ignoreFx, true);
  equal(fx.rates.get("EUR"), 1.25);
  equal(historicalUsdFactor(fx.historical, "EUR", start), 1.25);
  } finally { db.close(); }
});

Deno.test("missing conversion leaves USD usable and never assumes one foreign unit equals a dollar", async () => {
  const db = new Database(":memory:");
  try {
  const fx = await loadChartFx(db, ["USD", "EUR"], start, end, async () => new Response("", { status: 503 }));
  deepStrictEqual([...fx.rates], [["USD", 1]]);
  equal(fx.historical.has("EUR"), false);
  match(fx.notes.join(" "), /EUR conversion unavailable/);
  await rejects(fx.request("https://api.frankfurter.dev/v2/rate/usd/eur"), /EUR conversion rate is missing/);
  } finally { db.close(); }
});

Deno.test("unreadable FX trades force the same fixed conversion basis for actual and index", async () => {
  const db = new Database(":memory:");
  try {
  const fx = await loadChartFx(db, ["EUR"], start, end, online, true);
  equal(fx.ignoreFx, true);
  equal(historicalUsdFactor(fx.historical, "EUR", start), fx.rates.get("EUR"));
  } finally { db.close(); }
});

Deno.test("historical FX timeout reuses cached SQLite history when spot succeeds", async () => {
  const db = new Database(":memory:");
  try {
    await loadChartFx(db, ["EUR"], start, end, online);
    const historyTimeout: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/rate/")) {
        return Response.json({ base: "USD", quote: "EUR", rate: 0.75 });
      }
      throw Object.assign(new Error("Signal timed out."), { name: "TimeoutError" });
    };
    const fx = await loadChartFx(db, ["USD", "EUR"], start, "2025-01-05", historyTimeout);
    equal(fx.ignoreFx, false);
    equal(fx.notes.length, 0);
    equal(fx.rates.get("EUR"), 1 / 0.75);
    equal(historicalUsdFactor(fx.historical, "EUR", start), 1);
    equal(historicalUsdFactor(fx.historical, "EUR", "2025-01-05"), 1.25);
  } finally { db.close(); }
});

Deno.test("chart FX batches currencies, skips already-covered history, and fetches only incremental tail", async () => {
  const db = new Database(":memory:");
  try {
    const historyCalls: URL[] = [];
    const multiOnline: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/rate/")) {
        const quote = url.pathname.split("/").at(-1)!.toUpperCase();
        return Response.json({ base: "USD", quote, rate: quote === "EUR" ? 0.8 : 20 });
      }
      historyCalls.push(url);
      const to = url.searchParams.get("to")!;
      const rows = [
        { base: "USD", quote: "EUR", date: "2025-01-01", rate: 1 },
        { base: "USD", quote: "CZK", date: "2025-01-01", rate: 25 },
        { base: "USD", quote: "EUR", date: end, rate: 0.8 },
        { base: "USD", quote: "CZK", date: end, rate: 20 },
      ];
      if (to >= "2025-01-05") {
        rows.push(
          { base: "USD", quote: "EUR", date: "2025-01-05", rate: 0.78 },
          { base: "USD", quote: "CZK", date: "2025-01-05", rate: 21 },
        );
      }
      const from = url.searchParams.get("from")!;
      return Response.json(rows.filter((r) => r.date >= from && r.date <= to));
    };

    const first = await loadChartFx(db, ["EUR", "CZK"], start, end, multiOnline);
    equal(first.ignoreFx, false);
    equal(historyCalls.length, 1);
    equal(historyCalls[0].searchParams.get("quotes"), "eur,czk");

    const second = await loadChartFx(db, ["EUR", "CZK"], start, end, multiOnline);
    equal(second.ignoreFx, false);
    equal(historyCalls.length, 1);
    equal(historicalUsdFactor(second.historical, "CZK", start), 0.04);

    const third = await loadChartFx(db, ["EUR", "CZK"], start, "2025-01-05", multiOnline);
    equal(third.ignoreFx, false);
    equal(historyCalls.length, 2);
    equal(historyCalls[1].searchParams.get("quotes"), "eur,czk");
    equal(historyCalls[1].searchParams.get("from"), "2024-12-28");
    equal(historicalUsdFactor(third.historical, "EUR", "2025-01-05"), 1 / 0.78);
    equal(historicalUsdFactor(third.historical, "CZK", "2025-01-05"), 1 / 21);

    let spotTimeoutHistoryCalls = 0;
    const sameDayNetworkTimeout: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.includes("/rate/")) spotTimeoutHistoryCalls++;
      throw Object.assign(new Error("Signal timed out."), { name: "TimeoutError" });
    };
    const fourth = await loadChartFx(db, ["EUR", "CZK"], start, "2025-01-06", sameDayNetworkTimeout);
    equal(fourth.ignoreFx, true);
    equal(spotTimeoutHistoryCalls, 1);

    const fifth = await loadChartFx(db, ["EUR", "CZK"], start, "2025-01-05", sameDayNetworkTimeout);
    equal(fifth.ignoreFx, false);
    equal(fifth.notes.length, 0);
    equal(fifth.rates.get("EUR"), 1 / 0.8);
    equal(fifth.rates.get("CZK"), 1 / 20);
  } finally { db.close(); }
});
