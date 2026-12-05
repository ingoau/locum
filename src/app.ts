// Wires Slack (Socket Mode), Telegram and the T3 launcher together into Locum's flows:
//   1. someone pings the owner while away → ephemeral offer → owner approval → task
//   2. the owner starts a message with the prefix → task straight away
// Everything people see in Slack comes from templates; nothing says "Locum".

import bolt from "@slack/bolt";
import type { Config } from "./config.ts";
import { telegramEnabled } from "./config.ts";
import {
  channelAllowed,
  isAway,
  isDirectMessage,
  isPing,
  normalizeMessage,
  overrideExpired,
  type OverrideMode,
  parseOverride,
  parsePrefix,
  plainSlackText,
  statusLooksAway,
  threadRoot,
  truncate,
  userIdsIn,
  type OverrideCommand,
  type SlackMessage,
} from "./detect.ts";
import { Approvals, type Decision } from "./approvals.ts";
import type { LaunchRequest, LaunchResult } from "./launcher.ts";
import { log } from "./log.ts";
import type { Approval, PingInfo, State } from "./state.ts";
import { Telegram } from "./telegram.ts";
import { makeRenderer, type TemplateVars } from "./templates.ts";

const { App, LogLevel } = bolt;

export interface TaskLauncher {
  launch(req: LaunchRequest): Promise<LaunchResult>;
}

/** Overrides for tests: point Slack and Telegram at local fakes. */
export interface Endpoints {
  slackApiUrl?: string;
  telegramApiUrl?: string;
}

export interface Secrets {
  appToken: string;
  botToken: string;
  userToken: string;
}

const STATUS_CACHE_MS = 60_000;
const APPROVAL_PREVIEW_CHARS = 500;
const PROMPT_MESSAGE_CHARS = 4000;

const ACTION = {
  handover: "locum_handover",
  dismiss: "locum_dismiss",
  approve: "locum_approve",
  ignore: "locum_ignore",
  setAway: "locum_set_away",
  setBack: "locum_set_back",
  setAuto: "locum_set_auto",
} as const;

export async function startLocum(
  config: Config,
  secrets: Secrets,
  state: State,
  launcher: TaskLauncher,
  endpoints: Endpoints = {},
): Promise<() => Promise<void>> {
  const render = makeRenderer(config.templates);
  const approvals = new Approvals(state, config.approvals.expiryHours * 3600_000);
  const app = new App({
    token: secrets.botToken,
    appToken: secrets.appToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
    ...(endpoints.slackApiUrl
      ? { clientOptions: { slackApiUrl: endpoints.slackApiUrl }, installerOptions: { clientOptions: { slackApiUrl: endpoints.slackApiUrl } } }
      : {}),
  });
  const client = app.client;
  const userToken = secrets.userToken;

  // --- Who is the owner? -------------------------------------------------------------------
  const userAuth = await client.auth.test({ token: userToken });
  const ownerId = userAuth.user_id as string;
  const teamUrl = (userAuth.url as string).replace(/\/?$/, "/");
  const ownerInfo = await client.users.info({ user: ownerId });
  const ownerName = ownerInfo.user?.real_name || ownerInfo.user?.profile?.display_name || ownerInfo.user?.name || "the owner";
  const ownerFirstName = ownerInfo.user?.profile?.first_name || ownerName.split(/\s+/)[0] || ownerName;
  const botDm = config.approvals.slack ? ((await client.conversations.open({ users: ownerId })).channel?.id as string) : undefined;
  log.info("connected to Slack", { ownerId, ownerName, approvalsDm: botDm });

  const telegram = telegramEnabled(config) ? new Telegram(config.telegram.botToken, config.telegram.chatId, endpoints.telegramApiUrl) : undefined;

  // --- Small lookups -------------------------------------------------------------------------
  const names = new Map<string, string>();
  async function userName(id: string): Promise<string> {
    const cached = names.get(id);
    if (cached) return cached;
    try {
      const u = (await client.users.info({ user: id })).user;
      const name = u?.profile?.display_name || u?.real_name || u?.name || id;
      names.set(id, name);
      return name;
    } catch {
      return id;
    }
  }

  const channels = new Map<string, { label: string; name?: string }>();
  /** A readable label ("#general", "a direct message") plus the raw name for allow/block lists. */
  async function channelInfo(channel: string, channelType?: string): Promise<{ label: string; name?: string }> {
    if (channelType === "im" || channel.startsWith("D")) return { label: render("label_direct_message", common()) };
    const cached = channels.get(channel);
    if (cached) return cached;
    let info: { label: string; name?: string } = { label: `#${channel}` };
    try {
      const c = (await client.conversations.info({ token: userToken, channel })).channel;
      if (c?.is_mpim) info = { label: render("label_group_dm", common()) };
      else if (c?.name) info = { label: `#${c.name}`, name: c.name };
      channels.set(channel, info);
    } catch (e) {
      log.warn("couldn't look up channel name", { channel, error: String(e) });
    }
    return info;
  }

  /** Applies the channel allow/block lists (DMs are never filtered). */
  async function allowedHere(msg: SlackMessage): Promise<boolean> {
    if (isDirectMessage(msg.channel_type, msg.channel)) return true;
    const { name } = await channelInfo(msg.channel, msg.channel_type);
    return channelAllowed(msg.channel, name, config.channels);
  }

  async function readableText(text: string): Promise<string> {
    const map: Record<string, string> = {};
    for (const id of userIdsIn(text)) map[id] = await userName(id);
    return plainSlackText(text, map);
  }

  async function permalink(channel: string, ts: string): Promise<string> {
    const r = await client.chat.getPermalink({ token: userToken, channel, message_ts: ts });
    return r.permalink as string;
  }

  // --- Away detection ------------------------------------------------------------------------
  function readOverride(): OverrideCommand {
    const raw = state.get("override");
    const o: OverrideCommand = raw ? (JSON.parse(raw) as OverrideCommand) : { mode: "auto" };
    return o.mode === "away" && overrideExpired(o.returnDate, new Date()) ? { mode: "auto" } : o;
  }

  function common(): TemplateVars<"override_ack_auto"> {
    return { owner_name: ownerName, owner_first_name: ownerFirstName, return_date: readOverride().returnDate ?? "" };
  }

  let statusCache: { at: number; statusAway: boolean; dndActive: boolean } | undefined;
  async function ownerAway(): Promise<boolean> {
    const now = Date.now();
    if (!statusCache || now - statusCache.at > STATUS_CACHE_MS) {
      const profile = (await client.users.profile.get({ token: userToken, user: ownerId })).profile;
      const statusAway = statusLooksAway(profile?.status_emoji ?? "", profile?.status_text ?? "", config.away.statusPatterns);
      let dndActive = false;
      if (config.away.dndCountsAsAway) {
        const dnd = (await client.dnd.info({ token: userToken, user: ownerId })) as unknown as Record<string, unknown>;
        const sec = now / 1000;
        dndActive =
          Boolean(dnd.snooze_enabled) ||
          (Boolean(dnd.dnd_enabled) && sec >= Number(dnd.next_dnd_start_ts) && sec < Number(dnd.next_dnd_end_ts));
      }
      statusCache = { at: now, statusAway, dndActive };
    }
    const o = readOverride();
    return isAway({
      override: o.mode,
      returnDate: o.returnDate,
      statusAway: statusCache.statusAway,
      dndActive: statusCache.dndActive,
      dndCountsAsAway: config.away.dndCountsAsAway,
      now: new Date(now),
    });
  }

  /** Sets the manual override and refreshes the status panels everywhere. */
  function applyOverride(cmd: OverrideCommand): string {
    state.set("override", JSON.stringify(cmd.mode === "away" ? cmd : { mode: cmd.mode }));
    log.info("away override set", { ...cmd });
    void publishHome().catch((e: unknown) => log.warn("couldn't refresh App Home", { error: String(e) }));
    const name = cmd.mode === "away" ? "override_ack_away" : cmd.mode === "back" ? "override_ack_back" : "override_ack_auto";
    return render(name, common());
  }

  /** One line describing the current mode and whether the assistant is being offered. */
  async function statusLine(opts?: { slack?: boolean }): Promise<string> {
    const mode = readOverride().mode;
    if (mode === "away") return render("status_override_away", common(), opts);
    if (mode === "back") return render("status_override_back", common(), opts);
    return render((await ownerAway()) ? "status_auto_away" : "status_auto_available", common(), opts);
  }

  /**
   * Tells Telegram when you switch between away and available (from your status or an override).
   * `silent` just records the current state, for changes the owner was already told about.
   */
  async function checkAwayChange(opts: { silent?: boolean } = {}): Promise<void> {
    if (!telegram || !config.telegram.notifyAwayChanges) return;
    const away = String(await ownerAway());
    const last = state.get("last_away");
    state.set("last_away", away);
    if (last === undefined || last === away || opts.silent) return;
    log.info("away state changed", { away });
    await telegramSend(await statusLine());
  }
  const notifyAwayChange = () => void checkAwayChange().catch((e: unknown) => log.warn("away check failed", { error: String(e) }));

  const MODES: [OverrideMode, "button_away" | "button_back" | "button_auto", string][] = [
    ["away", "button_away", ACTION.setAway],
    ["back", "button_back", ACTION.setBack],
    ["auto", "button_auto", ACTION.setAuto],
  ];

  /** The owner's App Home: current state plus Away / Available / Automatic buttons. */
  async function publishHome(userId = ownerId): Promise<void> {
    if (userId !== ownerId) {
      await client.views.publish({
        user_id: userId,
        view: { type: "home", blocks: [{ type: "section", text: { type: "mrkdwn", text: render("home_not_owner", common(), { slack: true }) } }] },
      });
      return;
    }
    const current = readOverride().mode;
    await client.views.publish({
      user_id: ownerId,
      view: {
        type: "home",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: await statusLine({ slack: true }) } },
          {
            type: "actions",
            elements: MODES.map(([mode, label, actionId]) => ({
              type: "button",
              action_id: actionId,
              value: mode,
              text: { type: "plain_text", text: render(label, common()) },
              ...(mode === current ? { style: "primary" } : {}),
            })),
          },
        ],
      },
    });
  }

  // --- Approvals -----------------------------------------------------------------------------
  function pingVars(p: PingInfo): TemplateVars<"approval_request"> {
    return {
      ...common(),
      requester_name: p.requesterName,
      channel_name: p.channelName,
      permalink: p.permalink,
      message_text: truncate(p.messageText, APPROVAL_PREVIEW_CHARS),
    };
  }

  function approvalBlocks(text: string, buttons?: { id: string; approve: string; ignore: string }) {
    const blocks: Record<string, unknown>[] = [{ type: "section", text: { type: "mrkdwn", text: truncate(text, 2900) } }];
    if (buttons) {
      blocks.push({
        type: "actions",
        elements: [
          { type: "button", style: "primary", action_id: ACTION.approve, value: buttons.id, text: { type: "plain_text", text: buttons.approve } },
          { type: "button", action_id: ACTION.ignore, value: buttons.id, text: { type: "plain_text", text: buttons.ignore } },
        ],
      });
    }
    return blocks;
  }

  async function sendApproval(a: Approval): Promise<void> {
    const vars = pingVars(a.ping);
    const buttons = { id: a.id, approve: render("approval_button_approve", vars), ignore: render("approval_button_ignore", vars) };
    if (botDm) {
      try {
        const text = render("approval_request", vars, { slack: true });
        const r = await client.chat.postMessage({ channel: botDm, text, blocks: approvalBlocks(text, buttons) as never, unfurl_links: false });
        state.setApprovalMessages(a.id, { slackChannel: botDm, slackTs: r.ts as string });
      } catch (e) {
        log.error("couldn't send Slack approval", { error: String(e) });
      }
    }
    if (telegram) {
      try {
        // The reply keyboard switches to Approve / Ignore for this (the newest) request.
        const messageId = await telegram.send(render("approval_request", vars), { keyboard: [buttons.approve, buttons.ignore] });
        state.setApprovalMessages(a.id, { telegramMessageId: messageId });
      } catch (e) {
        log.error("couldn't send Telegram approval", { error: String(e) });
      }
    }
  }

  /** The approval the Telegram keyboard currently answers: the newest pending one sent there. */
  function telegramCurrentApproval(): Approval | undefined {
    return telegram ? state.latestPendingTelegramApproval() : undefined;
  }

  /** Approve / Ignore while a request is waiting on Telegram, otherwise the mode buttons. */
  function telegramKeyboard(): string[] {
    const current = telegramCurrentApproval();
    if (current) {
      const vars = pingVars(current.ping);
      return [render("approval_button_approve", vars), render("approval_button_ignore", vars)];
    }
    return MODES.map(([, label]) => render(label, common()));
  }

  async function telegramSend(text: string, replyTo?: number): Promise<number | undefined> {
    return telegram?.send(text, { keyboard: telegramKeyboard(), replyTo });
  }

  /**
   * Shows an outcome on every copy of the approval request. Slack gets the status appended and its
   * buttons removed. Telegram gets the final outcome as a reply to the request, and its keyboard
   * goes back to the mode buttons (or on to the next waiting request, which is re-sent so it's
   * clear what Approve / Ignore now refer to).
   */
  async function updateApproval(id: string, status: string, slackStatus: string, final: boolean): Promise<void> {
    const a = state.getApproval(id);
    if (!a) return;
    const vars = pingVars(a.ping);
    if (a.slackChannel && a.slackTs) {
      const text = `${render("approval_request", vars, { slack: true })}\n\n${slackStatus}`;
      await client.chat
        .update({ channel: a.slackChannel, ts: a.slackTs, text, blocks: approvalBlocks(text) as never })
        .catch((e: unknown) => log.error("couldn't update Slack approval", { error: String(e) }));
    }
    if (telegram && a.telegramMessageId && final) {
      try {
        await telegramSend(status, a.telegramMessageId);
        const next = telegramCurrentApproval();
        if (next) {
          const messageId = await telegramSend(render("approval_request", pingVars(next.ping)));
          state.setApprovalMessages(next.id, { telegramMessageId: messageId });
        }
      } catch (e) {
        log.error("couldn't update Telegram approval", { error: String(e) });
      }
    }
  }

  async function updateApprovalWith(id: string, name: "approval_approved" | "approval_ignored" | "approval_expired" | "approval_task_failed") {
    const a = state.getApproval(id);
    if (!a) return;
    const vars = pingVars(a.ping);
    // "Approved, starting…" is only an interim note; Telegram waits for the task link.
    await updateApproval(id, render(name, vars), render(name, vars, { slack: true }), name !== "approval_approved");
  }

  /** The owner's answer, from Slack or Telegram. */
  async function decide(id: string, decision: Decision): Promise<void> {
    const r = approvals.resolve(id, decision);
    if (!r.ok) {
      if (r.reason === "expired") await updateApprovalWith(id, "approval_expired");
      return;
    }
    log.info("approval resolved", { id, decision });
    if (decision === "ignored") {
      await updateApprovalWith(id, "approval_ignored");
      return;
    }
    await updateApprovalWith(id, "approval_approved");
    const p = r.approval.ping;
    const vars = { ...pingVars(p), message_text: truncate(p.messageText, PROMPT_MESSAGE_CHARS) };
    try {
      const task = await launcher.launch({
        title: render("task_title", { ...vars, instructions: "" }),
        message: render("task_prompt_ping", vars),
        clientRequestId: `${p.channel}:${p.ts}`,
      });
      const started = { ...pingVars(p), task_link: task.link };
      await updateApproval(id, render("approval_task_started", started), render("approval_task_started", started, { slack: true }), true);
    } catch (e) {
      log.error("task launch failed", { id, error: String(e) });
      await updateApprovalWith(id, "approval_task_failed");
    }
  }

  // --- Flow 1: someone pings the owner -------------------------------------------------------
  async function handlePing(msg: SlackMessage): Promise<void> {
    if (!state.markSeen(`${msg.channel}:${msg.ts}`)) return;
    if (!(await allowedHere(msg)) || !(await ownerAway())) return;
    const requesterId = msg.user as string;
    const root = threadRoot(msg);
    if (!state.takeCooldown(`${requesterId}:${msg.channel}:${root}`, config.pings.cooldownMinutes * 60_000)) {
      log.info("ping in cooldown", { channel: msg.channel, ts: msg.ts });
      return;
    }
    if (!state.takeOfferSlot(config.pings.globalLimit, config.pings.globalWindowMinutes * 60_000)) {
      log.info("global offer limit reached", { channel: msg.channel, ts: msg.ts });
      return;
    }
    const ping: PingInfo = {
      channel: msg.channel,
      ts: msg.ts,
      threadTs: root,
      requesterId,
      requesterName: await userName(requesterId),
      channelName: (await channelInfo(msg.channel, msg.channel_type)).label,
      permalink: await permalink(msg.channel, msg.ts),
      messageText: await readableText(msg.text ?? ""),
    };
    const id = state.createPing(ping);
    const vars = pingVars(ping);
    const text = render("ephemeral_away", vars, { slack: true });
    await client.chat.postEphemeral({
      token: userToken,
      channel: msg.channel,
      user: requesterId,
      ...(msg.thread_ts ? { thread_ts: msg.thread_ts } : {}),
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        {
          type: "actions",
          elements: [
            { type: "button", style: "primary", action_id: ACTION.handover, value: id, text: { type: "plain_text", text: render("ephemeral_button_handover", vars) } },
            { type: "button", action_id: ACTION.dismiss, value: id, text: { type: "plain_text", text: render("ephemeral_button_dismiss", vars) } },
          ],
        },
      ],
    });
    log.info("offered assistant", { channel: msg.channel, ts: msg.ts, requesterId });
  }

  // --- Flow 2: owner prefix ------------------------------------------------------------------
  async function handlePrefix(msg: SlackMessage, instructions: string): Promise<void> {
    if (config.prefix.deleteMessage) {
      await client.chat
        .delete({ token: userToken, channel: msg.channel, ts: msg.ts })
        .catch((e: unknown) => log.warn("couldn't delete prefix message", { error: String(e) }));
    }
    const inThread = Boolean(msg.thread_ts && msg.thread_ts !== msg.ts);
    const link = inThread ? await permalink(msg.channel, msg.thread_ts as string) : `${teamUrl}archives/${msg.channel}`;
    const vars: TemplateVars<"task_prompt_prefix"> = {
      ...common(),
      channel_name: (await channelInfo(msg.channel, msg.channel_type)).label,
      permalink: link,
      instructions,
    };
    const ephemeral = (text: string) =>
      client.chat
        .postEphemeral({ token: userToken, channel: msg.channel, user: ownerId, ...(inThread ? { thread_ts: msg.thread_ts } : {}), text })
        .catch((e: unknown) => log.warn("couldn't post ephemeral to owner", { error: String(e) }));
    try {
      const task = await launcher.launch({
        title: render("task_title", { ...vars, requester_name: ownerName, message_text: instructions }),
        message: render("task_prompt_prefix", vars),
        clientRequestId: `${msg.channel}:${msg.ts}`,
      });
      await ephemeral(render("prefix_task_started", { ...vars, task_link: task.link }, { slack: true }));
    } catch (e) {
      log.error("task launch failed", { channel: msg.channel, ts: msg.ts, error: String(e) });
      await ephemeral(render("prefix_task_failed", vars, { slack: true }));
    }
  }

  async function handleOwnerMessage(msg: SlackMessage): Promise<void> {
    const text = msg.text ?? "";
    if (msg.channel === botDm) {
      const cmd = parseOverride(text);
      if (!cmd || !state.markSeen(`owner:${msg.channel}:${msg.ts}`)) return;
      await client.chat.postMessage({ channel: botDm, text: applyOverride(cmd) });
      notifyAwayChange();
      return;
    }
    const instructions = parsePrefix(text, config.prefix.trigger);
    if (instructions === null) return;
    if (!config.prefix.inDms && isDirectMessage(msg.channel_type, msg.channel)) return;
    if (!(await allowedHere(msg)) || !state.markSeen(`owner:${msg.channel}:${msg.ts}`)) return;
    await handlePrefix(msg, instructions);
  }

  // --- Slack listeners -----------------------------------------------------------------------
  app.event("message", async ({ event }) => {
    const msg = normalizeMessage(event as unknown as Record<string, unknown>, config.pings.includeEdits);
    if (!msg || msg.bot_id) return;
    try {
      if (msg.user === ownerId) await handleOwnerMessage(msg);
      else if (isPing(msg, { ownerId, botDmChannel: botDm, pings: config.pings })) await handlePing(msg);
    } catch (e) {
      log.error("message handling failed", { channel: msg.channel, ts: msg.ts, error: String(e) });
    }
  });

  const actionValue = (body: unknown) => ((body as { actions?: { value?: string }[] }).actions?.[0]?.value ?? "");

  app.action(ACTION.handover, async ({ ack, body, respond }) => {
    await ack();
    const ping = state.answerPing(actionValue(body), "handed");
    if (!ping || ping.requesterId !== body.user.id) return;
    await respond({ replace_original: true, text: render("ephemeral_after_handover", pingVars(ping), { slack: true }) });
    const approval = approvals.create(ping);
    log.info("approval requested", { id: approval.id, channel: ping.channel, ts: ping.ts });
    await sendApproval(approval);
  });

  app.action(ACTION.dismiss, async ({ ack, body, respond }) => {
    await ack();
    const ping = state.answerPing(actionValue(body), "dismissed");
    if (!ping || ping.requesterId !== body.user.id) return;
    await respond({ replace_original: true, text: render("ephemeral_after_dismiss", pingVars(ping), { slack: true }) });
  });

  for (const [action, decision] of [
    [ACTION.approve, "approved"],
    [ACTION.ignore, "ignored"],
  ] as const) {
    app.action(action, async ({ ack, body }) => {
      await ack();
      if (body.user.id !== ownerId) return;
      await decide(actionValue(body), decision);
    });
  }

  // Your status or DND changed: re-check straight away instead of waiting for the minute tick.
  const onOwnerStatusEvent = async (userId: string | undefined) => {
    if (userId !== ownerId) return;
    statusCache = undefined;
    await checkAwayChange().catch((e: unknown) => log.warn("away check failed", { error: String(e) }));
    await publishHome().catch((e: unknown) => log.warn("couldn't refresh App Home", { error: String(e) }));
  };
  app.event("user_status_changed", async ({ event }) => onOwnerStatusEvent((event as { user?: { id?: string } }).user?.id));
  app.event("dnd_updated", async ({ event }) => onOwnerStatusEvent((event as { user?: string }).user));

  app.event("app_home_opened", async ({ event }) => {
    if (event.tab !== "home") return;
    await publishHome(event.user).catch((e: unknown) => log.warn("couldn't publish App Home", { error: String(e) }));
  });

  for (const [mode, , actionId] of MODES) {
    app.action(actionId, async ({ ack, body }) => {
      await ack();
      if (body.user.id !== ownerId) return;
      applyOverride({ mode });
      notifyAwayChange();
    });
  }

  app.error(async (e) => log.error("slack error", { error: String(e) }));

  // --- Telegram ------------------------------------------------------------------------------
  const telegramLoop = telegram?.run({
    onText: async (text) => {
      const t = text.trim();
      const current = telegramCurrentApproval();
      if (current) {
        const vars = pingVars(current.ping);
        if (t === render("approval_button_approve", vars)) return decide(current.id, "approved");
        if (t === render("approval_button_ignore", vars)) return decide(current.id, "ignored");
      }
      const mode = MODES.find(([, label]) => t === render(label, common()))?.[0];
      const cmd = mode ? { mode } : t.startsWith("/") ? parseOverride(t) : null;
      if (cmd) {
        const ack = applyOverride(cmd);
        await telegramSend(`${ack}\n\n${await statusLine()}`);
        await checkAwayChange({ silent: true });
        return;
      }
      // /status, /start, or anything else (e.g. a stale button): show the state and refresh the keyboard.
      await telegramSend(await statusLine());
    },
  });

  // --- Expiry --------------------------------------------------------------------------------
  const sweep = async () => {
    for (const a of approvals.expireDue()) {
      log.info("approval expired", { id: a.id });
      await updateApprovalWith(a.id, "approval_expired");
    }
    state.prune(7 * 24 * 3600_000);
    await checkAwayChange();
  };
  const timer = setInterval(() => void sweep().catch((e: unknown) => log.error("sweep failed", { error: String(e) })), 60_000);
  await sweep();

  await app.start();
  await publishHome().catch((e: unknown) => log.warn("couldn't publish App Home", { error: String(e) }));
  log.info("Locum is running", { telegram: Boolean(telegram), slackApprovals: Boolean(botDm) });

  return async () => {
    clearInterval(timer);
    telegram?.stop();
    await telegramLoop;
    await app.stop();
  };
}
