import { assertEquals, assertRejects } from "jsr:@std/assert";
import { WhatToShow } from "@stoqey/ib";
import {
  isHmdsNoDataError,
  reqHistoricalBarsWithMidpointFallback,
  resolveTickPrice,
} from "./ibkr_market.ts";

const sampleBar = {
  time: "1797926400",
  open: 27.95,
  high: 28.01,
  low: 27.95,
  close: 28.03,
  volume: -1,
};

Deno.test("reqHistoricalBarsWithMidpointFallback falls back to MIDPOINT on HMDS no-data error", async () => {
  const calls: WhatToShow[] = [];
  const result = await reqHistoricalBarsWithMidpointFallback((what) => {
    calls.push(what);
    if (what === WhatToShow.TRADES) {
      return Promise.reject(
        new Error("Historical Market Data Service error message:HMDS query returned no data: CURE@SMART Trades"),
      );
    }
    return Promise.resolve([sampleBar]);
  }, WhatToShow.TRADES);

  assertEquals(calls, [WhatToShow.TRADES, WhatToShow.MIDPOINT]);
  assertEquals(result.midpointFallback, true);
  assertEquals(result.bars, [sampleBar]);
});

Deno.test("reqHistoricalBarsWithMidpointFallback falls back to MIDPOINT when TRADES returns empty bars", async () => {
  const calls: WhatToShow[] = [];
  const result = await reqHistoricalBarsWithMidpointFallback((what) => {
    calls.push(what);
    return Promise.resolve(what === WhatToShow.TRADES ? [] : [sampleBar]);
  }, WhatToShow.TRADES);

  assertEquals(calls, [WhatToShow.TRADES, WhatToShow.MIDPOINT]);
  assertEquals(result.midpointFallback, true);
  assertEquals(result.bars, [sampleBar]);
});

Deno.test("reqHistoricalBarsWithMidpointFallback keeps TRADES bars without calling MIDPOINT", async () => {
  const calls: WhatToShow[] = [];
  const result = await reqHistoricalBarsWithMidpointFallback((what) => {
    calls.push(what);
    return Promise.resolve([sampleBar]);
  }, WhatToShow.TRADES);

  assertEquals(calls, [WhatToShow.TRADES]);
  assertEquals(result.midpointFallback, false);
  assertEquals(result.bars, [sampleBar]);
});

Deno.test("reqHistoricalBarsWithMidpointFallback rethrows non-empty-data errors", async () => {
  const calls: WhatToShow[] = [];
  await assertRejects(
    () =>
      reqHistoricalBarsWithMidpointFallback((what) => {
        calls.push(what);
        return Promise.reject(new Error("Historical Market Data Service error message:No market data permissions"));
      }, WhatToShow.TRADES),
    Error,
    "No market data permissions",
  );
  assertEquals(calls, [WhatToShow.TRADES]);
  assertEquals(isHmdsNoDataError(new Error("HMDS query returned no data: CURE@SMART Trades")), true);
  assertEquals(isHmdsNoDataError(new Error("No market data permissions")), false);
});

Deno.test("resolveTickPrice prefers last trade tick and falls back to bid/ask midpoint", () => {
  assertEquals(resolveTickPrice(new Map([[4, 28.1], [1, 27.93], [2, 28.13]])), 28.1);
  assertEquals(resolveTickPrice(new Map([[68, 28.09], [66, 27.93], [67, 28.13]])), 28.09);
  assertEquals(resolveTickPrice(new Map([[66, 27.93], [67, 28.13], [75, 28.085]])), 28.03);
  assertEquals(resolveTickPrice(new Map([[1, 27.93], [2, 28.13]])), 28.03);
  assertEquals(resolveTickPrice(new Map([[75, 28.085]])), null);
  assertEquals(resolveTickPrice(undefined), null);
});
