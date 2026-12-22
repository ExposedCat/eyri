import type { Database } from "@db/sqlite";
import type { CustomContext } from "../bot/types.ts";
import { getDatabase } from "../storage/sqlite.ts";

export type TickerDecoration = {
  tgEmoji: string;
  text: string;
  isCustomEmoji: boolean;
};

export type TickerDecorations = Record<string, TickerDecoration[]>;
export type TickerLabelPreferences = Record<string, string | false>;
export type TickerLabelLinks = Record<string, string | false>;
export type TickerEmojiMappings = Record<string, TickerDecoration>;

type TickerDecorationRow = {
  ticker: string;
  emoji_index: number;
  tg_emoji: string;
  emoji_text: string;
  is_custom_emoji: number;
};

type TickerLabelPreferenceRow = {
  ticker: string;
  label: string;
};

type TickerLabelLinkRow = {
  ticker: string;
  tag: string;
};

type TickerEmojiMappingRow = {
  ticker: string;
  custom_emoji_id: string;
  emoji_text: string;
};

type TableColumn = {
  name: string;
  pk: number;
};

function normalizeTicker(ticker: string) {
  return ticker.trim().toUpperCase();
}

function splitGraphemes(text: string) {
  if ("Segmenter" in Intl) {
    return Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
      (segment) => segment.segment,
    );
  }

  return [...text];
}

function tableExists(db: Database, tableName: string) {
  const row = db
    .prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name = ?
    `)
    .get(tableName);
  return Boolean(row);
}

function getTableColumns(db: Database, tableName: string) {
  return db.prepare(`PRAGMA table_info(${tableName})`).all() as TableColumn[];
}

function hasColumn(columns: TableColumn[], columnName: string) {
  return columns.some((column) => column.name === columnName);
}

function hasExpectedSchema(db: Database) {
  const columns = getTableColumns(db, "ticker_decorations");
  const primaryKeyColumns = columns
    .filter((column) => column.pk > 0)
    .sort((columnA, columnB) => columnA.pk - columnB.pk)
    .map((column) => column.name);

  return (
    !hasColumn(columns, "user_id") &&
    hasColumn(columns, "ticker") &&
    hasColumn(columns, "emoji_index") &&
    hasColumn(columns, "tg_emoji") &&
    hasColumn(columns, "emoji_text") &&
    hasColumn(columns, "is_custom_emoji") &&
    primaryKeyColumns.join(",") === "ticker,emoji_index"
  );
}

function createTickerDecorationsTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_decorations (
      ticker TEXT NOT NULL,
      emoji_index INTEGER NOT NULL,
      tg_emoji TEXT NOT NULL,
      emoji_text TEXT NOT NULL,
      is_custom_emoji INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (ticker, emoji_index)
    )
  `);
}

function createTickerLabelPreferencesTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_label_preferences (
      user_id TEXT NOT NULL,
      ticker TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, ticker)
    )
  `);
}

function createTickerLabelLinksTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_label_links (
      user_id TEXT NOT NULL,
      ticker TEXT NOT NULL,
      tag TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, ticker)
    )
  `);
}

function createTickerEmojiPacksTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_emoji_packs (
      owner_user_id TEXT PRIMARY KEY,
      pack_name TEXT NOT NULL,
      pack_title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function createTickerEmojiMappingsTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_emoji_mappings (
      ticker TEXT PRIMARY KEY,
      pack_name TEXT NOT NULL,
      custom_emoji_id TEXT NOT NULL,
      emoji_text TEXT NOT NULL DEFAULT '💰',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function hasExpectedTickerLabelPreferencesSchema(db: Database) {
  const columns = getTableColumns(db, "ticker_label_preferences");
  const primaryKeyColumns = columns
    .filter((column) => column.pk > 0)
    .sort((columnA, columnB) => columnA.pk - columnB.pk)
    .map((column) => column.name);

  return (
    hasColumn(columns, "user_id") &&
    hasColumn(columns, "ticker") &&
    hasColumn(columns, "label") &&
    primaryKeyColumns.join(",") === "user_id,ticker"
  );
}

function hasExpectedTickerLabelLinksSchema(db: Database) {
  const columns = getTableColumns(db, "ticker_label_links");
  const primaryKeyColumns = columns
    .filter((column) => column.pk > 0)
    .sort((columnA, columnB) => columnA.pk - columnB.pk)
    .map((column) => column.name);

  return (
    hasColumn(columns, "user_id") &&
    hasColumn(columns, "ticker") &&
    hasColumn(columns, "tag") &&
    hasColumn(columns, "created_at") &&
    hasColumn(columns, "updated_at") &&
    primaryKeyColumns.join(",") === "user_id,ticker"
  );
}

function migrateTickerLabelPreferencesTable(db: Database) {
  const columns = getTableColumns(db, "ticker_label_preferences");
  const hasLabel = hasColumn(columns, "label");
  const hasShowLabel = hasColumn(columns, "show_label");

  db.exec(`
    ALTER TABLE ticker_label_preferences RENAME TO ticker_label_preferences_old;
  `);
  createTickerLabelPreferencesTable(db);

  if (hasLabel) {
    db.exec(`
      INSERT INTO ticker_label_preferences (
        user_id,
        ticker,
        label,
        created_at,
        updated_at
      )
      SELECT
        user_id,
        ticker,
        label,
        created_at,
        updated_at
      FROM ticker_label_preferences_old;

      DROP TABLE ticker_label_preferences_old;
    `);
    return;
  }

  if (hasShowLabel) {
    db.exec(`
      INSERT INTO ticker_label_preferences (
        user_id,
        ticker,
        label,
        created_at,
        updated_at
      )
      SELECT
        user_id,
        ticker,
        CASE
          WHEN show_label = 0 THEN 'false'
          WHEN show_label = 1 THEN ticker
          ELSE CAST(show_label AS TEXT)
        END,
        created_at,
        updated_at
      FROM ticker_label_preferences_old;

      DROP TABLE ticker_label_preferences_old;
    `);
    return;
  }

  db.exec("DROP TABLE ticker_label_preferences_old;");
}

function migrateTickerLabelLinksTable(db: Database) {
  const columns = getTableColumns(db, "ticker_label_links");
  const hasTag = hasColumn(columns, "tag");
  const hasCreatedAt = hasColumn(columns, "created_at");
  const hasUpdatedAt = hasColumn(columns, "updated_at");

  db.exec(`
    ALTER TABLE ticker_label_links RENAME TO ticker_label_links_old;
  `);
  createTickerLabelLinksTable(db);

  if (hasTag) {
    db.exec(`
      INSERT INTO ticker_label_links (
        user_id,
        ticker,
        tag,
        created_at,
        updated_at
      )
      SELECT
        user_id,
        ticker,
        tag,
        ${hasCreatedAt ? "created_at" : "CURRENT_TIMESTAMP"},
        ${hasUpdatedAt ? "updated_at" : "CURRENT_TIMESTAMP"}
      FROM ticker_label_links_old;

      DROP TABLE ticker_label_links_old;
    `);
    return;
  }

  db.exec("DROP TABLE ticker_label_links_old;");
}

function migrateTickerDecorationsTable(db: Database) {
  const columns = getTableColumns(db, "ticker_decorations");
  const hasEmojiIndex = hasColumn(columns, "emoji_index");
  const hasUserId = hasColumn(columns, "user_id");

  db.transaction(() => {
    db.exec("ALTER TABLE ticker_decorations RENAME TO ticker_decorations_old;");
    createTickerDecorationsTable(db);
    // Keep the newest complete set for each ticker, never mix different users' sets.
    db.exec(`
      ${
        hasUserId
          ? `WITH sets AS (
        SELECT ticker, user_id, ROW_NUMBER() OVER (
          PARTITION BY ticker ORDER BY MAX(updated_at) DESC, user_id DESC
        ) AS rank
        FROM ticker_decorations_old GROUP BY ticker, user_id
      )`
          : ""
      }
      INSERT INTO ticker_decorations (
        ticker, emoji_index, tg_emoji, emoji_text, is_custom_emoji,
        created_at, updated_at
      )
      SELECT old.ticker, ${hasEmojiIndex ? "old.emoji_index" : "0"},
        old.tg_emoji, old.emoji_text, old.is_custom_emoji,
        old.created_at, old.updated_at
      FROM ticker_decorations_old old
      ${
        hasUserId
          ? `JOIN sets ON sets.ticker = old.ticker
        AND sets.user_id = old.user_id AND sets.rank = 1`
          : ""
      };
      DROP TABLE ticker_decorations_old;
    `);
  }).immediate();
}

export function ensureTickerDisplaySchema(db: Database) {
  if (!tableExists(db, "ticker_decorations")) {
    createTickerDecorationsTable(db);
  } else if (!hasExpectedSchema(db)) {
    migrateTickerDecorationsTable(db);
  }

  if (!tableExists(db, "ticker_label_preferences")) {
    createTickerLabelPreferencesTable(db);
  } else if (!hasExpectedTickerLabelPreferencesSchema(db)) {
    migrateTickerLabelPreferencesTable(db);
  }

  if (!tableExists(db, "ticker_label_links")) {
    createTickerLabelLinksTable(db);
  } else if (!hasExpectedTickerLabelLinksSchema(db)) {
    migrateTickerLabelLinksTable(db);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ticker_decoration_overrides (
      user_id TEXT NOT NULL,
      ticker TEXT NOT NULL,
      emoji_index INTEGER NOT NULL,
      tg_emoji TEXT NOT NULL,
      emoji_text TEXT NOT NULL,
      is_custom_emoji INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, ticker, emoji_index)
    )
  `);

  if (!tableExists(db, "ticker_display_defaults")) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE ticker_display_defaults (
          ticker TEXT NOT NULL,
          preference TEXT NOT NULL CHECK (preference IN ('label', 'link')),
          value TEXT NOT NULL,
          PRIMARY KEY (ticker, preference)
        );
        INSERT INTO ticker_display_defaults (ticker, preference, value)
        SELECT ticker, 'label', label FROM (
          SELECT ticker, label, ROW_NUMBER() OVER (
            PARTITION BY ticker ORDER BY updated_at DESC, user_id DESC
          ) AS rank FROM ticker_label_preferences
        ) WHERE rank = 1;
        INSERT INTO ticker_display_defaults (ticker, preference, value)
        SELECT ticker, 'link', tag FROM (
          SELECT ticker, tag, ROW_NUMBER() OVER (
            PARTITION BY ticker ORDER BY updated_at DESC, user_id DESC
          ) AS rank FROM ticker_label_links
        ) WHERE rank = 1;
      `);
    }).immediate();
  }

  if (!tableExists(db, "ticker_emoji_packs")) {
    createTickerEmojiPacksTable(db);
  }

  if (!tableExists(db, "ticker_emoji_mappings")) {
    createTickerEmojiMappingsTable(db);
  }
}

export async function readTickerDecorations(
  userId: string | number,
): Promise<TickerDecorations> {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  const rows = db
    .prepare(`
      SELECT ticker, emoji_index, tg_emoji, emoji_text, is_custom_emoji
      FROM ticker_decorations
      WHERE NOT EXISTS (
        SELECT 1 FROM ticker_decoration_overrides
        WHERE user_id = ? AND ticker = ticker_decorations.ticker
      )
      UNION ALL
      SELECT ticker, emoji_index, tg_emoji, emoji_text, is_custom_emoji
      FROM ticker_decoration_overrides WHERE user_id = ?
      ORDER BY ticker, emoji_index
    `)
    .all(String(userId), String(userId)) as TickerDecorationRow[];

  const decorations: TickerDecorations = {};
  for (const row of rows) {
    const ticker = normalizeTicker(row.ticker);
    decorations[ticker] ??= [];
    decorations[ticker].push({
      tgEmoji: row.tg_emoji,
      text: row.emoji_text,
      isCustomEmoji: row.is_custom_emoji === 1,
    });
  }
  return decorations;
}

export async function setTickerDecoration(
  userId: string | number,
  ticker: string,
  decorations: TickerDecoration[],
) {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  const normalizedTicker = normalizeTicker(ticker);
  if (decorations.length === 0) {
    throw new Error("At least one ticker decoration is required");
  }

  return db.transaction(() => {
    const hasGlobal = Boolean(
      db
        .prepare(`
          SELECT 1 FROM ticker_decorations WHERE ticker = ?
          UNION ALL
          SELECT 1 FROM ticker_emoji_mappings WHERE ticker = ?
        `)
        .get(normalizedTicker, normalizedTicker),
    );
    if (hasGlobal) {
      db.prepare(`
        DELETE FROM ticker_decoration_overrides WHERE user_id = ? AND ticker = ?
      `).run(String(userId), normalizedTicker);
    }

    const insertDecoration = db.prepare(`
      INSERT INTO ${hasGlobal ? "ticker_decoration_overrides" : "ticker_decorations"} (
        ${hasGlobal ? "user_id," : ""}
        ticker,
        emoji_index,
        tg_emoji,
        emoji_text,
        is_custom_emoji
      ) VALUES (${hasGlobal ? "?," : ""} ?, ?, ?, ?, ?)
    `);
    decorations.forEach((decoration, index) => {
      insertDecoration.run(
        ...(hasGlobal ? [String(userId)] : []),
        normalizedTicker,
        index,
        decoration.tgEmoji,
        decoration.text,
        decoration.isCustomEmoji ? 1 : 0,
      );
    });

    return hasGlobal ? ("personal" as const) : ("global" as const);
  }).immediate();
}

function setTickerDisplayValue(
  db: Database,
  userId: string | number,
  ticker: string,
  preference: "label" | "link",
  value: string | false,
) {
  const normalizedTicker = normalizeTicker(ticker);
  const storedValue = value === false ? "false" : value;
  return db.transaction(() => {
    const created = db
      .prepare(`
      INSERT INTO ticker_display_defaults (ticker, preference, value)
      VALUES (?, ?, ?) ON CONFLICT(ticker, preference) DO NOTHING
      RETURNING ticker
    `)
      .get(normalizedTicker, preference, storedValue);
    if (created) return "global" as const;

    const table =
      preference === "label"
        ? "ticker_label_preferences"
        : "ticker_label_links";
    const column = preference === "label" ? "label" : "tag";
    db.prepare(`
      INSERT INTO ${table} (user_id, ticker, ${column}) VALUES (?, ?, ?)
      ON CONFLICT(user_id, ticker) DO UPDATE SET
        ${column} = excluded.${column}, updated_at = CURRENT_TIMESTAMP
    `).run(String(userId), normalizedTicker, storedValue);
    return "personal" as const;
  }).immediate();
}

export async function readTickerLabelPreferences(
  userId: string | number,
  database?: Database,
): Promise<TickerLabelPreferences> {
  const db = database ?? await getDatabase();
  ensureTickerDisplaySchema(db);
  const rows = db
    .prepare(`
      SELECT ticker, label
      FROM ticker_label_preferences WHERE user_id = ?
      UNION ALL
      SELECT ticker, value AS label FROM ticker_display_defaults
      WHERE preference = 'label' AND NOT EXISTS (
        SELECT 1 FROM ticker_label_preferences
        WHERE user_id = ? AND ticker = ticker_display_defaults.ticker
      )
    `)
    .all(String(userId), String(userId)) as TickerLabelPreferenceRow[];

  return Object.fromEntries(
    rows.map((row) => [
      normalizeTicker(row.ticker),
      row.label === "false" ? false : row.label,
    ]),
  );
}

export async function setTickerLabelPreference(
  userId: string | number,
  ticker: string,
  label: string | false,
) {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  return setTickerDisplayValue(db, userId, ticker, "label", label);
}

export async function readTickerLabelLinks(
  userId: string | number,
): Promise<TickerLabelLinks> {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  const rows = db
    .prepare(`
      SELECT ticker, tag
      FROM ticker_label_links WHERE user_id = ?
      UNION ALL
      SELECT ticker, value AS tag FROM ticker_display_defaults
      WHERE preference = 'link' AND NOT EXISTS (
        SELECT 1 FROM ticker_label_links
        WHERE user_id = ? AND ticker = ticker_display_defaults.ticker
      )
    `)
    .all(String(userId), String(userId)) as TickerLabelLinkRow[];

  return Object.fromEntries(
    rows.map((row) => [
      normalizeTicker(row.ticker),
      row.tag === "false" ? false : row.tag,
    ]),
  );
}

export async function readTickerEmojiMappings(): Promise<TickerEmojiMappings> {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  const rows = db
    .prepare(`
      SELECT ticker, custom_emoji_id, emoji_text
      FROM ticker_emoji_mappings
    `)
    .all() as TickerEmojiMappingRow[];

  return Object.fromEntries(
    rows.map((row) => [
      normalizeTicker(row.ticker),
      {
        tgEmoji: row.custom_emoji_id,
        text: row.emoji_text,
        isCustomEmoji: true,
      },
    ]),
  );
}

export async function setTickerLabelLink(
  userId: string | number,
  ticker: string,
  tag: string | false,
) {
  const db = await getDatabase();
  ensureTickerDisplaySchema(db);
  return setTickerDisplayValue(db, userId, ticker, "link", tag);
}

export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtmlAttribute(value: string) {
  return escapeHtml(value).replaceAll('"', "&quot;");
}

export function formatTickerDecoration(decoration: TickerDecoration) {
  if (decoration.isCustomEmoji) {
    return `<tg-emoji emoji-id="${escapeHtmlAttribute(
      decoration.tgEmoji,
    )}">${escapeHtml(decoration.text)}</tg-emoji>`;
  }

  return escapeHtml(decoration.text);
}

export function formatTickerDecorations(decorations: TickerDecoration[]) {
  return decorations.map(formatTickerDecoration).join("");
}

function formatTickerLabel(label: string, linkTag?: string) {
  const formattedLabel = escapeHtml(label);
  if (!linkTag) {
    return formattedLabel;
  }

  return `<a href="${escapeHtmlAttribute(
    `https://www.google.com/finance/beta/quote/${linkTag}`,
  )}">${formattedLabel}</a>`;
}

function getDefaultTickerLabelLink(ticker: string) {
  const usTickerMatch = ticker.match(/^(.+)\.US$/);
  if (!usTickerMatch) {
    return undefined;
  }

  return `${usTickerMatch[1]}:NASDAQ`;
}

export function formatDecoratedTicker(
  ticker: string,
  decorations?: TickerDecorations,
  labelPreferences?: TickerLabelPreferences,
  labelLinks?: TickerLabelLinks,
  emojiMappings?: TickerEmojiMappings,
) {
  const normalizedTicker = normalizeTicker(ticker);
  const labelPreference = labelPreferences?.[normalizedTicker];
  const label = labelPreference === false ? null : (labelPreference ?? ticker);
  const linkPreference = labelLinks?.[normalizedTicker];
  const linkTag =
    label === null || linkPreference === false
      ? undefined
      : (linkPreference ?? getDefaultTickerLabelLink(normalizedTicker));
  const tickerDecorations = decorations?.[normalizedTicker];
  const decorated =
    tickerDecorations && tickerDecorations.length > 0
      ? formatTickerDecorations(tickerDecorations)
      : emojiMappings?.[normalizedTicker]
        ? formatTickerDecoration(emojiMappings[normalizedTicker])
        : null;
  if (!decorated) {
    return label === null ? "" : formatTickerLabel(label, linkTag);
  }

  return label === null
    ? decorated
    : `${decorated} ${formatTickerLabel(label, linkTag)}`;
}

export function parseDecorateCommand(ctx: CustomContext): {
  ticker: string;
  decorations: TickerDecoration[];
} | null {
  const text = ctx.message?.text;
  if (!text) {
    return null;
  }

  const entities = ctx.message.entities ?? [];
  const commandEntity = entities.find(
    (entity) => entity.type === "bot_command" && entity.offset === 0,
  );
  const fallbackCommand = text.match(/^\/decorate(?:@\w+)?/);
  const argsStart =
    commandEntity?.length ?? (fallbackCommand ? fallbackCommand[0].length : 0);
  if (argsStart === 0) {
    return null;
  }

  const leadingWhitespaceLength =
    text.slice(argsStart).match(/^\s*/)?.[0].length ?? 0;
  const argsBase = argsStart + leadingWhitespaceLength;
  const args = text.slice(argsBase);
  const tickerMatch = args.match(/^\S+/);
  if (!tickerMatch) {
    return null;
  }

  const ticker = normalizeTicker(tickerMatch[0]);
  const afterTicker = argsBase + tickerMatch[0].length;
  const decorationLeadingWhitespaceLength =
    text.slice(afterTicker).match(/^\s*/)?.[0].length ?? 0;
  const decorationStart = afterTicker + decorationLeadingWhitespaceLength;
  const decorationText = text.slice(decorationStart).trimEnd();
  if (!ticker || !decorationText) {
    return null;
  }

  const decorationEnd = decorationStart + decorationText.length;
  const customEmojiDecorations = entities
    .filter(
      (entity) =>
        entity.type === "custom_emoji" &&
        entity.offset >= decorationStart &&
        entity.offset < decorationEnd &&
        "custom_emoji_id" in entity &&
        typeof entity.custom_emoji_id === "string",
    )
    .sort((entityA, entityB) => entityA.offset - entityB.offset)
    .flatMap((entity) => {
      const entityText = text.slice(
        entity.offset,
        entity.offset + entity.length,
      );
      const customEmojiId =
        "custom_emoji_id" in entity &&
        typeof entity.custom_emoji_id === "string"
          ? entity.custom_emoji_id
          : "";

      return splitGraphemes(entityText).map((text) => ({
        tgEmoji: customEmojiId,
        text,
        isCustomEmoji: true,
      }));
    });

  if (customEmojiDecorations.length > 0) {
    return {
      ticker,
      decorations: customEmojiDecorations,
    };
  }

  return {
    ticker,
    decorations: decorationText.split(/\s+/).map((text) => ({
      tgEmoji: text,
      text,
      isCustomEmoji: false,
    })),
  };
}

export function parseLabelCommand(input: string): {
  ticker: string;
  label: string | false;
} | null {
  const trimmedInput = input.trim();
  // A ticker containing spaces can be quoted: /label "NVS Dec17'27 230 Call" Novartis.
  // Phone keyboards may substitute typographic quotes.
  const tickerMatch = /^["“„]/.test(trimmedInput)
    ? trimmedInput.match(/^["“„]([^"“”„]+)["”“]/)
    : trimmedInput.match(/^\S+/);
  if (!tickerMatch) {
    return null;
  }

  const ticker = tickerMatch[1] ?? tickerMatch[0];
  const label = trimmedInput.slice(tickerMatch[0].length).trim();
  if (!ticker.trim() || !label) {
    return null;
  }

  return {
    ticker: normalizeTicker(ticker),
    label: label === "false" ? false : label,
  };
}

export function parseLinkCommand(input: string): {
  ticker: string;
  tag: string | false;
} | null {
  const trimmedInput = input.trim();
  const tickerMatch = trimmedInput.match(/^\S+/);
  if (!tickerMatch) {
    return null;
  }

  const ticker = tickerMatch[0];
  const tag = trimmedInput.slice(ticker.length).trim();
  if (!tag) {
    return null;
  }

  return {
    ticker: normalizeTicker(ticker),
    tag: tag === "false" ? false : tag,
  };
}
