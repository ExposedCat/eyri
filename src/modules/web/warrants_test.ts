import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { VontobelHistoryCache, VontobelQuoteCache } from "../market_data/vontobel.ts";
import { fetchWarrantChart, warrantChartSymbol } from "./warrants.ts";

const isin = "DE000VY4R0F6";
const at = (iso: string) => Date.parse(iso);
const series = (points: [string, number][]) => ({
  isSuccess: true,
  payload: { series: [{ isProduct: true, priceIdentifier: isin, points: points.map(([time, bid]) => ({ timestamp: at(time), bid })) }] },
});
const request = ((input: string | URL | Request) => {
  const url = String(input);
  const body = url.includes("/detail/1")
    ? series([["2026-11-30T12:00:00Z", 0.066], ["2026-11-30T08:00:00Z", 0.07], ["2026-11-27T20:00:00Z", 0.077]])
    : series([["2026-11-27T00:00:00Z", 0.077], ["2026-11-26T00:00:00Z", 0.08]]);
  return Promise.resolve(new Response(JSON.stringify(body)));
}) as typeof fetch;

Deno.test("warrant positions chart from the issuer feed with one price across ranges", async () => {
  equal(warrantChartSymbol({ ticker: "VY4R0F", currency: "EUR", assetCategory: "WAR" }), `VONTOBEL:${isin}`);
  equal(warrantChartSymbol({ ticker: "NVDA", currency: "USD", assetCategory: "STK" }), null);

  const now = at("2026-11-30T13:00:00Z");
  const day = await fetchWarrantChart(`VONTOBEL:${isin}`, "1d", request, now);
  deepStrictEqual(day.bars.map((bar) => bar.close), [0.07, 0.066]);
  equal(day.previousClose, 0.077);
  ok(Math.abs(day.regularChangePct! - (0.066 / 0.077 - 1) * 100) < 1e-9);

  const week = await fetchWarrantChart(`VONTOBEL:${isin}`, "5d", request, now);
  deepStrictEqual(week.bars.slice(-2).map((bar) => bar.close), [0.07, 0.066]);

  const max = await fetchWarrantChart(`VONTOBEL:${isin}`, "max", request, now);
  deepStrictEqual(max.bars.map((bar) => [bar.date, bar.close]), [["2026-11-26", 0.08], ["2026-11-27", 0.077], ["2026-11-30", 0.066]]);
  equal(max.regularPrice, day.regularPrice);
});

Deno.test("warrant chart falls back to cached SQLite Vontobel prices with a warning when issuer feed is empty", async () => {
  const db = new Database(":memory:");
  const emptyIsin = "DE000VY8GR55";
  try {
    const seedRequest: typeof fetch = (input) => {
      const url = String(input);
      if (url.includes("productdetailpage/")) {
        return Promise.resolve(Response.json({
          isSuccess: true,
          payload: {
            data: { isin: emptyIsin, issuer: "Vontobel Financial Products GmbH", productType: 3, currency: "EUR" },
            priceFactor: 1,
            price: { currency: "EUR", isPercentPrice: false, bid: 0.149, latestTimestamp: "2026-12-04T20:59:58+00:00" },
          },
        }));
      }
      return Promise.resolve(Response.json({
        isSuccess: true,
        payload: {
          series: [{
            isProduct: true,
            priceIdentifier: emptyIsin,
            points: [
              { timestamp: at("2026-12-02T00:00:00Z"), bid: 0.17 },
              { timestamp: at("2026-12-03T00:00:00Z"), bid: 0.16 },
            ],
          }],
        },
      }));
    };
    await new VontobelHistoryCache(db, seedRequest, () => new Date("2026-12-04T15:00:00Z")).get(emptyIsin, "2026-12-01");
    await new VontobelQuoteCache(db).get(emptyIsin, seedRequest);

    const emptyRequest: typeof fetch = () =>
      Promise.resolve(Response.json({ isSuccess: true, payload: { series: [] } }));
    const chart = await fetchWarrantChart(
      `VONTOBEL:${emptyIsin}`,
      "max",
      emptyRequest,
      at("2026-12-05T22:00:00Z"),
      db,
    );
    deepStrictEqual(chart.bars.map((bar) => [bar.date, bar.close]), [
      ["2026-12-02", 0.17],
      ["2026-12-03", 0.16],
      ["2026-12-04", 0.149],
    ]);
    equal(chart.regularPrice, 0.149);
    equal(chart.previousClose, 0.16);
    match(chart.warning ?? "", /Using cached Vontobel prices \(through 2026-12-04\)/);
  } finally {
    db.close();
  }
});
