// Pure helpers for deciding what a Slack message means. No I/O here, so it's easy to test.

import type { Config } from "./config.ts";

/** The subset of a Slack message event Locum looks at. */
export interface SlackMessage {
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
}

/** Subtypes that are still "someone wrote a message". Everything else (joins, topic changes, …) is ignored. */
const NORMAL_SUBTYPES = new Set([undefined, "thread_broadcast", "file_share", "me_message"]);

/**
 * Turns a raw `message` event into a plain message, or null if it should be ignored.
 * Edits (`message_changed`) are unwrapped only when `includeEdits` is on.
 */
export function normalizeMessage(event: Record<string, unknown>, includeEdits: boolean): SlackMessage | null {
  let msg = event;
  if (event.subtype === "message_changed") {
    if (!includeEdits) return null;
    const inner = event.message as Record<string, unknown> | undefined;
    if (!inner) return null;
    msg = { ...inner, channel: event.channel, channel_type: event.channel_type, subtype: inner.subtype };
  }
  if (!NORMAL_SUBTYPES.has(msg.subtype as string | undefined)) return null;
  if (typeof msg.channel !== "string" || typeof msg.ts !== "string") return null;
  return {
    channel: msg.channel,
    channel_type: msg.channel_type as string | undefined,
    user: msg.user as string | undefined,
    bot_id: msg.bot_id as string | undefined,
    subtype: msg.subtype as string | undefined,
    text: (msg.text as string | undefined) ?? "",
    ts: msg.ts,
    thread_ts: msg.thread_ts as string | undefined,
  };
}

export function mentionsUser(text: string, userId: string): boolean {
  return new RegExp(`<@${userId}(\\|[^>]*)?>`).test(text);
}

export interface PingContext {
  ownerId: string;
  /** The bot's DM with the owner; messages there are override commands, never pings. */
  botDmChannel?: string;
  pings: Config["pings"];
}

/** Is this message someone else pinging the owner? */
export function isPing(msg: SlackMessage, ctx: PingContext): boolean {
  if (msg.bot_id || !msg.user || msg.user === ctx.ownerId) return false;
  if (msg.channel === ctx.botDmChannel) return false;
  if (!ctx.pings.inDms && isDirectMessage(msg.channel_type, msg.channel)) return false;
  const text = msg.text ?? "";
  if (mentionsUser(text, ctx.ownerId)) return true;
  if (msg.channel_type === "im" && ctx.pings.dmCountsAsPing) return true;
  if (ctx.pings.here && /<!here(\|[^>]*)?>/.test(text)) return true;
  if (ctx.pings.channel && /<!channel(\|[^>]*)?>/.test(text)) return true;
  if (ctx.pings.everyone && /<!everyone(\|[^>]*)?>/.test(text)) return true;
  for (const group of ctx.pings.userGroups) {
    if (new RegExp(`<!subteam\\^${group}(\\|[^>]*)?>`).test(text)) return true;
  }
  return false;
}

/** The thread a reply should go in: the thread the message is in, or the message itself. */
export function threadRoot(msg: Pick<SlackMessage, "ts" | "thread_ts">): string {
  return msg.thread_ts ?? msg.ts;
}

/** If `text` starts with the prefix (as a whole word), returns the rest; otherwise null. */
export function parsePrefix(text: string, trigger: string): string | null {
  const t = text.trimStart();
  if (!t.startsWith(trigger)) return null;
  const rest = t.slice(trigger.length);
  if (rest !== "" && !/^\s/.test(rest)) return null;
  return rest.trim();
}

export type OverrideMode = "away" | "back" | "auto";
export interface OverrideCommand {
  mode: OverrideMode;
  returnDate?: string;
}

/** Parses `away`, `away until <date>`, `back`, `auto` (optionally with a leading `/`, as in Telegram). */
export function parseOverride(text: string): OverrideCommand | null {
  const t = text.trim().replace(/^\//, "").replace(/^(\w+)@\S+/, "$1");
  const m = /^(away|back|auto)\b(.*)$/is.exec(t);
  if (!m) return null;
  const mode = (m[1] as string).toLowerCase() as OverrideMode;
  const rest = (m[2] as string).trim();
  if (mode !== "away") return rest === "" ? { mode } : null;
  if (rest === "") return { mode };
  const until = /^until\s+(.+)$/is.exec(rest);
  return until ? { mode, returnDate: (until[1] as string).trim() } : null;
}

/** Does the status emoji or text contain any pattern (case-insensitive, whole words/emoji)? */
export function statusLooksAway(emoji: string, text: string, patterns: string[]): boolean {
  const haystack = `${emoji} ${text}`.toLowerCase();
  return patterns.some((raw) => {
    const p = raw.trim().toLowerCase();
    if (!p) return false;
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "u").test(haystack);
  });
}

/** When `away until <date>` has a parseable date, the override ends after that day. */
export function overrideExpired(returnDate: string | undefined, now: Date): boolean {
  if (!returnDate) return false;
  const parsed = Date.parse(returnDate);
  if (Number.isNaN(parsed)) return false;
  const end = new Date(parsed);
  end.setHours(23, 59, 59, 999);
  return now.getTime() > end.getTime();
}

export interface AwayInputs {
  override: OverrideMode;
  returnDate?: string;
  statusAway: boolean;
  dndActive: boolean;
  dndCountsAsAway: boolean;
  now: Date;
}

export function isAway(i: AwayInputs): boolean {
  if (i.override === "away" && !overrideExpired(i.returnDate, i.now)) return true;
  if (i.override === "back") return false;
  return i.statusAway || (i.dndCountsAsAway && i.dndActive);
}

/** Makes Slack markup readable outside Slack (Telegram, task prompts). */
export function plainSlackText(text: string, names: Record<string, string> = {}): string {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `@${names[id] ?? label ?? id}`)
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `#${label || id}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label?: string) => label ?? "@group")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<([^>|]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<([^>]+)>/g, "$1")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function userIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(/<@([A-Z0-9]+)/g)].map((m) => m[1] as string))];
}

export function isDirectMessage(channelType?: string, channel = ""): boolean {
  return channelType === "im" || channelType === "mpim" || channel.startsWith("D");
}

/**
 * Channel allow/block lists. Entries are channel IDs or names (with or without #).
 * DMs are never filtered here. An empty allow list allows every channel; block always wins.
 */
export function channelAllowed(channel: string, name: string | undefined, lists: Config["channels"]): boolean {
  const norm = (s: string) => s.trim().replace(/^#/, "").toLowerCase();
  const keys = new Set([norm(channel), ...(name ? [norm(name)] : [])]);
  const hit = (list: string[]) => list.some((entry) => keys.has(norm(entry)));
  if (hit(lists.block)) return false;
  return lists.allow.length === 0 || hit(lists.allow);
}
