import type { Database } from "../../database/setup.ts";

type HistoryKind = "orders" | "cash" | "ledger";
type Outcome = "ok" | "error" | "pending";
const active = new WeakMap<Database, Map<string, number>>();

export class Trading212ExportPending extends Error {
  constructor() {
    super("Trading 212 is preparing the complete cash-and-trade export. Retry this report in a minute.");
  }
}

export function isTrading212ExportPending(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(isTrading212ExportPending);
  return error instanceof Trading212ExportPending;
}

export function readTrading212Sync(db: Database, id: number, kind: HistoryKind) {
  const running = Boolean(active.get(db)?.get(`${id}:${kind}`));
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trading212_sync_outcomes'").get();
  const last = table ? db.prepare("SELECT state FROM trading212_sync_outcomes WHERE integration_id=? AND kind=?")
    .get(id, kind) as { state: Outcome } | undefined : undefined;
  return { running, last: last?.state };
}

export async function trackTrading212Sync<T>(db: Database, id: number, kind: HistoryKind, request: Promise<T>) {
  const jobs = active.get(db) ?? new Map<string, number>();
  active.set(db, jobs);
  const key = `${id}:${kind}`;
  jobs.set(key, (jobs.get(key) ?? 0) + 1);
  let state: Outcome = "ok";
  try {
    return await request;
  } catch (error) {
    state = isTrading212ExportPending(error) ? "pending" : "error";
    throw error;
  } finally {
    const remaining = jobs.get(key)! - 1;
    if (remaining) jobs.set(key, remaining);
    else jobs.delete(key);
    db.exec(`CREATE TABLE IF NOT EXISTS trading212_sync_outcomes (
      integration_id INTEGER NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (integration_id, kind)
    )`);
    db.prepare(`INSERT INTO trading212_sync_outcomes (integration_id,kind,state)
      SELECT id, ?, ? FROM integrations WHERE id=?
      ON CONFLICT(integration_id,kind) DO UPDATE SET state=excluded.state WHERE state<>excluded.state`).run(kind, state, id);
  }
}
