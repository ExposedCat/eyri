import { equal } from "node:assert/strict";
import { positionOpenDates } from "./portfolio.ts";

Deno.test("position open date restarts after the position goes flat", () => {
  const order = (ticker: string, date: string, quantity: number) => ({ ticker, date: new Date(`${date}T15:00:00Z`), quantity });
  const opened = positionOpenDates([
    order("NVDA", "2024-03-01", 5),
    order("NVDA", "2024-06-01", 5),
    order("NVDA", "2025-01-10", -10),
    order("NVDA", "2025-05-02", 3),
    order("NVDA", "2025-07-01", 2),
    order("ibm ", "2025-02-03", 4),
  ]);
  equal(opened.get("NVDA"), "2025-05-02");
  equal(opened.get("IBM"), "2025-02-03");
});
