import { deepStrictEqual as assertEquals, ok as assert } from "node:assert/strict";
import { Database } from "@db/sqlite";
import { ensureSchema } from "../database/setup.ts";
import { findOrCreateUser } from "../database/user.ts";
import { ensureWebSchema, sha256Bytes } from "./auth.ts";
import { clearMarketCaches } from "./market.ts";
import { createWebHttpHandler } from "./server.ts";

async function signTelegram(fields: Record<string, string | number>, token: string) {
  const check = Object.entries(fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const key = await crypto.subtle.importKey(
    "raw",
    (await sha256Bytes(token)) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(check)));
  const hash = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { ...fields, hash };
}

Deno.test("Web HTTP server enforces Telegram OAuth, security headers, watchlist CRUD, and ticker lookup", async () => {
  clearMarketCaches();
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureWebSchema(db);
  await findOrCreateUser(db, 5001);

  const botToken = "999999:WEB_TEST_TOKEN";
  const nowMs = Date.UTC(2026, 10, 27, 16, 0, 0);

  const mockFetch = ((url: string | URL | Request) => {
    const str = String(url);
    if (str.includes("/v1/finance/search")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            quotes: [{ symbol: "AAPL", shortname: "Apple Inc.", exchDisp: "NASDAQ", quoteType: "EQUITY" }],
          }),
          { status: 200 },
        ),
      );
    }
    if (str.includes("/v8/finance/chart/")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            chart: {
              result: [{
                meta: {
                  symbol: "AAPL",
                  shortName: "Apple Inc.",
                  exchangeName: "NMS",
                  instrumentType: "EQUITY",
                  currency: "USD",
                  exchangeTimezoneName: "America/New_York",
                  regularMarketPrice: 230.5,
                  previousClose: 228.0,
                  currentTradingPeriod: {
                    regular: {
                      start: Math.floor(nowMs / 1000) - 3600,
                      end: Math.floor(nowMs / 1000) + 3600,
                    },
                  },
                },
                timestamp: [Math.floor(nowMs / 1000) - 1800, Math.floor(nowMs / 1000) - 60],
                indicators: {
                  quote: [{
                    open: [228.5, 229.5],
                    high: [230.0, 231.0],
                    low: [228.0, 229.0],
                    close: [229.5, 230.5],
                    volume: [1_000_000, 1_200_000],
                  }],
                },
              }],
            },
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  }) as typeof fetch;

  const handler = createWebHttpHandler(db, {
    botToken,
    botUsername: "EyriTestBot",
    publicUrl: "https://eyri.mercat-pumpkinseed.ts.net",
    forcedUserId: null,
    request: mockFetch,
    now: () => nowMs,
  });

  // 1. Landing HTML has strict security headers and favicon assets
  const indexRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/"));
  assertEquals(indexRes.status, 200);
  assertEquals(indexRes.headers.get("x-frame-options"), "DENY");
  assertEquals(indexRes.headers.get("x-content-type-options"), "nosniff");
  const csp = indexRes.headers.get("content-security-policy") ?? "";
  assert(csp.includes("script-src 'self'"));
  assert(csp.includes("frame-src 'none'"));
  const indexHtml = await indexRes.text();
  assert(indexHtml.includes('href="/favicon.svg"'));
  assert(indexHtml.includes('href="/favicon.ico"'));
  assert(indexHtml.includes('href="/apple-touch-icon.png"'));

  const svgRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/favicon.svg"));
  assertEquals(svgRes.status, 200);
  assertEquals(svgRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assertEquals(svgRes.headers.get("x-content-type-options"), "nosniff");
  assert((await svgRes.text()).includes("<svg"));

  const svgHeadRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/favicon.svg", { method: "HEAD" }));
  assertEquals(svgHeadRes.status, 200);
  assertEquals(svgHeadRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assertEquals(await svgHeadRes.text(), "");

  const icoRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/favicon.ico"));
  assertEquals(icoRes.status, 200);
  assertEquals(icoRes.headers.get("content-type"), "image/x-icon");
  const icoBytes = new Uint8Array(await icoRes.arrayBuffer());
  assertEquals([...icoBytes.slice(0, 4)], [0x00, 0x00, 0x01, 0x00]);

  const appleIconRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/apple-touch-icon.png"));
  assertEquals(appleIconRes.status, 200);
  assertEquals(appleIconRes.headers.get("content-type"), "image/png");
  const pngBytes = new Uint8Array(await appleIconRes.arrayBuffer());
  assertEquals([...pngBytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const unauthSessRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/session"));
  assertEquals(unauthSessRes.status, 200);
  const unauthSessJson = await unauthSessRes.json();
  assertEquals(unauthSessJson.authenticated, false);
  assertEquals(unauthSessJson.botId, "999999");
  assertEquals(unauthSessJson.botUsername, "EyriTestBot");

  // 2. Magic-link endpoint does not exist (removed)
  const magicRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/magic", {
      method: "POST",
      headers: { Origin: "https://eyri.mercat-pumpkinseed.ts.net", "Content-Type": "application/json" },
      body: JSON.stringify({ token: "anything" }),
    }),
  );
  assertEquals(magicRes.status, 401);

  // 3. Protected API rejects unauthenticated access
  const unauthRes = await handler(new Request("https://eyri.mercat-pumpkinseed.ts.net/api/portfolio/overview"));
  assertEquals(unauthRes.status, 401);

  // 4. Telegram OAuth sign-in issues HttpOnly Secure cookie
  const payload = await signTelegram(
    { id: 5001, first_name: "Kit", username: "kitkat", auth_date: Math.floor(nowMs / 1000) - 5 },
    botToken,
  );
  const loginRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/telegram", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://eyri.mercat-pumpkinseed.ts.net",
      },
      body: JSON.stringify(payload),
    }),
  );
  assertEquals(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assertEquals(loginJson.botId, "999999");
  assertEquals(loginJson.botUsername, "EyriTestBot");
  const setCookie = loginRes.headers.get("set-cookie") ?? "";
  assert(setCookie.includes("eyri_session="));
  assert(setCookie.includes("HttpOnly"));
  assert(setCookie.includes("Secure"));
  const cookiePair = setCookie.split(";")[0];

  // Replay of same Telegram login payload is rejected
  const replayRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/telegram", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://eyri.mercat-pumpkinseed.ts.net",
      },
      body: JSON.stringify(payload),
    }),
  );
  assertEquals(replayRes.status, 401);

  // Redirect-flow callback (data-auth-url) signs in via GET and redirects home
  const cbPayload = await signTelegram(
    { id: 5001, first_name: "Kit", username: "kitkat", auth_date: Math.floor(nowMs / 1000) - 3 },
    botToken,
  );
  const cbQuery = new URLSearchParams(
    Object.entries(cbPayload).map(([k, v]) => [k, String(v)]),
  );
  const cbRes = await handler(
    new Request(`https://eyri.mercat-pumpkinseed.ts.net/auth/telegram/callback?${cbQuery}`, {
      headers: { "Sec-Fetch-Site": "same-origin" },
    }),
  );
  assertEquals(cbRes.status, 303);
  assertEquals(cbRes.headers.get("location"), "/");
  assert((cbRes.headers.get("set-cookie") ?? "").includes("eyri_session="));

  // Replayed callback redirects with an error and no cookie
  const cbReplay = await handler(
    new Request(`https://eyri.mercat-pumpkinseed.ts.net/auth/telegram/callback?${cbQuery}`),
  );
  assertEquals(cbReplay.status, 303);
  assert(cbReplay.headers.get("location")?.startsWith("/?login_error="));
  assertEquals(cbReplay.headers.get("set-cookie"), null);

  // Cross-site callback navigation is rejected
  const cbCross = await handler(
    new Request(`https://eyri.mercat-pumpkinseed.ts.net/auth/telegram/callback?${cbQuery}`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    }),
  );
  assert(cbCross.headers.get("location")?.startsWith("/?login_error="));

  // 5. Session endpoint returns logged-in user
  const sessRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/session", {
      headers: { Cookie: cookiePair },
    }),
  );
  const sessJson = await sessRes.json();
  assertEquals(sessJson.authenticated, true);
  assertEquals(sessJson.forced, false);
  assertEquals(sessJson.botId, "999999");
  assertEquals(sessJson.user.userId, 5001);

  // 6. Watchlist CRUD works and rejects cross-origin CSRF
  const csrfRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/watchlist", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ symbol: "AAPL" }),
    }),
  );
  assertEquals(csrfRes.status, 403);

  const addRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/watchlist", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://eyri.mercat-pumpkinseed.ts.net",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ symbol: "aapl" }),
    }),
  );
  assertEquals(addRes.status, 201);
  const addJson = await addRes.json();
  assertEquals(addJson.watchlist.map((w: { symbol: string }) => w.symbol), ["AAPL"]);

  // Watchlist POST also returns resolved broker-ticker labels (e.g. SOIP_EQ -> SOI.PA)
  db.prepare(
    "INSERT INTO ticker_display_defaults (ticker, preference, value) VALUES ('SOIP_EQ', 'label', 'Soitec')",
  ).run();
  const addSoiRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/watchlist", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://eyri.mercat-pumpkinseed.ts.net",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ symbol: "SOI.PA" }),
    }),
  );
  assertEquals(addSoiRes.status, 201);
  const addSoiJson = await addSoiRes.json();
  assertEquals(
    addSoiJson.watchlist.find((w: { symbol: string; label: string | null }) => w.symbol === "SOI.PA")?.label,
    "Soitec",
  );

  // 7. Ticker search & rich chart endpoints
  const searchRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/tickers/search?q=aapl", {
      headers: { Cookie: cookiePair },
    }),
  );
  assertEquals(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assertEquals(searchJson.results[0].symbol, "AAPL");

  const chartRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/ticker/AAPL/chart?range=1d", {
      headers: { Cookie: cookiePair },
    }),
  );
  assertEquals(chartRes.status, 200);
  const chartJson = await chartRes.json();
  assertEquals(chartJson.chart.symbol, "AAPL");
  assertEquals(chartJson.chart.marketStatus.state, "REGULAR");

  // 8. Logout invalidates the session cookie
  const logoutRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/logout", {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: "https://eyri.mercat-pumpkinseed.ts.net" },
    }),
  );
  assertEquals(logoutRes.status, 200);

  const afterLogout = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/watchlist", {
      headers: { Cookie: cookiePair },
    }),
  );
  assertEquals(afterLogout.status, 401);

  db.close();
});

Deno.test("FORCE_USER authenticates local dev requests without Telegram OAuth", async () => {
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureWebSchema(db);

  const handler = createWebHttpHandler(db, {
    forcedUserId: 77777,
    botUsername: "EyriTestBot",
  });

  const sessRes = await handler(new Request("http://127.0.0.1:3000/api/auth/session"));
  assertEquals(sessRes.status, 200);
  const sessJson = await sessRes.json();
  assertEquals(sessJson.authenticated, true);
  assertEquals(sessJson.forced, true);
  assertEquals(sessJson.user.userId, 77777);

  const overviewRes = await handler(new Request("http://127.0.0.1:3000/api/portfolio/overview"));
  assertEquals(overviewRes.status, 200);
  const overviewJson = await overviewRes.json();
  assertEquals(overviewJson.currency, "USD");

  const brokerStatus = async () => (await (await handler(new Request("http://127.0.0.1:3000/api/brokers/status"))).json()).brokers;
  assertEquals(await brokerStatus(), []);
  db.exec("INSERT INTO users (user_id) VALUES (123)");
  db.exec("INSERT INTO integrations (user_id, kind, credentials_json) VALUES (77777, 't212', '{}'), (123, 't212', '{}')");
  const [t212] = await brokerStatus();
  assertEquals((await brokerStatus()).length, 1);
  assertEquals(t212.kind, "t212");
  assertEquals(t212.state, "unknown");
  db.exec(`CREATE TABLE trading212_ledger_exports (integration_id INTEGER, time_to TEXT, fetched_at REAL);
    CREATE TABLE trading212_ledger_requests (integration_id INTEGER);
    CREATE TABLE trading212_history_sync (integration_id INTEGER, synced_at REAL);
    CREATE TABLE trading212_transaction_sync (integration_id INTEGER, synced_at REAL)`);
  db.prepare("INSERT INTO trading212_ledger_requests VALUES (?)").run(t212.integrationId);
  assertEquals((await brokerStatus())[0].state, "recovering");
  db.exec("DELETE FROM trading212_ledger_requests");
  for (const table of ["trading212_history_sync", "trading212_transaction_sync"]) {
    db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run(t212.integrationId, Date.now());
  }
  db.prepare("INSERT INTO trading212_ledger_exports VALUES (?, ?, ?)").run(t212.integrationId, "2026-01-02", Date.now());
  assertEquals((await brokerStatus())[0].state, "ready");

  // A mixed account keeps its IBKR gateway controls.
  db.prepare("INSERT INTO integrations (user_id, kind, credentials_json) VALUES (?, ?, ?)").run(
    77777,
    "ibkr",
    JSON.stringify({ instanceUrl: "tcp://ib_gateway_test:4003" }),
  );
  const statusRes = await handler(new Request("http://127.0.0.1:3000/api/brokers/status"));
  assertEquals(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assertEquals(statusJson.brokers.length, 1);
  assertEquals(statusJson.brokers[0].host, "ib_gateway_test");
  assertEquals(statusJson.brokers[0].restart, null);

  const badRestart = await handler(
    new Request("http://127.0.0.1:3000/api/brokers/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "someone_elses_gateway" }),
    }),
  );
  assertEquals(badRestart.status, 404);

  db.close();
});

Deno.test("Persistent SQLite personal chart cache returns immediately and avoids blocking replay", async () => {
  const db = new Database(":memory:");
  ensureSchema(db);
  ensureWebSchema(db);
  await findOrCreateUser(db, 88888);
  // Register an integration so hasPortfolioViewIntegrations returns true.
  db.prepare("INSERT INTO integrations (user_id, kind, credentials_json) VALUES (?, ?, ?)").run(
    88888,
    "ibkr",
    JSON.stringify({ instanceUrl: "tcp://127.0.0.1:4003" }),
  );
  // Seed a fresh persisted chart snapshot in SQLite.
  db.prepare(
    "INSERT INTO web_personal_chart_cache (cache_key, user_id, dataset_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run(
    "88888::alltime:all",
    88888,
    JSON.stringify({
      fundingReturnVersion: 6,
      kind: "alltime",
      userId: 88888,
      label: "Test",
      bucketName: null,
      benchmarkIndex: "sp500",
      points: [
        { date: "2026-01-02", gain: 100, percentage: 1.5 },
        { date: "2026-01-03", gain: 250, percentage: 3.75 },
      ],
      purchaseDates: ["2026-01-02"],
      saleDates: ["2026-01-03"],
      notes: [],
    }),
    new Date().toISOString(),
  );

  const handler = createWebHttpHandler(db, {
    forcedUserId: 88888,
  });

  const t0 = performance.now();
  const res = await handler(new Request("http://127.0.0.1:3000/api/portfolio/chart?kind=alltime"));
  const elapsedMs = performance.now() - t0;
  assertEquals(res.status, 200);
  const json = await res.json();
  assertEquals(json.cached, true);
  assertEquals(json.points.length, 2);
  assertEquals(json.points[1].value, 250);
  assertEquals(json.saleDates, ["2026-01-03"]);
  assert(elapsedMs < 500, `Expected instant cached chart response, took ${elapsedMs}ms`);

  db.prepare(
    "INSERT INTO web_personal_chart_cache (cache_key, user_id, dataset_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run(
    "88888::worth:all",
    88888,
    JSON.stringify({
      fundingReturnVersion: 6,
      worthPositionsOnly: true,
      kind: "worth",
      userId: 88888,
      label: "Test",
      bucketName: null,
      benchmarkIndex: "sp500",
      points: [{ date: "2026-01-02", gain: 720, percentage: null }],
      purchaseDates: ["2026-01-02"],
      saleDates: [],
      notes: [],
    }),
    new Date().toISOString(),
  );
  const worthRes = await handler(new Request("http://127.0.0.1:3000/api/portfolio/chart?kind=worth"));
  assertEquals(worthRes.status, 200);
  const worthJson = await worthRes.json();
  assertEquals(worthJson.cached, true);
  assertEquals(worthJson.points[0].value, 720);

  db.close();
});

Deno.test("Direct Telegram OAuth redirect builds first-party URL and decodes UTF-8 #tgAuthResult payloads", async () => {
  const source = await Deno.readTextFile(new URL("./assets/app.js", import.meta.url));
  const from = source.indexOf("function telegramAuthUrl(");
  const to = source.indexOf("function showLogin(", from);
  assert(from > 0 && to > from);
  const buildHelpers = new Function(
    "state",
    "location",
    "history",
    `${source.slice(from, to)}\nreturn { telegramAuthUrl, consumeTelegramAuthHash };`,
  );

  let replacedUrl: string | null = null;
  const mockHistory = {
    replaceState: (_data: unknown, _unused: string, url: string) => {
      replacedUrl = url;
    },
  };
  const { telegramAuthUrl } = buildHelpers(
    { botId: "999999" },
    { origin: "https://eyri.mercat-pumpkinseed.ts.net", pathname: "/", search: "?ticker=NVDA", hash: "#old" },
    mockHistory,
  );
  const authUrl = new URL(telegramAuthUrl());
  assertEquals(authUrl.origin, "https://oauth.telegram.org");
  assertEquals(authUrl.pathname, "/auth");
  assertEquals(authUrl.searchParams.get("bot_id"), "999999");
  assertEquals(authUrl.searchParams.get("origin"), "https://eyri.mercat-pumpkinseed.ts.net");
  assertEquals(authUrl.searchParams.get("request_access"), "write");
  assertEquals(authUrl.searchParams.get("return_to"), "https://eyri.mercat-pumpkinseed.ts.net/?ticker=NVDA");

  const db = new Database(":memory:");
  ensureSchema(db);
  ensureWebSchema(db);
  await findOrCreateUser(db, 6001);
  const botToken = "999999:WEB_TEST_TOKEN";
  const nowMs = Date.UTC(2026, 11, 8, 23, 5, 0);
  const signed = await signTelegram(
    { id: 6001, first_name: "Андрей", username: "Chelokot", auth_date: Math.floor(nowMs / 1000) - 2 },
    botToken,
  );
  const encodedBytes = new TextEncoder().encode(JSON.stringify(signed));
  const base64Url = btoa(String.fromCharCode(...encodedBytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

  const { consumeTelegramAuthHash } = buildHelpers(
    { botId: "999999" },
    { origin: "https://eyri.mercat-pumpkinseed.ts.net", pathname: "/", search: "", hash: `#tgAuthResult=${base64Url}` },
    mockHistory,
  );
  const decoded = consumeTelegramAuthHash();
  assertEquals(decoded, { payload: signed });
  assertEquals(replacedUrl, "/");

  const handler = createWebHttpHandler(db, {
    botToken,
    botUsername: "EyriTestBot",
    publicUrl: "https://eyri.mercat-pumpkinseed.ts.net",
    forcedUserId: null,
    now: () => nowMs,
  });
  const loginRes = await handler(
    new Request("https://eyri.mercat-pumpkinseed.ts.net/api/auth/telegram", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://eyri.mercat-pumpkinseed.ts.net",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify(decoded.payload),
    }),
  );
  assertEquals(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assertEquals(loginJson.authenticated, true);
  assertEquals(loginJson.user.firstName, "Андрей");
  assert((loginRes.headers.get("set-cookie") ?? "").includes("eyri_session="));

  const { consumeTelegramAuthHash: consumeBad } = buildHelpers(
    { botId: "999999" },
    { origin: "https://eyri.mercat-pumpkinseed.ts.net", pathname: "/", search: "", hash: "#tgAuthResult=bm90LWpzb24" },
    mockHistory,
  );
  assertEquals(consumeBad(), { invalid: true });
  assertEquals(replacedUrl, "/");

  db.close();
});
