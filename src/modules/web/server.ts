import { trading212SyncChecks } from "../status/service.ts";
import type { Database } from "../database/setup.ts";
import { getUserIntegrations, type Integration } from "../database/integration.ts";
import { gatewayMonitor } from "../integrations/ibkr/gateway.ts";
import { gatewayRecovery, getRestartContainerName } from "../integrations/ibkr/recovery.ts";
import { findOrCreateUser } from "../database/user.ts";
import type { ReportRuntime } from "../mcp/reports.ts";
import type { ReportFilter } from "../tickers/performance_command.ts";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  consumeTelegramAuthReplay,
  createWebSession,
  ensureWebSchema,
  isSameOriginMutation,
  isSecureRequest,
  isUserAuthorized,
  parseAllowedUserIds,
  parseCookieHeader,
  parseForcedUserId,
  readWebSession,
  revokeAllUserSessions,
  revokeWebSession,
  SESSION_COOKIE_NAME,
  SlidingWindowRateLimiter,
  verifyTelegramLogin,
  type WebSessionUser,
} from "./auth.ts";
import {
  attachNextDayCloses,
  detectSharpPriceMoves,
  fetchDaily5yBars,
  fetchIntraday5dBars,
  fetchTickerEarnings,
} from "./earnings.ts";
import {
  fetchTickerChart,
  fetchTickerHoldings,
  fetchTickerSnapshots,
  isValidTickerRange,
  sanitizeSymbol,
  searchTickers,
  type TickerRange,
} from "./market.ts";
import {
  fetchContractSnapshotViaIbkr,
  fetchTickerChartViaIbkr,
  fetchTickerSnapshotsViaIbkr,
  searchTickersViaIbkr,
} from "./ibkr_market.ts";
import { fetchWarrantChart, fetchWarrantSnapshot, isWarrantSymbol } from "./warrants.ts";
import {
  addWatchlistSymbol,
  isPresetBenchmark,
  listLabeledWatchlist,
  loadUserTickerContext,
  loadWebOverview,
  loadWebPersonalChart,
  removeWatchlistSymbol,
  type WebBenchmarkOption,
  type WebPersonalChartKind,
} from "./portfolio.ts";

export type WebServerOptions = {
  botToken?: string;
  botUsername?: string | null;
  publicUrl?: string;
  allowedUserIds?: Set<number> | null;
  forcedUserId?: number | null;
  request?: typeof fetch;
  reportRuntime?: ReportRuntime;
  now?: () => number;
};

const ASSETS = {
  html: await Deno.readTextFile(new URL("./assets/index.html", import.meta.url)),
  css: await Deno.readTextFile(new URL("./assets/styles.css", import.meta.url)),
  chartsJs: await Deno.readTextFile(new URL("./assets/charts.js", import.meta.url)),
  appJs: await Deno.readTextFile(new URL("./assets/app.js", import.meta.url)),
  faviconSvg: await Deno.readTextFile(new URL("./assets/favicon.svg", import.meta.url)),
  faviconIco: await Deno.readFile(new URL("./assets/favicon.ico", import.meta.url)),
  appleTouchIcon: await Deno.readFile(new URL("./assets/apple-touch-icon.png", import.meta.url)),
};

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "connect-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function applySecurityHeaders(headers: Headers) {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Content-Security-Policy", CSP_HEADER);
}

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string>; cacheControl?: string } = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", init.cacheControl ?? "no-store");
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

function assetResponse(
  body: BodyInit,
  contentType: string,
  cacheControl = "no-cache",
  headOnly = false,
): Response {
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
  });
  applySecurityHeaders(headers);
  return new Response(headOnly ? null : body, { status: 200, headers });
}

function clientRateKey(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = request.headers.get("x-real-ip")?.trim();
  return fwd || realIp || "local";
}

function parseFilterParam(raw: string | null): ReportFilter | undefined {
  if (raw === "stocks" || raw === "options") return raw;
  return undefined;
}

function parseBucketParam(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(trimmed)) return null;
  return trimmed;
}

function parsePersonalKind(raw: string | null): WebPersonalChartKind {
  if (raw === "perf" || raw === "worth" || raw === "alltime") return raw;
  return "alltime";
}

function parseBenchmark(raw: string | null): WebBenchmarkOption {
  if (!raw) return "sp500";
  if (raw === "none" || isPresetBenchmark(raw)) return raw;
  return sanitizeSymbol(raw) ?? "sp500";
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader && Number(lengthHeader) > 32_768) return null;
  try {
    const raw = await request.text();
    if (raw.length > 32_768) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function createWebHttpHandler(
  db: Database,
  options: WebServerOptions = {},
) {
  ensureWebSchema(db);
  const botToken = options.botToken ?? Deno.env.get("TOKEN") ?? "";
  const botId = /^(\d+):/.exec(botToken)?.[1] ?? null;
  const botUsername = (options.botUsername ?? Deno.env.get("EYRI_WEB_BOT_USERNAME") ?? "")
    .replace(/^@/, "")
    .trim() || null;
  const publicUrl = options.publicUrl ?? Deno.env.get("EYRI_WEB_URL") ?? undefined;
  const allowedUserIds = options.allowedUserIds !== undefined
    ? options.allowedUserIds
    : parseAllowedUserIds(Deno.env.get("EYRI_WEB_ALLOWED_USERS"));
  const forcedUserId = options.forcedUserId !== undefined
    ? options.forcedUserId
    : parseForcedUserId(Deno.env.get("FORCE_USER"));
  const fetcher = options.request ?? fetch;
  const now = options.now ?? Date.now;
  const authLimiter = new SlidingWindowRateLimiter(15, 60_000);

  if (forcedUserId !== null) {
    console.warn(
      `[Eyri Web] FORCE_USER=${forcedUserId} is active — Telegram OAuth is bypassed for local testing.`,
    );
  }

  async function resolveSession(request: Request): Promise<{ token: string; user: WebSessionUser } | null> {
    if (forcedUserId !== null) {
      await findOrCreateUser(db, forcedUserId);
      const ts = now();
      return {
        token: "forced",
        user: {
          sessionId: "forced",
          userId: forcedUserId,
          firstName: `User ${forcedUserId}`,
          lastName: null,
          username: null,
          photoUrl: null,
          createdAt: ts,
          expiresAt: ts + 86_400_000,
          forced: true,
        },
      };
    }

    const cookies = parseCookieHeader(request.headers.get("cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token) return null;
    const user = await readWebSession(db, token, now());
    if (!user) return null;
    const authz = isUserAuthorized(db, user.userId, allowedUserIds);
    if (!authz.ok) {
      await revokeWebSession(db, token);
      return null;
    }
    return { token, user };
  }

  const restartProgress = new Map<string, { at: number; message: string; done: boolean }>();

  function userIbkrGateways(userId: number): { host: string; integration: Integration }[] {
    const seen = new Map<string, Integration>();
    for (const integration of getUserIntegrations(db, userId)) {
      if (integration.kind !== "ibkr") continue;
      try {
        const host = getRestartContainerName(integration.credentials);
        if (!seen.has(host)) seen.set(host, integration);
      } catch {
        // Integration without an instance URL; nothing to monitor.
      }
    }
    return [...seen].map(([host, integration]) => ({ host, integration }));
  }

  async function signInWithTelegram(
    request: Request,
    raw: Record<string, unknown>,
  ): Promise<
    | { ok: true; cookie: string; user: Pick<WebSessionUser, "userId" | "firstName" | "lastName" | "username" | "photoUrl"> }
    | { ok: false; status: number; error: string }
  > {
    if (!authLimiter.allow(`tg:${clientRateKey(request)}`, now())) {
      return { ok: false, status: 429, error: "Too many sign-in attempts. Wait a minute and try again." };
    }
    const verified = await verifyTelegramLogin(raw, botToken, now());
    if (!verified.ok) return { ok: false, status: 401, error: verified.error };
    if (!consumeTelegramAuthReplay(db, verified.payload.hash, now())) {
      return { ok: false, status: 401, error: "This Telegram login payload was already used. Sign in again." };
    }
    const authz = isUserAuthorized(db, verified.payload.id, allowedUserIds);
    if (!authz.ok) return { ok: false, status: 403, error: authz.reason };
    const { token, session } = await createWebSession(db, {
      userId: verified.payload.id,
      firstName: verified.payload.first_name ?? null,
      lastName: verified.payload.last_name ?? null,
      username: verified.payload.username ?? null,
      photoUrl: verified.payload.photo_url ?? null,
    }, now());
    return {
      ok: true,
      cookie: buildSessionCookie(token, isSecureRequest(request, publicUrl)),
      user: {
        userId: session.userId,
        firstName: session.firstName,
        lastName: session.lastName,
        username: session.username,
        photoUrl: session.photoUrl,
      },
    };
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === "GET" && pathname === "/health") {
      return jsonResponse({ ok: true });
    }

    const isReadAsset = method === "GET" || method === "HEAD";
    const headOnly = method === "HEAD";
    if (isReadAsset && (pathname === "/" || pathname === "/index.html")) {
      return assetResponse(ASSETS.html, "text/html; charset=utf-8", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/assets/styles.css") {
      return assetResponse(ASSETS.css, "text/css; charset=utf-8", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/assets/charts.js") {
      return assetResponse(ASSETS.chartsJs, "application/javascript; charset=utf-8", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/assets/app.js") {
      return assetResponse(ASSETS.appJs, "application/javascript; charset=utf-8", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/favicon.svg") {
      return assetResponse(ASSETS.faviconSvg, "image/svg+xml; charset=utf-8", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/favicon.ico") {
      return assetResponse(ASSETS.faviconIco, "image/x-icon", "no-cache", headOnly);
    }
    if (isReadAsset && pathname === "/apple-touch-icon.png") {
      return assetResponse(ASSETS.appleTouchIcon, "image/png", "no-cache", headOnly);
    }

    if (method === "GET" && pathname === "/api/auth/session") {
      const resolved = await resolveSession(request);
      if (!resolved) {
        return jsonResponse({
          authenticated: false,
          forced: false,
          botUsername,
          botId,
        });
      }
      return jsonResponse({
        authenticated: true,
        forced: Boolean(resolved.user.forced),
        botUsername,
        botId,
        user: {
          userId: resolved.user.userId,
          firstName: resolved.user.firstName,
          lastName: resolved.user.lastName,
          username: resolved.user.username,
          photoUrl: resolved.user.photoUrl,
        },
      });
    }

    if (method === "POST" && pathname === "/api/auth/telegram") {
      if (!isSameOriginMutation(request, publicUrl)) {
        return jsonResponse({ error: "Invalid request origin." }, { status: 403 });
      }
      const body = await readJsonBody(request);
      if (!body) {
        return jsonResponse({ error: "Invalid JSON payload." }, { status: 400 });
      }
      const result = await signInWithTelegram(request, body);
      if (!result.ok) {
        return jsonResponse({ error: result.error }, { status: result.status });
      }
      return jsonResponse(
        { authenticated: true, forced: false, botUsername, botId, user: result.user },
        { headers: { "Set-Cookie": result.cookie } },
      );
    }

    // Redirect flow for the Telegram Login Widget (data-auth-url). Avoids the widget's
    // eval()-based data-onauth callback, which the CSP (no 'unsafe-eval') blocks.
    if (method === "GET" && pathname === "/auth/telegram/callback") {
      const fail = (error: string) =>
        new Response(null, {
          status: 303,
          headers: { Location: `/?login_error=${encodeURIComponent(error)}`, "Cache-Control": "no-store" },
        });
      if (!isSameOriginMutation(request, publicUrl)) {
        return fail("Invalid request origin.");
      }
      const payload: Record<string, string> = {};
      for (const [key, value] of url.searchParams) payload[key] = value;
      const result = await signInWithTelegram(request, payload);
      if (!result.ok) return fail(result.error);
      return new Response(null, {
        status: 303,
        headers: { Location: "/", "Set-Cookie": result.cookie, "Cache-Control": "no-store" },
      });
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      if (!isSameOriginMutation(request, publicUrl)) {
        return jsonResponse({ error: "Invalid request origin." }, { status: 403 });
      }
      const resolved = await resolveSession(request);
      if (resolved && !resolved.user.forced) {
        const body = await readJsonBody(request);
        if (body?.all === true) {
          revokeAllUserSessions(db, resolved.user.userId);
        } else {
          await revokeWebSession(db, resolved.token);
        }
      }
      const clear = buildClearSessionCookie(isSecureRequest(request, publicUrl));
      return jsonResponse({ ok: true }, { headers: { "Set-Cookie": clear } });
    }

    if (pathname.startsWith("/api/")) {
      const resolved = await resolveSession(request);
      if (!resolved) {
        return jsonResponse({ error: "Authentication required." }, { status: 401 });
      }
      const userId = resolved.user.userId;

      if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        if (!isSameOriginMutation(request, publicUrl)) {
          return jsonResponse({ error: "Invalid request origin." }, { status: 403 });
        }
      }

      try {
        if (method === "GET" && pathname === "/api/portfolio/overview") {
          const bucketName = parseBucketParam(url.searchParams.get("bucket"));
          const filter = parseFilterParam(url.searchParams.get("filter"));
          const refresh = url.searchParams.get("refresh") === "1";
          const overview = await loadWebOverview(db, userId, {
            bucketName,
            filter,
            refresh,
            runtime: options.reportRuntime,
          });
          return jsonResponse(overview);
        }

        if (method === "GET" && pathname === "/api/portfolio/chart") {
          const kind = parsePersonalKind(url.searchParams.get("kind"));
          const filter = parseFilterParam(url.searchParams.get("filter"));
          const bucketName = parseBucketParam(url.searchParams.get("bucket"));
          const benchmark = parseBenchmark(url.searchParams.get("benchmark"));
          const refresh = url.searchParams.get("refresh") === "1";
          const chart = await loadWebPersonalChart(db, userId, {
            kind,
            filter,
            bucketName,
            benchmark,
            refresh,
            request: fetcher,
            viewLoader: options.reportRuntime?.view,
            datasetLoader: options.reportRuntime?.chart,
          });
          return jsonResponse(chart);
        }

        if (method === "GET" && pathname === "/api/tickers/search") {
          const query = url.searchParams.get("q") ?? "";
          let results = null;
          try {
            results = await searchTickersViaIbkr(db, userId, query, now());
          } catch (err) {
            console.warn(`IBKR search fallback to Yahoo for "${query}":`, err);
          }
          if (!results || !results.length) {
            results = await searchTickers(query, fetcher, now());
          }
          return jsonResponse({ results });
        }

        if (method === "GET" && pathname === "/api/tickers/snapshots") {
          const raw = url.searchParams.get("symbols") ?? "";
          const symbols = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
          const contractSymbols = symbols.filter((symbol) => symbol.startsWith("CONID:") || isWarrantSymbol(symbol)).slice(0, 30);
          const contractSnapshots = await Promise.allSettled(
            contractSymbols.map((symbol) =>
              isWarrantSymbol(symbol)
                ? fetchWarrantSnapshot(symbol, fetcher, now(), db)
                : fetchContractSnapshotViaIbkr(db, userId, symbol, now())
            ),
          );
          const contractMap = new Map(contractSymbols.flatMap((symbol, index) => {
            const result = contractSnapshots[index];
            return result.status === "fulfilled" && result.value ? [[symbol, result.value] as const] : [];
          }));
          const marketSymbols = symbols.filter((symbol) => !contractSymbols.includes(symbol));
          const yahooMap = new Map(
            (await fetchTickerSnapshots(marketSymbols, fetcher, now()))
              .filter((snapshot) => !snapshot.error)
              .map((snapshot) => [snapshot.symbol, snapshot]),
          );
          const missing = marketSymbols.filter((symbol) => !yahooMap.has(symbol));
          let ibMap: Map<string, Awaited<ReturnType<typeof fetchTickerSnapshots>>[number]> | null = null;
          if (missing.length) {
            try {
              ibMap = await fetchTickerSnapshotsViaIbkr(db, userId, missing, now());
            } catch (err) {
              console.warn("IBKR snapshot fallback failed:", err);
            }
          }
          const snapshots = symbols
            .map((symbol) => contractMap.get(symbol) ?? yahooMap.get(symbol) ?? ibMap?.get(symbol))
            .filter((snapshot): snapshot is NonNullable<typeof snapshot> => Boolean(snapshot));
          return jsonResponse({ snapshots });
        }

        const tickerChartMatch = pathname.match(/^\/api\/ticker\/([^/]+)\/chart$/);
        if (method === "GET" && tickerChartMatch) {
          const symbol = sanitizeSymbol(decodeURIComponent(tickerChartMatch[1]));
          if (!symbol) {
            return jsonResponse({ error: "Invalid ticker symbol." }, { status: 400 });
          }
          const rangeParam = (url.searchParams.get("range") ?? "1d").toLowerCase();
          const range: TickerRange = isValidTickerRange(rangeParam) ? rangeParam : "1d";
          const loadChart = async () => {
            if (isWarrantSymbol(symbol)) return await fetchWarrantChart(symbol, range, fetcher, now(), db);
            if (symbol.startsWith("CONID:")) {
              const contractChart = await fetchTickerChartViaIbkr(db, userId, symbol, range, now());
              if (!contractChart) throw new Error("This instrument's chart needs an IBKR connection.");
              return contractChart;
            }
            let yahooChart: Awaited<ReturnType<typeof fetchTickerChart>> | null = null;
            let yahooError: unknown;
            try {
              yahooChart = await fetchTickerChart(symbol, range, fetcher, now());
              if (yahooChart.bars.length) return yahooChart;
            } catch (err) {
              yahooError = err;
            }
            try {
              const ibChart = await fetchTickerChartViaIbkr(db, userId, symbol, range, now());
              if (ibChart && ibChart.bars.length) {
                if (yahooChart) {
                  return {
                    ...ibChart,
                    symbol: yahooChart.symbol,
                    name: yahooChart.name && yahooChart.name !== yahooChart.symbol ? yahooChart.name : ibChart.name,
                    stats: {
                      ...ibChart.stats,
                      fiftyTwoWeekHigh: ibChart.stats.fiftyTwoWeekHigh ?? yahooChart.stats.fiftyTwoWeekHigh,
                      fiftyTwoWeekLow: ibChart.stats.fiftyTwoWeekLow ?? yahooChart.stats.fiftyTwoWeekLow,
                    },
                  };
                }
                return ibChart;
              }
            } catch (err) {
              console.warn(`IBKR chart fallback failed for ${symbol} (${range}):`, err);
            }
            if (yahooError) throw yahooError;
            return yahooChart ?? await fetchTickerChart(symbol, range, fetcher, now());
          };
          // context=0 lets the client fetch the chart without waiting on the portfolio-derived
          // position context (loaded separately via /context).
          if (url.searchParams.get("context") === "0") {
            return jsonResponse({ chart: await loadChart() });
          }
          const [chart, userContext] = await Promise.all([
            loadChart(),
            loadUserTickerContext(db, userId, symbol, options.reportRuntime),
          ]);
          return jsonResponse({ chart, userContext });
        }

        const tickerHoldingsMatch = pathname.match(/^\/api\/ticker\/([^/]+)\/holdings$/);
        if (method === "GET" && tickerHoldingsMatch) {
          return jsonResponse(await fetchTickerHoldings(decodeURIComponent(tickerHoldingsMatch[1]), fetcher, now()));
        }

        const tickerEarningsMatch = pathname.match(/^\/api\/ticker\/([^/]+)\/earnings$/);
        if (method === "GET" && tickerEarningsMatch) {
          const symbol = sanitizeSymbol(decodeURIComponent(tickerEarningsMatch[1]));
          if (!symbol) {
            return jsonResponse({ error: "Invalid ticker symbol." }, { status: 400 });
          }
          if (symbol.startsWith("CONID:") || isWarrantSymbol(symbol)) {
            return jsonResponse({
              symbol,
              timezone: "America/New_York",
              sources: [],
              recent: null,
              next: null,
              upcoming: [],
              history: [],
            });
          }
          const chart1d = await fetchTickerChart(symbol, "1d", fetcher, now()).catch(() => null);
          const exchange = chart1d?.exchange || url.searchParams.get("exchange") || undefined;
          const timezone = chart1d?.timezone || url.searchParams.get("tz") || "America/New_York";
          const [earnings, dailyBars] = await Promise.all([
            fetchTickerEarnings(symbol, {
              exchange,
              timezone,
              schedule: chart1d?.marketStatus.schedule ?? null,
              request: fetcher,
              nowMs: now(),
            }),
            fetchDaily5yBars(symbol, timezone, fetcher, now()),
          ]);
          const history = attachNextDayCloses({
            reports: earnings.history,
            dailyBars,
            timezone,
            currentPrice: chart1d?.price ?? null,
            marketStatus: chart1d?.marketStatus ?? null,
            nowMs: now(),
          });
          if (earnings.recent) {
            const bars = earnings.recent.isToday
              ? (chart1d?.bars ?? [])
              : await fetchIntraday5dBars(symbol, fetcher, now());
            const sharpMoves = bars.length
              ? detectSharpPriceMoves(bars, earnings.recent.windowStart, earnings.recent.windowEnd)
              : [];
            return jsonResponse({
              ...earnings,
              history,
              recent: { ...earnings.recent, sharpMoves },
            });
          }
          return jsonResponse({ ...earnings, history });
        }

        const tickerContextMatch = pathname.match(/^\/api\/ticker\/([^/]+)\/context$/);
        if (method === "GET" && tickerContextMatch) {
          const symbol = sanitizeSymbol(decodeURIComponent(tickerContextMatch[1]));
          if (!symbol) {
            return jsonResponse({ error: "Invalid ticker symbol." }, { status: 400 });
          }
          const userContext = await loadUserTickerContext(db, userId, symbol, options.reportRuntime);
          return jsonResponse({ userContext });
        }

        if (method === "GET" && pathname === "/api/brokers/status") {
          const integrations = getUserIntegrations(db, userId);
          if (!integrations.some(i => i.kind === "ibkr")) {
            const brokers = integrations.filter(i => i.kind === "t212").map(integration => {
              const checks = trading212SyncChecks(db, integration);
              const state = checks.some(c => c.state === "error") ? "blocked"
                : checks.some(c => c.state === "pending") ? "recovering"
                : checks.every(c => c.state === "ok") ? "ready" : "unknown";
              return { kind: "t212", integrationId: integration.id, state, checks };
            });
            return jsonResponse({ brokers }, { cacheControl: "no-store" });
          }
          const brokers = await Promise.all(
            userIbkrGateways(userId).map(async ({ host }) => {
              const health = await gatewayMonitor.read(host);
              const restart = restartProgress.get(host);
              return {
                kind: "ibkr",
                host,
                state: health.state,
                reason: health.reason ?? null,
                message: health.message,
                restart: restart && now() - restart.at < 15 * 60_000 ? restart : null,
              };
            }),
          );
          return jsonResponse({ brokers }, { cacheControl: "no-store" });
        }

        if (method === "POST" && pathname === "/api/brokers/restart") {
          const body = await readJsonBody(request);
          const host = typeof body?.host === "string" ? body.host : "";
          const gateway = userIbkrGateways(userId).find((g) => g.host === host);
          if (!gateway) {
            return jsonResponse({ error: "Unknown IB Gateway." }, { status: 404 });
          }
          if (!authLimiter.allow(`restart:${userId}`, now())) {
            return jsonResponse({ error: "Too many restarts. Wait a minute." }, { status: 429 });
          }
          const update = (message: string, ready?: boolean) => {
            restartProgress.set(host, { at: now(), message, done: ready === true });
          };
          update("Restart requested…");
          void gatewayRecovery.restartAndFollow(gateway.integration, update, true).catch((error) => {
            console.warn(`[Eyri Web] Gateway restart for ${host} failed:`, error);
            update(error instanceof Error && "userMessage" in error
              ? String((error as { userMessage: unknown }).userMessage)
              : "Gateway restart failed. Ask admin to check it.", true);
          });
          return jsonResponse({ ok: true }, { status: 202 });
        }

        if (method === "GET" && pathname === "/api/watchlist") {
          return jsonResponse({ watchlist: await listLabeledWatchlist(db, userId) });
        }

        if (method === "POST" && pathname === "/api/watchlist") {
          const body = await readJsonBody(request);
          const symbol = typeof body?.symbol === "string" ? body.symbol : "";
          const added = addWatchlistSymbol(db, userId, symbol, now());
          return jsonResponse({ added, watchlist: await listLabeledWatchlist(db, userId) }, { status: 201 });
        }

        const watchDeleteMatch = pathname.match(/^\/api\/watchlist\/([^/]+)$/);
        if (method === "DELETE" && watchDeleteMatch) {
          const symbol = decodeURIComponent(watchDeleteMatch[1]);
          removeWatchlistSymbol(db, userId, symbol);
          return jsonResponse({ watchlist: await listLabeledWatchlist(db, userId) });
        }

        return jsonResponse({ error: "API route not found." }, { status: 404 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = /not found/i.test(message) ? 404 : /invalid|limit/i.test(message) ? 400 : 500;
        return jsonResponse({ error: message }, { status });
      }
    }

    return jsonResponse({ error: "Not found." }, { status: 404 });
  };
}

export async function resolveBotUsernameFromToken(
  token: string | undefined,
  request: typeof fetch = fetch,
): Promise<string | null> {
  if (!token) return null;
  try {
    const res = await request(`https://api.telegram.org/bot${token}/getMe`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.result?.username === "string" ? data.result.username : null;
  } catch {
    return null;
  }
}

export function startWebHttpServer(
  db: Database,
  options: WebServerOptions = {},
) {
  const configuredPort = Deno.env.get("EYRI_WEB_PORT") ?? "3000";
  if (!/^\d+$/.test(configuredPort)) {
    throw new Error("EYRI_WEB_PORT must be an integer between 0 and 65535.");
  }
  const port = Number(configuredPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("EYRI_WEB_PORT must be an integer between 0 and 65535.");
  }
  if (port === 0) return null;
  const hostname = Deno.env.get("EYRI_WEB_HOST") ?? "127.0.0.1";
  return Deno.serve(
    {
      hostname,
      port,
      onListen: () =>
        console.log(`Eyri Web listening at http://${hostname}:${port}`),
    },
    createWebHttpHandler(db, options),
  );
}
