import { chmodSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { PendingQuestion } from "./launcher.ts";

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

export type QuestionStatus = "open" | "answered" | "closed";

/** A T3 task's question, forwarded to Telegram. */
export interface ForwardedQuestion {
  /** Used in Telegram button data. */
  id: string;
  threadId: string;
  requestId: string;
  idx: number;
  question: PendingQuestion;
  link: string;
  status: QuestionStatus;
  answer?: string | string[];
  /** Option indexes ticked so far (multi-select). */
  selected: number[];
  telegramMessageId?: number;
}

interface QuestionRow {
  id: string;
  thread_id: string;
  request_id: string;
  idx: number;
  data: string;
  link: string;
  status: QuestionStatus;
  answer: string | null;
  selected: string;
  telegram_message_id: number | null;
}

function toQuestion(row: QuestionRow): ForwardedQuestion {
  const answer = row.answer ? (JSON.parse(row.answer) as string | string[] | null) : null;
  return {
    id: row.id,
    threadId: row.thread_id,
    requestId: row.request_id,
    idx: row.idx,
    question: JSON.parse(row.data) as PendingQuestion,
    link: row.link,
    status: row.status,
    answer: answer ?? undefined,
    selected: JSON.parse(row.selected) as number[],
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
      CREATE TABLE IF NOT EXISTS conversations (
        key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, link TEXT NOT NULL, updated_at INTEGER NOT NULL);
      DROP TABLE IF EXISTS offers;
      CREATE TABLE IF NOT EXISTS user_offers (user TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS questions (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL, idx INTEGER NOT NULL,
        data TEXT NOT NULL, link TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, selected TEXT NOT NULL DEFAULT '[]',
        telegram_message_id INTEGER, created_at INTEGER NOT NULL, UNIQUE (thread_id, request_id, idx));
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

  /** Returns true (and records an offer) if `user` was offered fewer than `limit` times in the last `windowMs`. limit 0 = unlimited. */
  takeOfferSlot(user: string, limit: number, windowMs: number, now = Date.now()): boolean {
    if (limit > 0) {
      const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM user_offers WHERE user = ? AND at > ?").get(user, now - windowMs) as { n: number };
      if (n >= limit) return false;
    }
    this.db.prepare("INSERT INTO user_offers (user, at) VALUES (?, ?)").run(user, now);
    return true;
  }

  createPing(ping: PingInfo, now = Date.now()): string {
    const id = randomUUID();
    this.db.prepare("INSERT INTO pings (id, status, data, created_at) VALUES (?, 'offered', ?, ?)").run(id, JSON.stringify(ping), now);
    return id;
  }

  /** Moves an offered ping to `handed`/`dismissed`/`notified` once; returns it, or undefined if already answered. */
  answerPing(id: string, status: "handed" | "dismissed" | "notified"): PingInfo | undefined {
    const changed = this.db.prepare("UPDATE pings SET status = ? WHERE id = ? AND status = 'offered'").run(status, id).changes;
    if (changed !== 1) return undefined;
    const row = this.db.prepare("SELECT data FROM pings WHERE id = ?").get(id) as { data: string };
    return JSON.parse(row.data) as PingInfo;
  }

  /** Makes a `notified` ping answerable again, after the notification couldn't be delivered. */
  reopenPing(id: string): void {
    this.db.prepare("UPDATE pings SET status = 'offered' WHERE id = ? AND status = 'notified'").run(id);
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

  approvalByTelegramMessage(messageId: number): Approval | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE telegram_message_id = ?").get(messageId) as ApprovalRow | undefined;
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

  pendingApprovalsOlderThan(cutoff: number): Approval[] {
    const rows = this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND created_at <= ?").all(cutoff) as unknown as ApprovalRow[];
    return rows.map(toApproval);
  }

  /** Threads Locum launched or continued since `since`, newest first, each once. */
  launchesSince(since: number): { threadId: string; link: string }[] {
    const rows = this.db.prepare("SELECT thread_id, link, MAX(created_at) AS at FROM launches WHERE created_at >= ? GROUP BY thread_id ORDER BY at DESC").all(since) as {
      thread_id: string;
      link: string;
    }[];
    return rows.map((r) => ({ threadId: r.thread_id, link: r.link }));
  }

  /** Records the questions of a T3 request in one transaction; already-recorded ones are skipped. */
  insertQuestions(qs: { threadId: string; requestId: string; idx: number; data: PendingQuestion; link: string }[], now = Date.now()): void {
    const insert = this.db.prepare(
      "INSERT INTO questions (id, thread_id, request_id, idx, data, link, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?) ON CONFLICT (thread_id, request_id, idx) DO NOTHING",
    );
    this.db.exec("BEGIN");
    try {
      for (const q of qs) insert.run(randomUUID(), q.threadId, q.requestId, q.idx, JSON.stringify(q.data), q.link, now);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getQuestion(id: string): ForwardedQuestion | undefined {
    const row = this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as QuestionRow | undefined;
    return row ? toQuestion(row) : undefined;
  }

  questionByTelegramMessage(messageId: number): ForwardedQuestion | undefined {
    const row = this.db.prepare("SELECT * FROM questions WHERE telegram_message_id = ?").get(messageId) as QuestionRow | undefined;
    return row ? toQuestion(row) : undefined;
  }

  /** Every question of one T3 request, in order. */
  requestQuestions(threadId: string, requestId: string): ForwardedQuestion[] {
    const rows = this.db.prepare("SELECT * FROM questions WHERE thread_id = ? AND request_id = ? ORDER BY idx").all(threadId, requestId) as unknown as QuestionRow[];
    return rows.map(toQuestion);
  }

  /** Open requests (thread + request ids) in a thread. */
  openRequests(threadId: string): string[] {
    const rows = this.db.prepare("SELECT DISTINCT request_id FROM questions WHERE thread_id = ? AND status = 'open'").all(threadId) as { request_id: string }[];
    return rows.map((r) => r.request_id);
  }

  updateQuestion(id: string, u: { status?: QuestionStatus; answer?: string | string[] | null; selected?: number[]; telegramMessageId?: number }): void {
    const q = this.getQuestion(id);
    if (!q) return;
    this.db
      .prepare("UPDATE questions SET status = ?, answer = ?, selected = ?, telegram_message_id = ? WHERE id = ?")
      .run(
        u.status ?? q.status,
        JSON.stringify(u.answer === undefined ? (q.answer ?? null) : u.answer),
        JSON.stringify(u.selected ?? q.selected),
        u.telegramMessageId ?? q.telegramMessageId ?? null,
        id,
      );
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

  /** The T3 thread that handles a Slack thread. */
  getConversation(key: string): { threadId: string; link: string } | undefined {
    const row = this.db.prepare("SELECT thread_id, link FROM conversations WHERE key = ?").get(key) as { thread_id: string; link: string } | undefined;
    return row ? { threadId: row.thread_id, link: row.link } : undefined;
  }

  setConversation(key: string, threadId: string, link: string, now = Date.now()): void {
    this.db.prepare("INSERT OR REPLACE INTO conversations (key, thread_id, link, updated_at) VALUES (?, ?, ?, ?)").run(key, threadId, link, now);
  }

  /** Drops dedupe/cooldown/ping rows older than `maxAgeMs`. */
  prune(maxAgeMs: number, now = Date.now()): void {
    const cutoff = now - maxAgeMs;
    this.db.prepare("DELETE FROM seen WHERE at < ?").run(cutoff);
    this.db.prepare("DELETE FROM cooldowns WHERE until < ?").run(now);
    this.db.prepare("DELETE FROM pings WHERE created_at < ?").run(cutoff);
    this.db.prepare("DELETE FROM user_offers WHERE at < ?").run(cutoff);
    this.db.prepare("DELETE FROM questions WHERE created_at < ? AND status != 'open'").run(cutoff);
  }
}
