// Starts T3 Code threads through T3's MCP endpoint (the same `t3_thread_launch` tool agents use).
//
// Why not `t3 thread start`? That CLI can't pass `scratch`, `runtimeMode` or `clientRequestId`.
// The MCP endpoint takes all three, but needs an MCP credential. Locum gets one with T3's own
// OAuth flow, approved locally:
//   1. `t3 auth session issue` mints a 5-minute bootstrap session (local CLI, same machine).
//   2. That session approves Locum's OAuth client at the configured runtime mode.
//   3. The authorization code is exchanged for a 30-day MCP token, stored in the state DB.
//   4. The bootstrap session is revoked straight away.
// The token is renewed the same way when it nears expiry or gets rejected.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type Config, RUNTIME_MODES, type RuntimeMode } from "./config.ts";
import type { State } from "./state.ts";
import { log } from "./log.ts";

const run = promisify(execFile);
const REDIRECT_URI = "http://127.0.0.1/locum-oauth-callback";
const RENEW_BEFORE_MS = 2 * 24 * 60 * 60 * 1000;

export interface LaunchRequest {
  title: string;
  message: string;
  /** Idempotency key: the same key never starts two threads. */
  clientRequestId: string;
  /** Overrides launcher.runtimeMode for this task. */
  runtimeMode?: RuntimeMode;
  /**
   * The Slack thread this belongs to (`<channel>:<thread ts>`). Later requests with the same
   * conversation and runtime mode continue the same T3 thread.
   */
  conversation?: string;
  /** Put before `message` when it continues an existing T3 thread. */
  followUpNote?: string;
}

export interface LaunchResult {
  threadId: string;
  link: string;
}

/** One question of a pending T3 user-input request (`t3_pending_request` read). */
export interface PendingQuestion {
  id: string;
  header?: string;
  question: string;
  options: { label: string; description?: string; value?: string }[];
  multiSelect?: boolean;
}

/** Pending questions in T3 threads: list, read and answer them over T3's MCP endpoint. */
export interface QuestionSource {
  pendingRequestIds(threadId: string): Promise<string[]>;
  readPendingRequest(threadId: string, requestId: string): Promise<PendingQuestion[]>;
  /** `answers` is keyed by question id: a string, or a list of strings for multi-select. */
  answerPendingRequest(threadId: string, requestId: string, answers: Record<string, string | string[]>): Promise<void>;
}

interface StoredToken {
  url: string;
  access: RuntimeMode;
  token: string;
  expiresAt: number;
}

class Unauthorized extends Error {}

/** T3 answered, and said no (as opposed to not being reachable). */
export class ToolError extends Error {}

export function t3ServerUrl(configured: string): string {
  if (configured) return configured.replace(/\/$/, "");
  try {
    const runtime = JSON.parse(readFileSync(join(homedir(), ".t3/userdata/server-runtime.json"), "utf8")) as { origin?: string };
    if (runtime.origin) return runtime.origin.replace(/\/$/, "");
  } catch {
    // fall through
  }
  return "http://127.0.0.1:3773";
}

/** Bootstrap scopes: enough to approve an MCP client at `access`. */
function bootstrapScopes(access: RuntimeMode): string[] {
  const scopes = ["orchestration:read", "orchestration:operate", "access:write"];
  if (access === "full-access") scopes.push("settings:write", "source-control:write");
  return scopes;
}

/** Parses a Streamable-HTTP MCP response, which is either JSON or an SSE stream. */
function parseMcpBody(contentType: string, body: string): Record<string, unknown> {
  if (contentType.includes("text/event-stream")) {
    const events = body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>);
    const result = events.find((e) => "result" in e || "error" in e);
    if (!result) throw new Error("MCP response had no result");
    return result;
  }
  return JSON.parse(body) as Record<string, unknown>;
}

export class Launcher implements QuestionSource {
  private readonly cfg: Config["launcher"];
  private readonly state: State;
  private readonly url: string;
  private inflight = new Map<string, Promise<LaunchResult>>();
  /** The last request per conversation, so requests that arrive together share one thread. */
  private conversations = new Map<string, Promise<LaunchResult>>();

  constructor(cfg: Config["launcher"], state: State) {
    this.cfg = cfg;
    this.state = state;
    this.url = t3ServerUrl(cfg.url);
  }

  launch(req: LaunchRequest): Promise<LaunchResult> {
    const known = this.state.getLaunch(req.clientRequestId);
    if (known) return Promise.resolve(known);
    // Collapse concurrent duplicates (double clicks) onto one call.
    const pending = this.inflight.get(req.clientRequestId);
    if (pending) return pending;
    const p = this.continueOrLaunch(req).finally(() => this.inflight.delete(req.clientRequestId));
    this.inflight.set(req.clientRequestId, p);
    return p;
  }

  /** Continues the conversation's T3 thread if it has a usable one, else starts one. */
  private async continueOrLaunch(req: LaunchRequest): Promise<LaunchResult> {
    const runtimeMode = req.runtimeMode ?? this.cfg.runtimeMode;
    if (!req.conversation) return this.doLaunch(req, runtimeMode);
    // T3 fixes a thread's runtime mode when it's created, so each mode gets its own thread. That
    // keeps other people's mentions out of a more permissive prefix thread.
    const key = `${req.conversation}:${runtimeMode}`;
    const next = async () => {
      const existing = this.state.getConversation(key);
      const result = (existing && (await this.sendTo(existing, req, runtimeMode))) || (await this.doLaunch(req, runtimeMode));
      this.state.setConversation(key, result.threadId, result.link);
      return result;
    };
    const previous = this.conversations.get(key);
    const p = previous ? previous.then(next, next) : next();
    this.conversations.set(key, p);
    try {
      return await p;
    } finally {
      if (this.conversations.get(key) === p) this.conversations.delete(key);
    }
  }

  /** Sends `req` to an existing thread. Undefined if that thread can't be used any more. */
  private async sendTo(existing: LaunchResult, req: LaunchRequest, runtimeMode: RuntimeMode): Promise<LaunchResult | undefined> {
    const { threadId, link } = existing;
    try {
      const { thread } = (await this.callTool("t3_thread_read", { threadId, limit: 1, maxCharsPerItem: 1 })) as {
        thread: { runtimeMode?: string; archived?: boolean };
      };
      // The mode can be changed in T3's own app, so check it rather than trust what we asked for.
      if (thread.archived || thread.runtimeMode !== runtimeMode) {
        log.info("not continuing task; starting a new one", { threadId, archived: thread.archived, runtimeMode: thread.runtimeMode, wanted: runtimeMode });
        return undefined;
      }
      await this.callTool("t3_thread_send", {
        threadId,
        message: req.followUpNote ? `${req.followUpNote}\n\n${req.message}` : req.message,
        mode: "auto",
        clientRequestId: req.clientRequestId,
      });
    } catch (e) {
      // Only a refusal (e.g. the thread was deleted) means a new thread is needed. If T3 couldn't
      // be reached the message may have arrived, and starting a thread could handle it twice.
      if (!(e instanceof ToolError)) throw e;
      log.warn("couldn't continue task; starting a new one", { threadId, error: String(e) });
      return undefined;
    }
    this.state.recordLaunch(req.clientRequestId, threadId, link);
    log.info("task continued", { threadId, link, clientRequestId: req.clientRequestId });
    return { threadId, link };
  }

  private async doLaunch(req: LaunchRequest, runtimeMode: RuntimeMode): Promise<LaunchResult> {
    const args: Record<string, unknown> = {
      title: req.title,
      message: req.message,
      runtimeMode,
      clientRequestId: req.clientRequestId,
      ...(await this.projectArgs()),
    };
    if (this.cfg.model) {
      const options = Object.entries(this.cfg.modelOptions).map(([id, value]) => ({
        id,
        value: value === "true" ? true : value === "false" ? false : value,
      }));
      args.modelSelection = {
        model: this.cfg.model,
        ...(this.cfg.provider ? { instanceId: this.cfg.provider } : {}),
        ...(options.length ? { options } : {}),
      };
    }
    const result = (await this.callTool("t3_thread_launch", args)) as { threadId?: string; link?: string };
    if (!result.threadId) throw new Error(`t3_thread_launch returned no threadId: ${JSON.stringify(result)}`);
    const link = result.link ?? (await this.threadLink(result.threadId)) ?? result.threadId;
    this.state.recordLaunch(req.clientRequestId, result.threadId, link);
    log.info("task launched", { threadId: result.threadId, link, clientRequestId: req.clientRequestId });
    return { threadId: result.threadId, link };
  }

  async pendingRequestIds(threadId: string): Promise<string[]> {
    const r = (await this.callTool("t3_pending_request", { action: "list", threadId })) as { requestIds?: string[] };
    return r.requestIds ?? [];
  }

  async readPendingRequest(threadId: string, requestId: string): Promise<PendingQuestion[]> {
    const r = (await this.callTool("t3_pending_request", { action: "read", threadId, requestId })) as { questions?: PendingQuestion[] };
    return r.questions ?? [];
  }

  async answerPendingRequest(threadId: string, requestId: string, answers: Record<string, string | string[]>): Promise<void> {
    await this.callTool("t3_pending_request", { action: "respond", threadId, requestId, answers });
  }

  private async projectArgs(): Promise<Record<string, unknown>> {
    const p = this.cfg.project.trim();
    if (p === "" || p === "scratch") return { scratch: true };
    if (!p.startsWith("/") && !p.startsWith("~") && !p.startsWith(".")) return { projectId: p };
    // A path: find the T3 project whose workspace contains it.
    const target = resolve(p.replace(/^~(?=$|\/)/, homedir()));
    const projects: { id: string; workspaceRoot: string }[] = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page = (await this.callTool("t3_project_list", { cursor, limit: 100 })) as {
        projects: { id: string; workspaceRoot: string }[];
        nextCursor: number | null;
      };
      projects.push(...page.projects);
      cursor = page.nextCursor;
    }
    const match = projects
      .filter((pr) => target === pr.workspaceRoot || target.startsWith(pr.workspaceRoot.replace(/\/$/, "") + "/"))
      .sort((a, b) => b.workspaceRoot.length - a.workspaceRoot.length)[0];
    if (!match) throw new Error(`no T3 project contains ${target}`);
    return { projectId: match.id };
  }

  private async threadLink(threadId: string): Promise<string | undefined> {
    try {
      const r = (await this.callTool("t3_thread_read", { threadId })) as { link?: string; thread?: { link?: string } };
      return r.link ?? r.thread?.link;
    } catch {
      return undefined;
    }
  }

  /** Calls an MCP tool, signing in (again) once if the token is missing or rejected. */
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.callToolWith(await this.token(), name, args);
    } catch (e) {
      if (!(e instanceof Unauthorized)) throw e;
      log.warn("T3 rejected the MCP token; signing in again");
      return this.callToolWith(await this.token(true), name, args);
    }
  }

  private async callToolWith(token: string, name: string, args: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`${this.url}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
      if (res.status === 401) throw new Unauthorized();
      const text = await res.text();
      if (!res.ok) throw new Error(`T3 MCP ${res.status}: ${text.slice(0, 300)}`);
      return { res, text };
    };

    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "locum", version: "0.1.0" } },
    });
    const sessionId = init.res.headers.get("mcp-session-id");
    if (sessionId) headers["mcp-session-id"] = sessionId;
    try {
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      const call = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
      const msg = parseMcpBody(call.res.headers.get("content-type") ?? "", call.text);
      if (msg.error) throw new ToolError(`T3 ${name} failed: ${JSON.stringify(msg.error)}`);
      const result = msg.result as { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] };
      if (result.isError) throw new ToolError(`T3 ${name} failed: ${result.content?.map((c) => c.text).join(" ") ?? "unknown error"}`);
      if (result.structuredContent !== undefined) return result.structuredContent;
      const text = result.content?.find((c) => c.text)?.text;
      return text ? JSON.parse(text) : undefined;
    } finally {
      if (sessionId) await fetch(`${this.url}/mcp`, { method: "DELETE", headers }).catch(() => undefined);
    }
  }

  /** The MCP access level to sign in with: the most permissive mode any task may use. */
  private get access(): RuntimeMode {
    const modes = [this.cfg.runtimeMode, this.cfg.prefixRuntimeMode || this.cfg.runtimeMode];
    return modes.reduce((a, b) => (RUNTIME_MODES.indexOf(b) > RUNTIME_MODES.indexOf(a) ? b : a));
  }

  private async token(force = false): Promise<string> {
    const raw = this.state.get("t3_token");
    const stored = raw ? (JSON.parse(raw) as StoredToken) : undefined;
    const usable =
      stored &&
      stored.url === this.url &&
      stored.access === this.access &&
      stored.expiresAt - Date.now() > RENEW_BEFORE_MS;
    if (usable && !force) return stored.token;
    const fresh = await this.signIn();
    this.state.set("t3_token", JSON.stringify(fresh));
    return fresh.token;
  }

  /** Runs T3's MCP OAuth flow, approved by a short-lived local session. */
  private async signIn(): Promise<StoredToken> {
    const access = this.access;
    log.info("signing in to T3 Code MCP", { url: this.url, access });
    const json = async (res: Response, step: string) => {
      const text = await res.text();
      if (!res.ok) throw new Error(`T3 sign-in failed at ${step} (${res.status}): ${text.slice(0, 300)}`);
      return JSON.parse(text) as Record<string, unknown>;
    };

    let clientId = this.state.get(`t3_client:${this.url}`);
    if (!clientId) {
      const reg = await json(
        await fetch(`${this.url}/oauth/mcp/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "Locum", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
        }),
        "register",
      );
      clientId = reg.client_id as string;
      this.state.set(`t3_client:${this.url}`, clientId);
    }

    const scopeArgs = bootstrapScopes(access).flatMap((s) => ["--scope", s]);
    const { stdout } = await run(this.cfg.t3Command, ["auth", "session", "issue", ...scopeArgs, "--ttl", "5m", "--label", "locum-bootstrap", "--json"]);
    const boot = JSON.parse(stdout) as { sessionId: string; token: string };
    try {
      const verifier = randomBytes(32).toString("base64url");
      const authorization = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state: randomBytes(8).toString("hex"),
        resource: `${this.url}/mcp`,
      };
      const bootHeaders = { "content-type": "application/json", authorization: `Bearer ${boot.token}` };
      const details = await json(
        await fetch(`${this.url}/oauth/mcp/approval`, { method: "POST", headers: bootHeaders, body: JSON.stringify(authorization) }),
        "approval",
      );
      if (typeof details.csrfToken !== "string") {
        // A stale client registration (e.g. T3 data reset) also lands here.
        this.state.set(`t3_client:${this.url}`, undefined);
        throw new Error("T3 didn't offer one-click approval to the bootstrap session");
      }
      const decision = await json(
        await fetch(`${this.url}/oauth/mcp/decision`, {
          method: "POST",
          headers: bootHeaders,
          body: JSON.stringify({ authorization, decision: { _tag: "browser-session", access, csrfToken: details.csrfToken } }),
        }),
        "decision",
      );
      const code = new URL(decision.redirectTo as string).searchParams.get("code");
      if (!code) throw new Error("T3 approval returned no authorization code");
      const token = await json(
        await fetch(`${this.url}/oauth/mcp/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: REDIRECT_URI,
            client_id: clientId,
            code_verifier: verifier,
            resource: `${this.url}/mcp`,
          }),
        }),
        "token",
      );
      return {
        url: this.url,
        access,
        token: token.access_token as string,
        expiresAt: Date.now() + Number(token.expires_in) * 1000,
      };
    } finally {
      await run(this.cfg.t3Command, ["auth", "session", "revoke", boot.sessionId]).catch((e: unknown) =>
        log.warn("couldn't revoke the T3 bootstrap session", { error: String(e) }),
      );
    }
  }
}
