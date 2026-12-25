import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_TEMPLATES, TEMPLATE_NAMES, validateTemplates, type Templates } from "./templates.ts";

export const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];

export interface Config {
  away: {
    /** Matched case-insensitively against the owner's status emoji and text. */
    statusPatterns: string[];
    dndCountsAsAway: boolean;
  };
  pings: {
    dmCountsAsPing: boolean;
    here: boolean;
    channel: boolean;
    everyone: boolean;
    /** User-group IDs (S0123…) whose mentions count as pinging the owner. Empty = ignore group mentions. */
    userGroups: string[];
    includeEdits: boolean;
    cooldownMinutes: number;
    /** At most this many offers to any one person per window, across all threads. 0 = no limit. */
    perUserLimit: number;
    perUserWindowMinutes: number;
    /** Add a button to the offer that messages the owner directly instead of asking for the assistant. */
    notifyButton: boolean;
  };
  approvals: {
    slack: boolean;
    expiryHours: number;
  };
  /**
   * Channel filters for both pings and the prefix, by channel ID (C0123…) or name (with or without #).
   * `allow` empty = every channel. `block` always wins. Direct messages aren't affected (see
   * pings.dmCountsAsPing and prefix.inDms).
   */
  channels: {
    allow: string[];
    block: string[];
  };
  prefix: {
    trigger: string;
    deleteMessage: boolean;
    /** Whether the prefix also works in DMs and group DMs. */
    inDms: boolean;
  };
  launcher: {
    /** T3 Code server URL. Empty = read it from ~/.t3/userdata/server-runtime.json, else http://127.0.0.1:3773. */
    url: string;
    /** "scratch", a T3 project ID, or a path inside a T3 project. */
    project: string;
    runtimeMode: RuntimeMode;
    /** Runtime mode for prefix (!a) tasks. Empty = same as runtimeMode. */
    prefixRuntimeMode: RuntimeMode | "";
    /** Provider instance ID, e.g. "claudeAgent" or "codex". Empty = T3's default. */
    provider: string;
    /** Model slug. Empty = the project's default model. */
    model: string;
    /** Model options as id → value, e.g. { "effort": "high" }. */
    modelOptions: Record<string, string>;
    /** The t3 CLI, used only to approve Locum's MCP sign-in. */
    t3Command: string;
  };
  telegram: {
    botToken: string;
    chatId: string;
    /** Message Telegram whenever you switch between away and available. */
    notifyAwayChanges: boolean;
    /**
     * Forward questions that Locum's own T3 tasks ask (their prompt tool) to Telegram, with the
     * options as buttons. Checked every this many seconds; 0 = off.
     */
    questionPollSeconds: number;
  };
  statePath: string;
  templates: Templates;
}

export const DEFAULT_CONFIG: Config = {
  away: {
    statusPatterns: [":palm_tree:", ":airplane:", ":desert_island:", "out of office", "ooo", "away", "on leave", "vacation", "holiday"],
    dndCountsAsAway: false,
  },
  pings: {
    dmCountsAsPing: false,
    here: false,
    channel: false,
    everyone: false,
    userGroups: [],
    includeEdits: false,
    cooldownMinutes: 30,
    perUserLimit: 5,
    perUserWindowMinutes: 30,
    notifyButton: false,
  },
  approvals: { slack: true, expiryHours: 24 },
  channels: { allow: [], block: [] },
  prefix: { trigger: "!a", deleteMessage: false, inDms: true },
  launcher: {
    url: "",
    project: "scratch",
    runtimeMode: "auto",
    prefixRuntimeMode: "",
    provider: "",
    model: "",
    modelOptions: {},
    t3Command: "t3",
  },
  telegram: { botToken: "", chatId: "", notifyAwayChanges: true, questionPollSeconds: 20 },
  statePath: "locum.db",
  templates: DEFAULT_TEMPLATES,
};

/** Objects whose keys are free-form rather than checked against the defaults. */
const OPEN_OBJECTS = new Set(["launcher.modelOptions"]);

type Kind = "string" | "bool" | "number" | "list" | "kv";

/** Env var → config path. Env wins over the file. Templates use LOCUM_TEMPLATE_<NAME>. */
export const ENV_MAP: [string, string, Kind][] = [
  ["LOCUM_AWAY_PATTERNS", "away.statusPatterns", "list"],
  ["LOCUM_DND_COUNTS_AS_AWAY", "away.dndCountsAsAway", "bool"],
  ["LOCUM_DM_COUNTS_AS_PING", "pings.dmCountsAsPing", "bool"],
  ["LOCUM_PING_HERE", "pings.here", "bool"],
  ["LOCUM_PING_CHANNEL", "pings.channel", "bool"],
  ["LOCUM_PING_EVERYONE", "pings.everyone", "bool"],
  ["LOCUM_PING_USER_GROUPS", "pings.userGroups", "list"],
  ["LOCUM_INCLUDE_EDITS", "pings.includeEdits", "bool"],
  ["LOCUM_COOLDOWN_MINUTES", "pings.cooldownMinutes", "number"],
  ["LOCUM_PER_USER_LIMIT", "pings.perUserLimit", "number"],
  ["LOCUM_PER_USER_WINDOW_MINUTES", "pings.perUserWindowMinutes", "number"],
  ["LOCUM_NOTIFY_BUTTON", "pings.notifyButton", "bool"],
  ["SLACK_APPROVALS", "approvals.slack", "bool"],
  ["LOCUM_APPROVAL_EXPIRY_HOURS", "approvals.expiryHours", "number"],
  ["LOCUM_PREFIX", "prefix.trigger", "string"],
  ["LOCUM_DELETE_PREFIX", "prefix.deleteMessage", "bool"],
  ["LOCUM_PREFIX_IN_DMS", "prefix.inDms", "bool"],
  ["LOCUM_CHANNEL_ALLOWLIST", "channels.allow", "list"],
  ["LOCUM_CHANNEL_BLOCKLIST", "channels.block", "list"],
  ["LOCUM_T3_URL", "launcher.url", "string"],
  ["LOCUM_T3_PROJECT", "launcher.project", "string"],
  ["LOCUM_T3_RUNTIME_MODE", "launcher.runtimeMode", "string"],
  ["LOCUM_T3_PREFIX_RUNTIME_MODE", "launcher.prefixRuntimeMode", "string"],
  ["LOCUM_T3_PROVIDER", "launcher.provider", "string"],
  ["LOCUM_T3_MODEL", "launcher.model", "string"],
  ["LOCUM_T3_MODEL_OPTIONS", "launcher.modelOptions", "kv"],
  ["LOCUM_T3_COMMAND", "launcher.t3Command", "string"],
  ["TELEGRAM_BOT_TOKEN", "telegram.botToken", "string"],
  ["TELEGRAM_CHAT_ID", "telegram.chatId", "string"],
  ["LOCUM_NOTIFY_AWAY_CHANGES", "telegram.notifyAwayChanges", "bool"],
  ["LOCUM_QUESTION_POLL_SECONDS", "telegram.questionPollSeconds", "number"],
  ["LOCUM_STATE_PATH", "statePath", "string"],
];

/** Strips // and /* *\/ comments (outside strings) so the config file can be commented JSON. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

function typeOf(v: unknown): string {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
}

/** Merges `override` into `base`, rejecting unknown keys and wrong types. */
function mergeChecked(base: unknown, override: unknown, path: string, errors: string[]): unknown {
  if (typeOf(base) !== typeOf(override)) {
    errors.push(`${path || "config"}: expected ${typeOf(base)}, got ${typeOf(override)}`);
    return base;
  }
  if (typeOf(base) !== "object") {
    if (Array.isArray(override) && override.some((x) => typeof x !== "string")) {
      errors.push(`${path}: expected a list of strings`);
      return base;
    }
    return override;
  }
  const b = base as Record<string, unknown>;
  const o = override as Record<string, unknown>;
  if (OPEN_OBJECTS.has(path)) {
    for (const [k, v] of Object.entries(o)) if (typeof v !== "string") errors.push(`${path}.${k}: expected string`);
    return { ...o };
  }
  const result: Record<string, unknown> = { ...b };
  for (const [k, v] of Object.entries(o)) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in b)) {
      errors.push(`${p}: unknown setting`);
      continue;
    }
    result[k] = mergeChecked(b[k], v, p, errors);
  }
  return result;
}

function parseEnvValue(raw: string, kind: Kind, name: string, errors: string[]): unknown {
  switch (kind) {
    case "string":
      return raw;
    case "bool": {
      const v = raw.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(v)) return true;
      if (["0", "false", "no", "off"].includes(v)) return false;
      errors.push(`${name}: expected true/false, got "${raw}"`);
      return undefined;
    }
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n) || raw.trim() === "") {
        errors.push(`${name}: expected a number, got "${raw}"`);
        return undefined;
      }
      return n;
    }
    case "list":
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    case "kv": {
      const out: Record<string, string> = {};
      for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
        const eq = pair.indexOf("=");
        if (eq <= 0) errors.push(`${name}: "${pair}" is not id=value`);
        else out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
      return out;
    }
  }
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) cur = cur[p] as Record<string, unknown>;
  cur[parts.at(-1) as string] = value;
}

export class ConfigError extends Error {}

export interface LoadOptions {
  env?: Record<string, string | undefined>;
  /** Raw file contents, for tests. Otherwise read from LOCUM_CONFIG or ./locum.config.json if present. */
  fileText?: string;
}

/** Defaults < config file < env. Throws ConfigError listing every problem found. */
export function loadConfig(opts: LoadOptions = {}): Config {
  const env = opts.env ?? process.env;
  const errors: string[] = [];

  let fileText = opts.fileText;
  let source = "config file";
  if (fileText === undefined) {
    const path = env.LOCUM_CONFIG || "locum.config.json";
    source = path;
    if (existsSync(path)) fileText = readFileSync(path, "utf8");
    else if (env.LOCUM_CONFIG) errors.push(`LOCUM_CONFIG points to ${path}, which doesn't exist`);
  }

  let config: Config = structuredClone(DEFAULT_CONFIG);
  if (fileText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonComments(fileText));
    } catch (e) {
      throw new ConfigError(`${source}: invalid JSON: ${(e as Error).message}`);
    }
    config = mergeChecked(config, parsed, "", errors) as Config;
  }

  for (const [name, path, kind] of ENV_MAP) {
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    const value = parseEnvValue(raw, kind, name, errors);
    if (value !== undefined) setPath(config as unknown as Record<string, unknown>, path, value);
  }

  const templateNames = new Set<string>(TEMPLATE_NAMES);
  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith("LOCUM_TEMPLATE_") || raw === undefined) continue;
    const key = name.slice("LOCUM_TEMPLATE_".length).toLowerCase();
    if (!templateNames.has(key)) errors.push(`${name}: unknown template "${key}"`);
    else (config.templates as Record<string, string>)[key] = raw.replaceAll("\\n", "\n");
  }

  errors.push(...validateTemplates(config.templates));
  if (!RUNTIME_MODES.includes(config.launcher.runtimeMode)) {
    errors.push(`launcher.runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`);
  }
  if (config.launcher.prefixRuntimeMode !== "" && !RUNTIME_MODES.includes(config.launcher.prefixRuntimeMode)) {
    errors.push(`launcher.prefixRuntimeMode must be empty or one of ${RUNTIME_MODES.join(", ")}`);
  }
  if (config.launcher.model === "" && config.launcher.provider !== "") {
    errors.push("launcher.provider needs launcher.model");
  }
  if (Object.keys(config.launcher.modelOptions).length > 0 && config.launcher.model === "") {
    errors.push("launcher.modelOptions needs launcher.model");
  }
  if (!config.prefix.trigger.trim()) errors.push("prefix.trigger must not be empty");
  if (config.pings.cooldownMinutes < 0) errors.push("pings.cooldownMinutes must be >= 0");
  if (config.pings.perUserLimit < 0) errors.push("pings.perUserLimit must be >= 0");
  if (config.pings.perUserWindowMinutes <= 0) errors.push("pings.perUserWindowMinutes must be > 0");
  if (config.approvals.expiryHours <= 0) errors.push("approvals.expiryHours must be > 0");
  if (Boolean(config.telegram.botToken) !== Boolean(config.telegram.chatId)) {
    errors.push("Telegram needs both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID");
  }
  if (!config.approvals.slack && !config.telegram.botToken) {
    errors.push("no approval channel enabled: keep SLACK_APPROVALS on or set up Telegram");
  }

  if (errors.length) throw new ConfigError(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  return config;
}

export function telegramEnabled(config: Config): boolean {
  return Boolean(config.telegram.botToken && config.telegram.chatId);
}
