import { deepStrictEqual, equal, ok, rejects, throws } from "node:assert/strict";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { Database } from "@db/sqlite";
import {
  type AllTimeDataset,
  ensureChartSchema,
  hash,
  renderAllTimeChart,
} from "./alltime_chart.ts";
import { purchaseMarkerIndices, renderAllTimeDatasets } from "./alltime_chart_renderer.ts";
import { buildChartBenchmark } from "./chart_benchmark.ts";

const dataset: AllTimeDataset = {
  fundingReturnVersion: 6,
  userId: 1,
  label: "Zero crossings",
  bucketName: null,
  points: [10, -10, 10, -10].map((percentage, index) => ({
    date: `2026-01-0${index + 1}`,
    percentage,
    gain: percentage * 10,
  })),
};

const benchmark = buildChartBenchmark({
  symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [],
  bars: [{ date: "2026-01-01", close: 100 }, { date: "2026-01-04", close: 105 }],
}, [{ date: "2026-01-01", amountUsd: 1000 }], "2026-01-01", "2026-01-04");
const withBenchmark = { ...dataset, benchmark };

Deno.test("portfolio stroke stays mint above and below zero when the benchmark is unavailable", async () => {
  const image = await loadImage(renderAllTimeDatasets([dataset]));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  const matches = (x: number, y: number, rgb: number[]) => {
    const offset = (y * image.width + x) * 4;
    return rgb.every((value, index) => data[offset + index] === value);
  };
  // Locate the gray zero gridline away from the stroke, not an assumed pixel.
  let zero = -1;
  for (let y = 100; y < 1100; y++) {
    if (matches(2200, y, [132, 148, 166])) {
      zero = y;
      break;
    }
  }
  ok(zero > 100, "Zero baseline is visible");
  let greenAbove = 0, greenBelow = 0,
    red = 0;
  for (let y = 100; y < 1100; y++) {
    for (let x = 250; x < 2000; x++) {
      if (matches(x, y, [99, 216, 171])) {
        if (y < zero) greenAbove++;
        if (y > zero) greenBelow++;
      }
      if (matches(x, y, [250, 137, 145])) {
        red++;
      }
    }
  }
  ok(greenAbove > 100 && greenBelow > 100, "Both sides retain the portfolio color");
  equal(red, 0, "Negative returns do not switch the portfolio to red");
});

Deno.test("comparison renders both portfolio strokes when one person has no percentages", async () => {
  const second = { ...dataset, userId: 2, label: "Money only", points: dataset.points.map(point => ({
    ...point, percentage: null, gain: point.gain! + 1000,
  })) };
  const png = renderAllTimeDatasets([dataset, second]);
  const image = await loadImage(png), canvas = createCanvas(image.width, image.height), ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  for (const rgb of [[99, 216, 171], [250, 137, 145]]) {
    let count = 0;
    // Stay inside the plot so legend samples cannot pass the visibility check.
    for (let y = 100; y < 1100; y++) for (let x = 250; x < 2000; x++) {
      if (rgb.every((value, i) => data[(y * image.width + x) * 4 + i] === value)) count++;
    }
    ok(count > 100, `Participant stroke ${rgb} remains visible: ${count}`);
  }
  await Deno.writeFile("/tmp/eyri-comparison-money.png", png);
});

Deno.test("a single known point between gaps is visible even when the endpoint is missing", async () => {
  const points = dataset.points.map((point, i) => i === 1 ? point : { ...point, gain: null, percentage: null });
  const image = await loadImage(renderAllTimeDatasets([{ ...dataset, points }]));
  const canvas = createCanvas(image.width, image.height), ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  let mint = 0;
  for (let y = 100; y < 1100; y++) for (let x = 250; x < 2000; x++) {
    const offset = (y * image.width + x) * 4;
    if (data[offset] === 99 && data[offset + 1] === 216 && data[offset + 2] === 171) mint++;
  }
  ok(mint > 30, `The isolated point has a visible marker: ${mint}`);
});

Deno.test("renderer ignores cached images from the previous line styling", async () => {
  const db = new Database(":memory:");
  try {
    ensureChartSchema(db);
    const oldKey = await hash({ version: 12, datasets: [withBenchmark] });
    db.prepare(
      "INSERT INTO alltime_render_cache(cache_key,png,created_at) VALUES (?,?,?)",
    ).run(oldKey, new Uint8Array([1, 2, 3]), Date.now());
    const png = await renderAllTimeChart(db, [withBenchmark]);
    deepStrictEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    deepStrictEqual(
      await renderAllTimeChart(db, [withBenchmark]),
      png,
    );
    equal(
      (
        db.prepare("SELECT COUNT(*) AS n FROM alltime_render_cache").get() as {
          n: number;
        }
      ).n,
      2,
    );
  } finally {
    db.close();
  }
});

Deno.test("each participant has an opaque dashed benchmark in their own color", async () => {
  const makeBenchmark = (price: number) => buildChartBenchmark({
    symbol: "CSPX.L", currency: "USD", instrumentType: "ETF", splits: [],
    bars: [100, price, price, price].map((close, i) => ({ date: `2026-01-0${i+1}`, close })),
  }, [{ date: "2026-01-01", amountUsd: 1000 }], "2026-01-01", "2026-01-04");
  const datasets = [
    { ...dataset, points: dataset.points.map(p => ({ ...p, percentage: 20 })), benchmark: makeBenchmark(105) },
    { ...dataset, userId: 2, label: "Second participant", points: dataset.points.map(p => ({ ...p, percentage: -20 })), benchmark: makeBenchmark(95) },
  ];
  const png = renderAllTimeDatasets(datasets);
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  const matches = (x: number, y: number, rgb: number[]) => rgb.every((v, i) => data[(y*image.width+x)*4+i] === v);
  for (const rgb of [[99, 216, 171], [250, 137, 145]]) {
    let bestCount = 0, bestRuns = 0;
    // Inspect the middle of the plot, away from the solid ±20% strokes whose
    // antialiased edges can otherwise be counted as benchmark dashes.
    for (let y=300; y<800; y++) {
      let count=0, runs=0, previous=false;
      for(let x=250; x<2000; x++) {
        const hit=matches(x,y,rgb);
        if(hit) { count++; if(!previous) runs++; }
        previous=hit;
      }
      if(count>bestCount) { bestCount=count; bestRuns=runs; }
    }
    ok(bestCount>100, `Visible opaque participant color ${rgb}: ${bestCount}`);
    ok(bestRuns>10, `Separate dash segments for ${rgb}: ${bestRuns}`);
  }
  await Deno.writeFile("/tmp/eyri-personal-benchmarks-test.png", png);
});

Deno.test("mint portfolio stays in front of an exactly overlapping gold benchmark", async () => {
  const points = dataset.points.map(point => ({ ...point, percentage: 5 }));
  const image = await loadImage(renderAllTimeDatasets([{
    ...dataset,
    points,
    benchmark: { ...benchmark, points: points.map(point => ({ ...point, gain: point.gain! })) },
  }]));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let mint = 0, gold = 0, longestMintRun = 0;
  for (let row = 100; row < 1100; row++) {
    let mintRun = 0;
    for (let column = 250; column < 2000; column++) {
      const offset = (row * image.width + column) * 4;
      if (data[offset] === 99 && data[offset + 1] === 216 && data[offset + 2] === 171) {
        mint++;
        mintRun++;
        longestMintRun = Math.max(longestMintRun, mintRun);
      } else {
        mintRun = 0;
      }
      if (data[offset] === 231 && data[offset + 1] === 198 && data[offset + 2] === 120) gold++;
    }
  }
  ok(mint > 500, `Mint portfolio remains visible above the benchmark: ${mint}`);
  ok(longestMintRun > 800, `Benchmark dashes do not interrupt the portfolio stroke: ${longestMintRun}`);
  ok(gold > 50, `Benchmark rings remain visible above the portfolio: ${gold}`);
});

Deno.test("purchase rings use actual purchase dates, deduplicate fills and ignore dates outside the chart", () => {
  const points = ["2026-01-01", "2026-01-02", "2026-01-03"].map(date => ({ date }));
  deepStrictEqual(purchaseMarkerIndices(points, ["2026-01-02", "2026-01-02", "2025-12-31"]), [1]);
  deepStrictEqual(purchaseMarkerIndices(points), []);
});

Deno.test("render cache includes each person's frozen benchmark, and legacy charts must be recreated", async () => {
  const db = new Database(":memory:");
  try {
    const first = await renderAllTimeChart(db, [withBenchmark]);
    const changed = structuredClone(withBenchmark);
    changed.benchmark.points.at(-1)!.percentage = 10;
    changed.benchmark.points.at(-1)!.gain = 100;
    const next = await renderAllTimeChart(db, [changed]);
    ok(!first.every((value, index) => value === next[index]));
    deepStrictEqual(await renderAllTimeChart(db, [withBenchmark]), first);
    equal((db.prepare("SELECT COUNT(*) AS n FROM alltime_render_cache").get() as { n: number }).n, 2);
    await rejects(renderAllTimeChart(db, [{ ...dataset, fundingReturnVersion: undefined }]), /Create a new chart with \/chart/);
    await rejects(renderAllTimeChart(db, [{ ...dataset, fundingReturnVersion: 1 as never }]), /Create a new chart with \/chart/);
  } finally { db.close(); }
});

Deno.test("empty charts fail clearly before native rendering", () => {
  throws(() => renderAllTimeDatasets([]), /No performance points/);
  throws(
    () => renderAllTimeDatasets([{ ...dataset, points: [] }]),
    /No performance points/,
  );
});

Deno.test("Momentum changes the rendered legend and cache even when both indices have the same returns", async () => {
  const db = new Database(":memory:");
  try {
    const sp500 = await renderAllTimeChart(db, [withBenchmark]);
    const momentum = { ...withBenchmark, benchmark: { ...benchmark, symbol: "IUMO.L", label: "If Momentum (IUMO.L)" } };
    const png = await renderAllTimeChart(db, [momentum]);
    ok(!sp500.every((value, index) => value === png[index]));
    deepStrictEqual(await renderAllTimeChart(db, [momentum]), png);
    await Deno.writeFile("/tmp/eyri-momentum-test.png", png);
  } finally { db.close(); }
});

Deno.test("percentage charts floor the y-axis at -100% for deep drawdowns and large gains", async () => {
  for (const percentages of [[-98, -50, 10, 50], [-50, 100, 1000, 3000]]) {
    const points = percentages.map((percentage, index) => ({
      date: `2026-01-0${index + 1}`,
      percentage,
      gain: percentage * 10,
    }));
    const png = renderAllTimeDatasets([{ ...dataset, points }]);
    deepStrictEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
});

Deno.test("sale dates render white rings alongside green purchase markers", async () => {
  const image = await loadImage(renderAllTimeDatasets([{
    ...dataset,
    purchaseDates: ["2026-01-02"],
    saleDates: ["2026-01-02", "2026-01-03"],
  }]));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  let white = 0;
  for (let y = 100; y < 1100; y++) {
    for (let x = 250; x < 2200; x++) {
      const o = (y * image.width + x) * 4;
      if (data[o] === 243 && data[o + 1] === 246 && data[o + 2] === 249) white++;
    }
  }
  ok(white > 30, `Sale markers should be visibly stroked in white: ${white}`);
});
