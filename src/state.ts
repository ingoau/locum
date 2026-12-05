import { chmodSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Context of a ping, carried from the ephemeral prompt through approval to the task. */
export interface PingInfo {
  channel: string;
  /** ts of the message that pinged the owner. */
  ts: string;
  /** Thread the reply belongs in (the message's thread, or the message itself). */
  threadTs: string;
  requesterId: string;
  requesterName: string;
  channelName: string;
  permalink: string;
  messageText: string;
}

export type ApprovalStatus = "pending" | "approved" | "ignored" | "expired";

export interface Approval {
  id: string;
  status: ApprovalStatus;
  ping: PingInfo;
  createdAt: number;
  slackChannel?: string;
  slackTs?: string;
  telegramMessageId?: number;
}

interface ApprovalRow {
  id: string;
  status: ApprovalStatus;
  data: string;
  created_at: number;
  slack_channel: string | null;
  slack_ts: string | null;
  telegram_message_id: number | null;
}

function toApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    status: row.status,
    ping: JSON.parse(row.data) as PingInfo,
    createdAt: row.created_at,
    slackChannel: row.slack_channel ?? undefined,
    slackTs: row.slack_ts ?? undefined,
    telegramMessageId: row.telegram_message_id ?? undefined,
  };
}

/** All of Locum's local state in one small SQLite file. */
export class State {
  readonly db: DatabaseSync;

  constructor(path: string) {
    const isNew = path !== ":memory:" && !existsSync(path);
    this.db = new DatabaseSync(path);
    // It holds a T3 access token, so keep it private.
    if (isNew) chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cooldowns (key TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pings (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
        slack_channel TEXT, slack_ts TEXT, telegram_message_id INTEGER);
      CREATE TABLE IF NOT EXISTS launches (
        client_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, link TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS offers (at INTEGER NOT NULL);
    `);
  }

  get(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  set(key: string, value: string | undefined): void {
    if (value === undefined) this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Records an event key; returns false if it was already seen. */
  markSeen(key: string, now = Date.now()): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO seen (key, at) VALUES (?, ?)").run(key, now).changes === 1;
  }

  /** Returns true (and starts the cooldown) if `key` isn't cooling down. */
  takeCooldown(key: string, ms: number, now = Date.now()): boolean {
    const row = this.db.prepare("SELECT until FROM cooldowns WHERE key = ?").get(key) as { until: number } | undefined;
    if (row && row.until > now) return false;
    this.db.prepare("INSERT INTO cooldowns (key, until) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET until = excluded.until").run(key, now + ms);
    return true;
  }

  /** Returns true (and records an offer) if fewer than `limit` offers were made in the last `windowMs`. limit 0 = unlimited. */
  takeOfferSlot(limit: number, windowMs: number, now = Date.now()): boolean {
    if (limit > 0) {
      const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM offers WHERE at > ?").get(now - windowMs) as { n: number };
      if (n >= limit) return false;
    }
    this.db.prepare("INSERT INTO offers (at) VALUES (?)").run(now);
    return true;
  }

  createPing(ping: PingInfo, now = Date.now()): string {
    const id = randomUUID();
    this.db.prepare("INSERT INTO pings (id, status, data, created_at) VALUES (?, 'offered', ?, ?)").run(id, JSON.stringify(ping), now);
    return id;
  }

  /** Moves an offered ping to `handed`/`dismissed` once; returns it, or undefined if already answered. */
  answerPing(id: string, status: "handed" | "dismissed"): PingInfo | undefined {
    const changed = this.db.prepare("UPDATE pings SET status = ? WHERE id = ? AND status = 'offered'").run(status, id).changes;
    if (changed !== 1) return undefined;
    const row = this.db.prepare("SELECT data FROM pings WHERE id = ?").get(id) as { data: string };
    return JSON.parse(row.data) as PingInfo;
  }

  insertApproval(ping: PingInfo, now = Date.now()): Approval {
    const id = randomUUID();
    this.db.prepare("INSERT INTO approvals (id, status, data, created_at) VALUES (?, 'pending', ?, ?)").run(id, JSON.stringify(ping), now);
    return this.getApproval(id) as Approval;
  }

  getApproval(id: string): Approval | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
    return row ? toApproval(row) : undefined;
  }

  setApprovalMessages(id: string, m: { slackChannel?: string; slackTs?: string; telegramMessageId?: number }): void {
    this.db
      .prepare(
        `UPDATE approvals SET slack_channel = COALESCE(?, slack_channel), slack_ts = COALESCE(?, slack_ts),
         telegram_message_id = COALESCE(?, telegram_message_id) WHERE id = ?`,
      )
      .run(m.slackChannel ?? null, m.slackTs ?? null, m.telegramMessageId ?? null, id);
  }

  /** Atomic compare-and-set from pending. Returns true if this call made the transition. */
  transitionApproval(id: string, to: Exclude<ApprovalStatus, "pending">): boolean {
    return this.db.prepare("UPDATE approvals SET status = ? WHERE id = ? AND status = 'pending'").run(to, id).changes === 1;
  }

  /** The newest pending approval that was sent to Telegram (what its keyboard currently answers). */
  latestPendingTelegramApproval(): Approval | undefined {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' AND telegram_message_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as ApprovalRow | undefined;
    return row ? toApproval(row) : undefined;
  }

  pendingApprovalsOlderThan(cutoff: number): Approval[] {
    const rows = this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND created_at <= ?").all(cutoff) as unknown as ApprovalRow[];
    return rows.map(toApproval);
  }

  getLaunch(clientRequestId: string): { threadId: string; link: string } | undefined {
    const row = this.db.prepare("SELECT thread_id, link FROM launches WHERE client_request_id = ?").get(clientRequestId) as
      | { thread_id: string; link: string }
      | undefined;
    return row ? { threadId: row.thread_id, link: row.link } : undefined;
  }

  recordLaunch(clientRequestId: string, threadId: string, link: string, now = Date.now()): void {
    this.db.prepare("INSERT OR REPLACE INTO launches (client_request_id, thread_id, link, created_at) VALUES (?, ?, ?, ?)").run(clientRequestId, threadId, link, now);
  }

  /** Drops dedupe/cooldown/ping rows older than `maxAgeMs`. */
  prune(maxAgeMs: number, now = Date.now()): void {
    const cutoff = now - maxAgeMs;
    this.db.prepare("DELETE FROM seen WHERE at < ?").run(cutoff);
    this.db.prepare("DELETE FROM cooldowns WHERE until < ?").run(now);
    this.db.prepare("DELETE FROM pings WHERE created_at < ?").run(cutoff);
    this.db.prepare("DELETE FROM offers WHERE at < ?").run(cutoff);
  }
}
