// Regenerates locum.config.example.json from the defaults, with a comment above every setting.
// Usage: npm run gen:example   (a test fails if the example drifts from the defaults)
import { writeFileSync } from "node:fs";
import { DEFAULT_CONFIG, ENV_MAP } from "../src/config.ts";
import { TEMPLATE_VARS } from "../src/templates.ts";

const COMMENTS: Record<string, string> = {
  away: "When is the owner away? A manual override (DM the bot `away` / `away until <date>` / `back` / `auto`, or Telegram /away /back /auto) beats all of this.",
  "away.statusPatterns": "Matched case-insensitively, as whole words/emoji, against your Slack status emoji and text.",
  "away.dndCountsAsAway": "Also count Do Not Disturb (snoozed or inside your DND schedule) as away.",
  pings: "What counts as someone pinging you.",
  "pings.dmCountsAsPing": "A DM to you counts as a ping even without an @mention. @mentions always count, in DMs and group DMs too.",
  "pings.here": "Count @here.",
  "pings.channel": "Count @channel.",
  "pings.everyone": "Count @everyone.",
  "pings.userGroups": 'User-group IDs (e.g. "S0123ABCD") whose mentions count as pinging you. Empty = ignore group mentions.',
  "pings.includeEdits": "Also react when a message is edited to add a mention.",
  "pings.cooldownMinutes": "Per person, per thread: don't offer the assistant again within this many minutes.",
  "pings.perUserLimit": "Per person, across all threads: offer the assistant at most this many times per window. 0 = no limit.",
  "pings.perUserWindowMinutes": "The window for perUserLimit, in minutes.",
  "pings.notifyButton":
    "Add a third button to the offer that notifies you directly (in your Slack DM with the bot and/or Telegram, wherever approvals go) without involving the assistant.",
  channels:
    "Which channels Locum works in, for pings and the prefix. Entries are channel IDs or names (with or without #). DMs aren't filtered here.",
  "channels.allow": "Only these channels. Empty = all channels.",
  "channels.block": "Never these channels. Wins over allow.",
  approvals: "Where approval requests go. At least one of Slack DM or Telegram must be on.",
  "approvals.slack": "Send approval requests as a DM from the bot.",
  "approvals.expiryHours": "Pending requests expire after this many hours.",
  prefix: "Start a message with the prefix to hand that thread (or channel) to the assistant straight away.",
  "prefix.trigger": "The prefix. Must be followed by a space, a newline or nothing.",
  "prefix.deleteMessage": "Delete your prefixed message after reading it.",
  "prefix.inDms": "Also allow the prefix in DMs and group DMs.",
  launcher: "How tasks are started in T3 Code.",
  "launcher.url": "T3 Code server URL. Empty = read it from ~/.t3/userdata/server-runtime.json, falling back to http://127.0.0.1:3773.",
  "launcher.project": '"scratch" (a fresh No-project folder per task), a T3 project ID, or a path inside a T3 project.',
  "launcher.runtimeMode": 'One of "approval-required", "auto-accept-edits", "auto", "full-access".',
  "launcher.prefixRuntimeMode": 'Runtime mode for prefix (!a) tasks, same choices. Empty = same as runtimeMode.',
  "launcher.provider": 'Provider instance ID, e.g. "claudeAgent" or "codex". Needs model. Empty = T3 default.',
  "launcher.model": "Model slug. Empty = the project's default model.",
  "launcher.modelOptions": 'Model options, e.g. { "effort": "high" }. Needs model.',
  "launcher.t3Command": "The t3 CLI, used only to approve Locum's own T3 sign-in.",
  telegram: "Optional Telegram approvals. Prefer the TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID env vars for these.",
  "telegram.botToken": "Bot token from @BotFather.",
  "telegram.chatId": "The only chat whose buttons and commands are accepted.",
  "telegram.questionPollSeconds":
    "Forward questions that Locum's own T3 tasks ask to Telegram, with answer buttons. Checked every this many seconds; 0 = off.",
  statePath: "SQLite state file (dedupe, cooldowns, approvals, T3 token). Created with mode 600.",
  templates:
    "Every piece of user-facing text and every task prompt. {{var}} placeholders; using a variable a template doesn't allow is a startup error. Override with LOCUM_TEMPLATE_<NAME> (use \\n for newlines in env).",
};

const envFor = new Map(ENV_MAP.map(([env, path]) => [path, env]));
const pad = (n: number) => "  ".repeat(n);

function render(value: unknown, path: string, depth: number): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  const lines = entries.map(([k, v], i) => {
    const p = path ? `${path}.${k}` : k;
    const comments: string[] = [];
    if (COMMENTS[p]) comments.push(COMMENTS[p]);
    const env = envFor.get(p);
    if (env) comments.push(`Env: ${env}`);
    if (path === "templates") comments.push(`Variables: ${(TEMPLATE_VARS as Record<string, readonly string[]>)[k]?.join(", ")}. Env: LOCUM_TEMPLATE_${k.toUpperCase()}`);
    const head = comments.map((c) => `${pad(depth + 1)}// ${c}\n`).join("");
    const comma = i < entries.length - 1 ? "," : "";
    return `${head}${pad(depth + 1)}${JSON.stringify(k)}: ${render(v, p, depth + 1)}${comma}`;
  });
  return `{\n${lines.join("\n")}\n${pad(depth)}}`;
}

const header = `// Locum configuration. Copy to locum.config.json (or point LOCUM_CONFIG at it) and change what you need;
// anything you leave out keeps the default shown here. Env vars override this file.
// Comments are allowed. Unknown keys are a startup error.
`;
writeFileSync(new URL("../locum.config.example.json", import.meta.url), `${header}${render(DEFAULT_CONFIG, "", 0)}\n`);
console.log("wrote locum.config.example.json");
