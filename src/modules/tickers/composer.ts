import { sharedYahooHistoryCache } from "../market_data/yahoo.ts";
import { Composer, InputFile } from "grammy";
import { fetchConversionRates } from "../../utils/exchange_rates.ts";
import { UserFacingError } from "../../utils/user_error.ts";
import { buildPortfolioChart, renderPortfolioChart } from "./portfolio_chart.ts";
import { portfolioPositionsInCurrency } from "../integrations/usd.ts";
import { parsePerformanceArgs, parseReportArgs, type ReportFilter } from "./performance_command.ts";
import type { CustomContext } from "../bot/types.ts";
import { logUserError, replyUserError } from "../bot/errors.ts";
import { withIbkrReportRecovery } from "../bot/ibkr_report.ts";
import { richTextMessage, showRichMessage } from "../bot/rich.ts";
import { selectPortfolioSubject } from "../bot/portfolio_subject.ts";
import {
  applyBucketAllocations,
  findOpenPortfolioLots,
  matchOrderTickers,
} from "./bucket_allocations.ts";
import {
  allocateToBucket,
  createBucket,
  deleteBucket,
  formatBucketShare,
  getTransferredBucketShare,
  getUserBucket,
  getUserBuckets,
  moveTransactionToBucket,
  readBucketAllocations,
  readBucketAssignments,
  removeTransactionFromBucket,
  setBucketIncluded,
  transferBucketAccess,
} from "../database/bucket.ts";
import { fetchPortfolioView, hasPortfolioViewIntegrations } from "./portfolio_view.ts";
import {
  getUserIntegrations,
  hasUserIntegrations,
  type Integration,
} from "../database/integration.ts";
import { fetchIntegratedHistoryOrders } from "../integrations/service.ts";
import { gatewayRecovery, getRestartContainerName } from "../integrations/ibkr/recovery.ts";
import { fetchIntegratedIbkrStockQuotes } from "../integrations/ibkr/quotes.ts";
import { getRsuAwards, removeRsuAwards, saveRsuAward } from "../database/rsu.ts";
import { buildRsuGroups, buildRsuSummary, getRsuView, parseRsuAward, parseRsuDate } from "./rsu.ts";
import {
  escapeHtml,
  formatDecoratedTicker,
  formatTickerDecorations,
  parseDecorateCommand,
  parseLabelCommand,
  parseLinkCommand,
  readTickerDecorations,
  readTickerEmojiMappings,
  readTickerLabelLinks,
  readTickerLabelPreferences,
  setTickerDecoration,
  setTickerLabelLink,
  setTickerLabelPreference,
} from "./decorations.ts";
import { removeTickerEmojiPack, syncTickerEmojiPack } from "./emoji_pack.ts";
import {
  buildBoughtDailyPositions,
  buildIntegratedAllTimePerformanceList,
  buildIntegratedDailyPerformanceList,
  buildIntegratedHistoryGroups,
  buildIntegratedHistory,
  buildIntegratedHistorySections,
  buildIntegratedPerformanceList,
  buildIntegratedSoldPerformanceList,
  buildIntegratedTickerList,
  formatOptionTicker,
  isOptionPosition,
  isStockPosition,
  parsePriceOverrides,
} from "./portfolio.ts";

export const tickersComposer = new Composer<CustomContext>();
tickersComposer.use(selectPortfolioSubject);

const htmlReplyOptions = {
  parse_mode: "HTML" as const,
  link_preview_options: {
    is_disabled: true,
  },
};

async function replyPortfolioText(ctx: CustomContext, text: string) {
  await showRichMessage(ctx, richTextMessage(text));
}

const BUCKET_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;
// bucket:OWNER_ID:ACTION:NAME:DISPLAY_INDEX, at most 64 bytes.
const BUCKET_TOGGLE_PATTERN =
  /^bucket:(\d+):(move|remove):([A-Za-z][A-Za-z0-9_]{0,19}):([1-9]\d{0,5})$/;

function parseOptionalBucketName(input: unknown) {
  const name = typeof input === "string" ? input.trim() : "";
  return name && name.length > 0 ? name : null;
}

function isValidBucketName(name: string) {
  return BUCKET_NAME_PATTERN.test(name);
}

function formatBucketNameHelp() {
  return "Bucket names must be up to 20 characters, start with a letter, and contain only letters, numbers, and underscores.";
}

function parseTelegramId(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : null;
}

// Accepts 50 or 50% (decimals allowed), above 0 and up to 100.
function parseSharePercent(value: string) {
  const match = value.match(/^(\d+(?:\.\d+)?)%?$/);
  const percent = match ? Number(match[1]) : NaN;
  return percent > 0 && percent <= 100 ? percent / 100 : null;
}

// /bucket transfer NAME [PERCENT] [TELEGRAM_ID]. A lone number stays a
// Telegram ID for compatibility; a lone percentage needs the % sign.
function parseBucketCommand(input: unknown) {
  const parts =
    typeof input === "string" ? input.trim().split(/\s+/).filter(Boolean) : [];
  const [action, name, ...rest] = parts;
  if (
    !name ||
    !["new", "remove", "move", "transfer", "include", "exclude"].includes(action)
  ) {
    return null;
  }
  if (rest.length === 0) return { action, name };
  if (action === "move") {
    // /bucket move NAME TICKER AMOUNT moves part of a holding.
    const [ticker, amountValue] = rest;
    const amount = /^\d+(?:\.\d+)?$/.test(amountValue ?? "")
      ? Number(amountValue)
      : 0;
    return rest.length === 2 && /^[A-Za-z0-9._-]{1,32}$/.test(ticker) &&
        amount > 0
      ? { action, name, ticker, amount }
      : null;
  }
  if (action !== "transfer" || rest.length > 2) return null;

  if (rest.length === 2) {
    const share = parseSharePercent(rest[0]);
    const recipientId = parseTelegramId(rest[1]);
    return share === null || recipientId === null
      ? null
      : { action, name, share, recipientId };
  }
  if (rest[0].endsWith("%")) {
    const share = parseSharePercent(rest[0]);
    return share === null ? null : { action, name, share };
  }
  const recipientId = parseTelegramId(rest[0]);
  return recipientId === null ? null : { action, name, recipientId };
}

function formatBucketList(
  db: CustomContext["db"],
  buckets: ReturnType<typeof getUserBuckets>,
) {
  if (buckets.length === 0) {
    return "No buckets yet.";
  }
  // Owners see how much of each bucket they have granted.
  const transferred = new Map(
    buckets.filter((bucket) => bucket.ownerUserId === bucket.userId)
      .map((bucket) => [
        bucket.name,
        getTransferredBucketShare(db, bucket.userId, bucket.name),
      ]),
  );

  return buckets
    .map((bucket, index) => {
      const details = [
        bucket.ownerUserId !== bucket.userId ? `shared by ${bucket.ownerUserId}` : "",
        bucket.share !== 1 ? formatBucketShare(bucket.share) : "",
        transferred.get(bucket.name)
          ? `transferred ${formatBucketShare(transferred.get(bucket.name) ?? 0)}`
          : "",
        bucket.included ? "included" : "",
      ].filter(Boolean);
      return `${index + 1}. ${escapeHtml(bucket.name)}${details.length ? ` (${details.join(", ")})` : ""}`;
    })
    .join("\n");
}

async function resolveBucketName(ctx: CustomContext, input: unknown = ctx.match) {
  if (!ctx.dbEntities.user) {
    await ctx.text("start");
    return undefined;
  }

  const bucketName = parseOptionalBucketName(input);
  if (bucketName === null) {
    return null;
  }

  if (!isValidBucketName(bucketName)) {
    await ctx.reply(formatBucketNameHelp());
    return undefined;
  }

  const bucket = getUserBucket(ctx.db, ctx.dbEntities.user.userId, bucketName);
  if (!bucket) {
    await ctx.reply(
      `Bucket not found: ${escapeHtml(bucketName)}`,
      htmlReplyOptions,
    );
    return undefined;
  }

  return bucket.name;
}

export async function fetchBucketedPositions(
  ctx: CustomContext,
  bucketName: string | null,
  filter: ReportFilter = null,
  dailyPnl = false,
) {
  const userId = ctx.dbEntities.user?.userId;
  if (!userId) {
    return [];
  }

  return (await fetchPortfolioView(ctx.db, userId, bucketName, {
    warrantQuotes: filter !== "stocks",
    dailyPnl,
    gatewayRecovery: ctx.ibkrReportRecovery,
  })).positions;
}

async function fetchBucketedHistoryOrders(
  ctx: CustomContext,
  bucketName: string | null,
) {
  const userId = ctx.dbEntities.user?.userId;
  if (!userId) {
    return [];
  }

  return (await fetchPortfolioView(ctx.db, userId, bucketName, {
    positions: false,
    displayHistory: true,
    gatewayRecovery: ctx.ibkrReportRecovery,
  })).historyOrders;
}

async function readTickerDisplayPreferences(userId: number) {
  const [tickerDecorations, tickerLabelPreferences, tickerLabelLinks] =
    await Promise.all([
      readTickerDecorations(userId),
      readTickerLabelPreferences(userId),
      readTickerLabelLinks(userId),
    ]);
  const tickerEmojiMappings = await readTickerEmojiMappings();

  return {
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  };
}

function createTickerFormatter({
  tickerDecorations,
  tickerLabelPreferences,
  tickerLabelLinks,
  tickerEmojiMappings,
}: Awaited<ReturnType<typeof readTickerDisplayPreferences>>) {
  return (ticker: string) =>
    formatOptionTicker(
      ticker,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
    );
}

async function buildBucketMoveHtml(
  ctx: CustomContext,
  userId: number,
  bucketName: string,
  orders: Awaited<ReturnType<typeof fetchIntegratedHistoryOrders>>,
) {
  const preferences = await readTickerDisplayPreferences(userId);
  const transactionBuckets = readBucketAssignments(ctx.db, userId);
  const history = await buildIntegratedHistorySections({
    currency: ctx.dbEntities.user?.currency ?? "USD",
    orders,
    ...preferences,
    formatLineSuffix: (group, displayIndex) => {
      const moved = transactionBuckets.get(group.transactionKey) === bucketName;
      // Bucket names match BUCKET_NAME_PATTERN, so they are attribute-safe.
      const data = `bucket:${userId}:${moved ? "remove" : "move"}:${bucketName}:${displayIndex}`;
      return `<tg-button type="callback_data" style="${moved ? "success" : "danger"}" data="${data}">${moved ? "Remove" : "Move"}</tg-button>`;
    },
  });
  if (!history) return "";

  const blocks = [`<h2>Bucket ${escapeHtml(bucketName)}</h2>`];
  for (const { header, lines } of history.sections) {
    blocks.push(`<h3>${header}</h3>`);
    for (const line of lines) {
      blocks.push(`<p>${line.text}</p>`);
    }
  }
  blocks.push(`<p><b>${history.total}</b></p>`);
  return blocks.join("\n");
}

// Owner orders with partial bucket parts split out, as reports see them.
async function fetchAllocatedOrders(ctx: CustomContext, userId: number) {
  return applyBucketAllocations(
    await fetchIntegratedHistoryOrders(ctx.db, userId),
    readBucketAllocations(ctx.db, userId),
  );
}

const formatQuantity = (value: number) => String(Number(value.toFixed(6)));

async function moveStocksToBucket(
  ctx: CustomContext,
  bucketName: string,
  tickerInput: string,
  amount: number,
) {
  const userId = ctx.dbEntities.user?.userId;
  if (!userId) return;
  if (!hasUserIntegrations(ctx.db, userId)) {
    await ctx.text("no_integrations");
    return;
  }
  const orders = await fetchAllocatedOrders(ctx, userId);
  const market = sharedYahooHistoryCache(ctx.db);
  const tickers = matchOrderTickers(orders, tickerInput, order => market.portfolioSymbol(order));
  if (tickers.length !== 1) {
    await ctx.reply(
      tickers.length
        ? `Several tickers match ${escapeHtml(tickerInput)}: ${tickers.map(escapeHtml).join(", ")}. Use the full ticker.`
        : `No purchases found for ${escapeHtml(tickerInput)}.`,
      htmlReplyOptions,
    );
    return;
  }
  const [ticker] = tickers;
  const lots = findOpenPortfolioLots(
    orders,
    readBucketAssignments(ctx.db, userId),
    ticker,
  );
  const available = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (amount > available + 1e-9) {
    await ctx.reply(
      `Only ${formatQuantity(available)} ${escapeHtml(ticker)} can be moved from your portfolio.`,
      htmlReplyOptions,
    );
    return;
  }
  // Oldest open purchases move first, as FIFO matching would sell them.
  const parts: { transactionKey: string; quantity: number }[] = [];
  let remaining = amount;
  for (const lot of lots) {
    if (remaining <= 1e-9) break;
    const quantity = Math.min(lot.quantity, remaining);
    parts.push({ transactionKey: lot.transactionKey, quantity });
    remaining -= quantity;
  }
  const result = allocateToBucket({ database: ctx.db, userId, bucketName, parts });
  await ctx.reply(
    result.success
      ? `Moved ${formatQuantity(amount)} ${escapeHtml(ticker)} to ${escapeHtml(bucketName)}. Use /bucket move ${escapeHtml(bucketName)} to return them.`
      : result.error ?? "Failed to move stocks",
    htmlReplyOptions,
  );
}

async function replyBucketMoveHistory(ctx: CustomContext, bucketName: string) {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  const userId = ctx.dbEntities.user.userId;
  if (!hasUserIntegrations(ctx.db, userId)) {
    await ctx.text("no_integrations");
    return;
  }

  const orders = await fetchAllocatedOrders(ctx, userId);
  const html = await buildBucketMoveHtml(ctx, userId, bucketName, orders);
  if (!html) {
    await ctx.text("no_positions");
    return;
  }

  await showRichMessage(ctx, { html });
}

function formatPackSyncResult(
  action: "created" | "synced",
  result: Awaited<ReturnType<typeof syncTickerEmojiPack>>,
) {
  const parts = [
    `Emoji pack ${action}: ${escapeHtml(result.packName)}`,
    `Tickers: ${result.totalTickers}`,
    `Added: ${result.added.length}`,
    `Skipped: ${result.skipped.length}`,
  ];

  if (result.errors.length > 0) {
    parts.push(
      `Errors: ${result.errors.length}`,
      `<code>${escapeHtml(result.errors.slice(0, 10).join("\n"))}</code>`,
    );
  }

  parts.push(`https://t.me/addemoji/${escapeHtml(result.packName)}`);

  return parts.join("\n");
}

function toDumpablePosition(position: unknown) {
  return JSON.parse(
    JSON.stringify(position, (_key, value) =>
      value instanceof Date ? value.toISOString() : value,
    ),
  );
}

async function replyJsonDump(ctx: CustomContext, value: unknown) {
  const json = JSON.stringify(value, null, 2);
  await showRichMessage(ctx, { html: `<pre><code>${escapeHtml(json)}</code></pre>` });
}

async function replyIntegrationError(ctx: CustomContext, error: unknown) {
  await replyUserError(ctx, error);
}

tickersComposer.command("buckets", async (ctx) => {
  if (!ctx.dbEntities.user) {
    await ctx.text("start");
    return;
  }

  const buckets = getUserBuckets(ctx.db, ctx.dbEntities.user.userId);
  await replyPortfolioText(ctx, formatBucketList(ctx.db, buckets));
});

tickersComposer.command("bucket", async (ctx) => {
  if (!ctx.dbEntities.user) {
    await ctx.text("start");
    return;
  }

  const parsed = parseBucketCommand(ctx.match);
  if (!parsed || !isValidBucketName(parsed.name)) {
    await ctx.reply(
      [
        "Use /bucket new NAME, /bucket remove NAME, /bucket move NAME [TICKER AMOUNT], /bucket transfer NAME [PERCENT] [TELEGRAM_ID], /bucket include NAME, or /bucket exclude NAME.",
        "For a partial share, use /bucket transfer NAME 50 TELEGRAM_ID, or reply with /bucket transfer NAME 50%.",
        formatBucketNameHelp(),
      ].join("\n\n"),
    );
    return;
  }

  if (parsed.action === "new") {
    const result = await createBucket({
      database: ctx.db,
      userId: ctx.dbEntities.user.userId,
      name: parsed.name,
    });
    await ctx.reply(
      result.success
        ? `Bucket created: ${escapeHtml(parsed.name)}`
        : (result.error ?? "Failed to create bucket"),
      htmlReplyOptions,
    );
    return;
  }

  if (parsed.action === "remove") {
    const shared = getUserBucket(ctx.db, ctx.dbEntities.user.userId, parsed.name)
      ?.ownerUserId !== ctx.dbEntities.user.userId;
    const result = await deleteBucket({
      database: ctx.db,
      userId: ctx.dbEntities.user.userId,
      name: parsed.name,
    });
    await ctx.reply(
      result.success
        ? `${shared ? "Bucket access removed" : "Bucket removed"}: ${escapeHtml(parsed.name)}`
        : (result.error ?? "Failed to remove bucket"),
      htmlReplyOptions,
    );
    return;
  }

  const bucket = getUserBucket(ctx.db, ctx.dbEntities.user.userId, parsed.name);
  if (!bucket) {
    await ctx.reply(
      `Bucket not found: ${escapeHtml(parsed.name)}`,
      htmlReplyOptions,
    );
    return;
  }

  try {
    if (parsed.action === "transfer") {
      const replyUser = ctx.message?.reply_to_message?.from;
      const recipientId = parsed.recipientId ??
        (replyUser && !replyUser.is_bot ? replyUser.id : undefined);
      if (!recipientId) {
        await ctx.reply("Reply to the recipient's message with /bucket transfer NAME [PERCENT%], or use /bucket transfer NAME [PERCENT] TELEGRAM_ID.");
        return;
      }
      const result = transferBucketAccess({
        database: ctx.db, userId: ctx.dbEntities.user.userId,
        name: bucket.name, recipientId, share: parsed.share,
      });
      const grantedShare = result.success ? result.data?.share ?? 1 : 1;
      const share = grantedShare !== 1
        ? ` (${formatBucketShare(grantedShare)})`
        : "";
      await ctx.reply(result.success
        ? `Bucket access granted: ${escapeHtml(bucket.name)}${share} to ${recipientId}. They can use /bucket include ${escapeHtml(bucket.name)} to merge it into their portfolio.`
        : result.error ?? "Failed to transfer bucket access", htmlReplyOptions);
      return;
    }
    if (parsed.action === "include" || parsed.action === "exclude") {
      const included = parsed.action === "include";
      const result = setBucketIncluded({
        database: ctx.db, userId: ctx.dbEntities.user.userId,
        name: bucket.name, included,
      });
      await ctx.reply(result.success
        ? `Bucket ${included ? "included in" : "excluded from"} your portfolio: ${escapeHtml(bucket.name)}`
        : result.error ?? "Failed to update bucket inclusion", htmlReplyOptions);
      return;
    }
    if (bucket.ownerUserId !== ctx.dbEntities.user.userId) {
      await ctx.reply("Only the bucket owner can change its trades.");
      return;
    }
    if (parsed.ticker && parsed.amount) {
      await moveStocksToBucket(ctx, bucket.name, parsed.ticker, parsed.amount);
      return;
    }
    await replyBucketMoveHistory(ctx, bucket.name);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.callbackQuery(BUCKET_TOGGLE_PATTERN, async (ctx) => {
  const userId = ctx.dbEntities.user?.userId;
  const [, owner, action, bucketName, displayIndexValue] = ctx.match;
  if (!userId || Number(owner) !== userId) {
    await ctx.answerCallbackQuery({
      text: "This bucket menu belongs to another user.",
    });
    return;
  }

  const bucket = getUserBucket(ctx.db, userId, bucketName);
  if (!bucket || bucket.ownerUserId !== userId) {
    await ctx.answerCallbackQuery({
      text: bucket
        ? "Only the bucket owner can change its trades."
        : `Bucket not found: ${bucketName}`,
    });
    return;
  }
  if (!hasUserIntegrations(ctx.db, userId)) {
    await ctx.answerCallbackQuery();
    await ctx.text("no_integrations");
    return;
  }

  const displayIndex = Number(displayIndexValue);
  let answered = false;
  try {
    const rawOrders = await fetchIntegratedHistoryOrders(ctx.db, userId);
    const orders = applyBucketAllocations(
      rawOrders,
      readBucketAllocations(ctx.db, userId),
    );
    const group = buildIntegratedHistoryGroups(orders)[displayIndex - 1];
    if (!group) {
      answered = true;
      await ctx.answerCallbackQuery({
        text: `Transaction not found: ${displayIndex}`,
      });
      return;
    }

    const args = {
      database: ctx.db,
      userId,
      bucketName: bucket.name,
      transactionKey: group.transactionKey,
    };
    const result = action === "move"
      ? await moveTransactionToBucket(args)
      : await removeTransactionFromBucket(args);
    answered = true;
    await ctx.answerCallbackQuery({
      text: result.success
        ? `${action === "move" ? "Moved to" : "Removed from"} ${bucket.name}`
        : result.error ?? "Failed to update bucket",
    });
    if (!result.success) return;

    // Re-split: returning or moving a partial part changes the allocations.
    const updatedOrders = applyBucketAllocations(
      rawOrders,
      readBucketAllocations(ctx.db, userId),
    );
    const html = await buildBucketMoveHtml(
      ctx,
      userId,
      bucket.name,
      updatedOrders,
    );
    if (html) await showRichMessage(ctx, { html }, true);
  } catch (error) {
    if (!answered) await ctx.answerCallbackQuery();
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("restart", async (ctx) => {
  const { message_id: commandId, message_thread_id: topicId, is_topic_message } = ctx.msg;
  const reply = (text: string, messageId = commandId) => ctx.reply(text, {
    ...(is_topic_message ? { message_thread_id: topicId } : {}),
    reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
  });
  if (!ctx.dbEntities.user) {
    await reply("Run /start to set up Eyri before restarting IB Gateway.");
    return;
  }

  try {
    const integrations = getUserIntegrations(
      ctx.db,
      ctx.dbEntities.user.userId,
    ).filter((item) => item.kind === "ibkr");
    if (!integrations.length) {
      await reply("You haven’t connected an IBKR account yet. Use /integrations to add one.");
      return;
    }

    const gateways = new Map<string, Integration>();
    const initialReplies = [];
    for (const integration of integrations) {
      try {
        const host = getRestartContainerName(integration.credentials);
        if (!gateways.has(host)) gateways.set(host, integration);
      } catch (error) {
        logUserError(ctx, error);
        initialReplies.push(reply("I couldn’t find the address for one of your IB Gateways. Check it in /integrations."));
      }
    }

    for (const [host, integration] of gateways) {
      let replyTo = commandId;
      let sent = Promise.resolve();
      const post = (message: string) => {
        const text = gateways.size > 1 ? `${host} · ${message}` : message;
        sent = sent.then(async () => {
          const response = await reply(text, replyTo);
          replyTo = response.message_id;
        }).catch((error) => logUserError(ctx, error));
      };
      // A slow login should not keep this Telegram update or the sender's queue open.
      void gatewayRecovery.restartAndFollow(integration, post).catch((error) => {
        logUserError(ctx, error);
        post(error instanceof UserFacingError
          ? error.userMessage
          : "I couldn’t finish checking IB Gateway. Ask the bot admin to check its status.");
      });
      initialReplies.push(sent);
    }
    await Promise.all(initialReplies);
  } catch (error) {
    logUserError(ctx, error);
    await reply("I couldn’t start the IB Gateway restart. Ask the bot admin to check it.");
  }
});

tickersComposer.command("decorate", async (ctx) => {
  const parsed = parseDecorateCommand(ctx);
  if (!parsed || !ctx.from) {
    await ctx.text("decorate");
    return;
  }

  const scope = await setTickerDecoration(
    ctx.from.id,
    parsed.ticker,
    parsed.decorations,
  );
  await ctx.reply(
    `${formatTickerDecorations(parsed.decorations)} ${escapeHtml(
      parsed.ticker,
    )} decorated ${scope === "global" ? "for everyone" : "for you"} (${parsed.decorations.length}).`,
    htmlReplyOptions,
  );
});

tickersComposer.command("label", async (ctx) => {
  const parsed = parseLabelCommand(ctx.match || "");
  if (!parsed || !ctx.from) {
    await ctx.text("label");
    return;
  }

  const scope = await setTickerLabelPreference(
    ctx.from.id,
    parsed.ticker,
    parsed.label,
  );
  const labelStatus =
    parsed.label === false ? "hidden" : `set to ${escapeHtml(parsed.label)}`;
  await ctx.reply(
    `${escapeHtml(parsed.ticker)} label ${labelStatus} ${scope === "global" ? "for everyone" : "for you"}.`,
    htmlReplyOptions,
  );
});

tickersComposer.command("link", async (ctx) => {
  const parsed = parseLinkCommand(ctx.match || "");
  if (!parsed || !ctx.from) {
    await ctx.text("link");
    return;
  }

  const scope = await setTickerLabelLink(ctx.from.id, parsed.ticker, parsed.tag);
  const linkStatus =
    parsed.tag === false ? "removed" : `set to ${escapeHtml(parsed.tag)}`;
  await ctx.reply(
    `${escapeHtml(parsed.ticker)} link ${linkStatus} ${scope === "global" ? "for everyone" : "for you"}.`,
    htmlReplyOptions,
  );
});

tickersComposer.command("createpack", async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  try {
    const result = await syncTickerEmojiPack({
      api: ctx.api,
      database: ctx.db,
      ownerUserId: ctx.from.id,
      recreate: true,
    });
    await ctx.reply(formatPackSyncResult("created", result), htmlReplyOptions);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("syncpack", async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  try {
    const result = await syncTickerEmojiPack({
      api: ctx.api,
      database: ctx.db,
      ownerUserId: ctx.from.id,
      recreate: false,
    });
    await ctx.reply(formatPackSyncResult("synced", result), htmlReplyOptions);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("removepack", async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  try {
    const result = await removeTickerEmojiPack({
      api: ctx.api,
      database: ctx.db,
      ownerUserId: ctx.from.id,
    });
    await ctx.reply(
      `Emoji pack removed: ${escapeHtml(result.packName)}`,
      htmlReplyOptions,
    );
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command(["rsu", "rsu_at", "rsu_rm"], withIbkrReportRecovery, async (ctx) => {
	if (!ctx.dbEntities.user || !ctx.from) {
		await ctx.text("start");
		return;
	}
	const userId = ctx.dbEntities.user.userId;
	try {
		const command = ctx.msg?.text?.split(/[\s@]/)[0];
		const input = ctx.match.trim();
		if (command === "/rsu_rm") {
			const ticker = input.toUpperCase();
			if (!/^[A-Z][A-Z0-9.-]{0,19}$/.test(ticker)) {
				await ctx.reply("Use /rsu_rm TICKER.");
				return;
			}
			const exists = getRsuAwards(ctx.db, userId).some((award) =>
				award.ticker === ticker
			);
			removeRsuAwards(ctx.db, userId, ticker);
			await ctx.reply(
				exists
					? `Removed all ${ticker} RSU awards.`
					: `No RSU awards found for ${ticker}.`,
			);
			return;
		}
		let cutoff: string | undefined;
		if (command === "/rsu_at") {
			if (!/^\d{2}\.\d{2}\.\d{4}$/.test(input)) {
				await ctx.reply("Use /rsu_at DD.MM.YYYY.");
				return;
			}
			cutoff = parseRsuDate(input);
		} else if (input) {
			const award = parseRsuAward(ctx.match);
			saveRsuAward(ctx.db, userId, award);
			await ctx.reply(
				`Saved ${award.amount} ${award.ticker} RSUs with ${award.vesting.length} vesting dates.`,
			);
			return;
		}
		const now = new Date();
		const awards = getRsuAwards(ctx.db, userId);
		if (!awards.length) {
			await ctx.reply(
				"No RSU awards recorded.\n\nTo add an award (USD price, UTC dates):\n/rsu TICKER AMOUNT PRICE DD.MM.YY\nDD.MM.YY AMOUNT\nDD.MM.YY AMOUNT",
			);
			return;
		}
		const view = getRsuView(awards, now, cutoff);
		const vestings = [...view.upcoming, ...view.total, ...view.missed];
		const preferences = await readTickerDisplayPreferences(ctx.dbEntities.user.userId);
		const formatTicker = (ticker: string) =>
			formatDecoratedTicker(
				ticker,
				preferences.tickerDecorations,
				preferences.tickerLabelPreferences,
				preferences.tickerLabelLinks,
				preferences.tickerEmojiMappings,
			);
		const integrations = getUserIntegrations(ctx.db, userId).filter((item) =>
			item.kind === "ibkr"
		);
		const prices = new Map<string, number>();
		const notes: string[] = [];
		if (!integrations.length) {
			notes.push("Configure /ibkr to fetch current RSU prices.");
		} else if (vestings.length) {
			const quotes = await fetchIntegratedIbkrStockQuotes(
				integrations,
				vestings.map((vesting) => vesting.ticker),
				undefined,
				ctx.ibkrReportRecovery,
			);
			for (const [ticker, quote] of quotes) {
				if (quote.price !== undefined) {
					prices.set(ticker, quote.price);
				} else {
					notes.push(`${ticker}: price unavailable. ${quote.error ?? ""}`);
				}
			}
		}
		if (notes.length && vestings.length) throw new Error(notes.join("\n"));
		const currency = ctx.dbEntities.user.currency ?? "USD";
		const displayRate = (await fetchConversionRates(["USD"], currency)).get("USD")!;
		const groups = buildRsuGroups(view.upcoming, prices, formatTicker, now, currency, displayRate);
		groups.push(...notes.map(escapeHtml));
		groups.push(
			buildRsuSummary("Total", view.total, prices, view.start, view.end, currency, displayRate),
		);
		if (cutoff) {
			groups.push(
				buildRsuSummary(
					"Missed",
					view.missed,
					prices,
					cutoff,
					view.lastVesting,
					currency,
					displayRate,
				),
			);
		}
		await replyPortfolioText(ctx, groups.join("\n\n"));
	} catch (error) {
		await replyUserError(ctx, error);
	}
});

tickersComposer.command("portfolio", withIbkrReportRecovery, async (ctx) => {
	const bucketName = await resolveBucketName(ctx);
	if (bucketName === undefined || !ctx.dbEntities.user) return;
	if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
		await ctx.text("no_integrations");
		return;
	}
	try {
		const chart = await buildPortfolioChart(
			await fetchBucketedPositions(ctx, bucketName, "stocks"),
			fetch,
			ctx.dbEntities.user.currency ?? "USD",
		);
		if (!chart) {
			await ctx.text("no_positions");
			return;
		}
		const image = await renderPortfolioChart(chart);
		// Preserve the original PNG so text stays sharp when zooming.
		await ctx.replyWithDocument(new InputFile(image, "portfolio.png"), await ctx.ibkrReportRecovery?.replyOptions());
	} catch (error) {
		await replyIntegrationError(ctx, error);
	}
});

tickersComposer.command("dump_options", withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user) {
    await ctx.text("start");
    return;
  }

  const bucketName = await resolveBucketName(ctx);
  if (bucketName === undefined) return;

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const positions = await fetchBucketedPositions(ctx, bucketName, "options");
    await replyJsonDump(
      ctx,
      (await portfolioPositionsInCurrency(positions.filter(isOptionPosition), fetch, ctx.dbEntities.user.currency ?? "USD")).map(toDumpablePosition),
    );
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("dump_tickers", withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user) {
    await ctx.text("start");
    return;
  }

  const bucketName = await resolveBucketName(ctx);
  if (bucketName === undefined) return;

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const positions = await fetchBucketedPositions(ctx, bucketName, "stocks");
    await replyJsonDump(
      ctx,
      (await portfolioPositionsInCurrency(positions.filter(isStockPosition), fetch, ctx.dbEntities.user.currency ?? "USD")).map(toDumpablePosition),
    );
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command(["perf", "dpnl", "alltime", "number", "allnumber", "worth", "worthnumber"], withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  const hasCommand = (commands: string | string[]): boolean => ctx.hasCommand(commands);
  const defaultKind = hasCommand(["alltime", "allnumber"]) ? "alltime"
    : hasCommand(["worth", "worthnumber"]) ? "worth" : hasCommand("dpnl") ? "dpnl" : "perf";
  const args = hasCommand("number") ? parseReportArgs(ctx.match, defaultKind, true)
    : (() => { const parsed = parsePerformanceArgs(ctx.match, defaultKind === "dpnl"); return parsed ? { ...parsed, kind: defaultKind } : null; })();
  if (!args) {
    await ctx.reply("Use /perf, /dpnl, /alltime, or /worth [s/o/stocks/options] [BUCKET] (with optional b/bought/bN/boughtN for /dpnl), or /number [perf|alltime|worth|dpnl] [s/o/stocks/options] [BUCKET].");
    return;
  }
  const bucketName = await resolveBucketName(ctx, args.bucketName);
  if (bucketName === undefined) {
    return;
  }

  const preferences = await readTickerDisplayPreferences(ctx.dbEntities.user.userId);
  const {
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  } = preferences;
  const formatTicker = createTickerFormatter({
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  });

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const currency = ctx.dbEntities.user.currency ?? "USD";
    const isAllTime = args.kind === "alltime";
    const numberOnly = ctx.hasCommand(["number", "allnumber", "worthnumber"]);
    const showCurrentValue = args.kind === "worth";
    const isDaily = args.kind === "dpnl";
    const matchesFilter = args.filter === "stocks" ? isStockPosition
      : args.filter === "options" ? isOptionPosition : () => true;
    let performanceList: string;
    if (isAllTime) {
      const view = await fetchPortfolioView(
        ctx.db, ctx.dbEntities.user.userId, bucketName, {
          history: true, accountPerformance: args.filter === null,
          warrantQuotes: args.filter !== "stocks",
          gatewayRecovery: ctx.ibkrReportRecovery,
        },
      );
      performanceList = await buildIntegratedAllTimePerformanceList({
        currency,
        ...view,
        positions: view.positions.filter(matchesFilter),
        orders: view.orders.filter(matchesFilter),
        numberOnly,
        ...preferences,
        formatTicker,
      });
    } else if (isDaily && args.bought) {
      const view = await fetchPortfolioView(
        ctx.db, ctx.dbEntities.user.userId, bucketName, {
          history: true,
          recentHistory: true,
          warrantQuotes: args.filter !== "stocks",
          dailyPnl: true,
          gatewayRecovery: ctx.ibkrReportRecovery,
        },
      );
      const positions = await buildBoughtDailyPositions({
        orders: view.orders,
        positions: view.positions,
        transactionBuckets: view.transactionBuckets,
        bucketName,
        bought: args.bought,
        filter: args.filter,
      });
      performanceList = await buildIntegratedDailyPerformanceList({
        currency,
        positions,
        numberOnly,
        ...preferences,
        formatTicker,
      });
    } else {
      const worthView = showCurrentValue && args.filter === null
        ? await fetchPortfolioView(ctx.db, ctx.dbEntities.user.userId, bucketName, {
          history: true, accountPerformance: true, gatewayRecovery: ctx.ibkrReportRecovery,
        }) : null;
      const positions = (worthView?.positions ?? await fetchBucketedPositions(ctx, bucketName, args.filter, isDaily)).filter(matchesFilter);
      performanceList = isDaily
        ? await buildIntegratedDailyPerformanceList({ currency, positions, numberOnly, ...preferences, formatTicker })
        : await buildIntegratedPerformanceList({
          currency,
          positions,
          numberOnly,
          showCurrentValue,
          accountPerformances: worthView?.accountPerformances,
          ...preferences,
          formatTicker,
        });
    }

    if (performanceList.length === 0) {
      if (args.bought?.mode === "today") {
        await ctx.reply("No purchases found for today.", await ctx.ibkrReportRecovery?.replyOptions());
        return;
      }
      await ctx.text("no_positions");
      return;
    }

    await replyPortfolioText(ctx, performanceList);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("sold", withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  const bucketName = await resolveBucketName(ctx);
  if (bucketName === undefined) return;
  const preferences = await readTickerDisplayPreferences(ctx.dbEntities.user.userId);
  const {
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  } = preferences;
  const formatTicker = createTickerFormatter({
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  });

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const view = await fetchPortfolioView(
      ctx.db, ctx.dbEntities.user.userId, bucketName, {
        positions: false, history: true, gatewayRecovery: ctx.ibkrReportRecovery,
      },
    );
    const performanceList = await buildIntegratedSoldPerformanceList({
      currency: ctx.dbEntities.user.currency ?? "USD",
      ...view,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
      formatTicker,
    });

    if (performanceList.length === 0) {
      await ctx.text("no_positions");
      return;
    }

    await replyPortfolioText(ctx, performanceList);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("history", withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  const bucketName = await resolveBucketName(ctx);
  if (bucketName === undefined) {
    return;
  }

  const {
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  } = await readTickerDisplayPreferences(ctx.dbEntities.user.userId);

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, bucketName)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const orders = await fetchBucketedHistoryOrders(ctx, bucketName);
    const history = await buildIntegratedHistory({
      currency: ctx.dbEntities.user.currency ?? "USD",
      orders,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
    });

    if (history.length === 0) {
      await ctx.text("no_positions");
      return;
    }

    await replyPortfolioText(ctx, history);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});

tickersComposer.command("when", withIbkrReportRecovery, async (ctx) => {
  if (!ctx.dbEntities.user || !ctx.from) {
    await ctx.text("start");
    return;
  }

  if (!ctx.match) {
    await ctx.text("when");
    return;
  }

  const priceOverrides = parsePriceOverrides(ctx.match);
  if (!priceOverrides) {
    await ctx.text("when");
    return;
  }

  const preferences = await readTickerDisplayPreferences(ctx.dbEntities.user.userId);
  const {
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  } = preferences;
  const formatTicker = createTickerFormatter({
    tickerDecorations,
    tickerLabelPreferences,
    tickerLabelLinks,
    tickerEmojiMappings,
  });

  if (!hasPortfolioViewIntegrations(ctx.db, ctx.dbEntities.user.userId, null)) {
    await ctx.text("no_integrations");
    return;
  }

  try {
    const positions = await fetchBucketedPositions(ctx, null);
    const priceList = await buildIntegratedTickerList({
      currency: ctx.dbEntities.user.currency ?? "USD",
      positions,
      priceOverrides,
      tickerDecorations,
      tickerLabelPreferences,
      tickerLabelLinks,
      tickerEmojiMappings,
      formatTicker,
    });

    if (priceList.length === 0) {
      await ctx.text("no_positions");
      return;
    }

    await replyPortfolioText(ctx, priceList);
  } catch (error) {
    await replyIntegrationError(ctx, error);
  }
});
