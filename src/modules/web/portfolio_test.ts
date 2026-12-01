import { deepStrictEqual } from "node:assert/strict";
import { openPositionLots } from "./portfolio.ts";

Deno.test("open lots drop sold shares first-in first-out", () => {
  const order = (ticker: string, date: string, quantity: number, price: number | null = 10) => ({
    ticker,
    date: new Date(`${date}T15:00:00Z`),
    quantity,
    price,
  });
  const lots = openPositionLots([
    order("NVDA", "2024-03-01", 5, 100),
    order("NVDA", "2024-06-01", 5, 120),
    order("NVDA", "2025-01-10", -7, 150),
    order("NVDA", "2025-05-02", 2, 130),
    order("ibm ", "2025-02-03", 4, null),
    order("MU", "2025-02-03", 4),
    order("MU", "2025-03-03", -4),
  ]);
  deepStrictEqual(lots.get("NVDA"), [
    { date: "2024-06-01", quantity: 3, price: 120 },
    { date: "2025-05-02", quantity: 2, price: 130 },
  ]);
  deepStrictEqual(lots.get("IBM"), [{ date: "2025-02-03", quantity: 4, price: null }]);
  deepStrictEqual(lots.get("MU"), []);
});
