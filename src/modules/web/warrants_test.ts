import { deepStrictEqual, equal, ok } from "node:assert/strict";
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
