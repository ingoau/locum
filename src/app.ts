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
import type { LaunchRequest, LaunchResult, QuestionSource } from "./launcher.ts";
import { QuestionForwarder } from "./questions.ts";
import { log } from "./log.ts";
import type { Approval, PingInfo, State } from "./state.ts";
import { type Button, Telegram } from "./telegram.ts";
import { makeRenderer, type TemplateVars } from "./templates.ts";

const { App, LogLevel } = bolt;

export interface TaskLauncher extends Partial<QuestionSource> {
  launch(req: LaunchRequest): Promise<LaunchResult>;
}

function isQuestionSource(l: TaskLauncher): l is TaskLauncher & QuestionSource {
  return Boolean(l.pendingRequestIds && l.readPendingRequest && l.answerPendingRequest);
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
const OWNER_MESSAGE_CHARS = 4000;

const ACTION = {
  handover: "locum_handover",
  dismiss: "locum_dismiss",
  notify: "locum_notify",
  approve: "locum_approve",
  approveMessage: "locum_approve_message",
  approveMessageModal: "locum_approve_message_modal",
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
    return { owner_name: ownerName, owner_first_name: ownerFirstName, owner_user_id: ownerId, return_date: readOverride().returnDate ?? "" };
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

  function approvalBlocks(text: string, buttons?: { id: string; approve: string; approveMessage: string; ignore: string }) {
    const blocks: Record<string, unknown>[] = [{ type: "section", text: { type: "mrkdwn", text: truncate(text, 2900) } }];
    if (buttons) {
      blocks.push({
        type: "actions",
        elements: [
          { type: "button", style: "primary", action_id: ACTION.approve, value: buttons.id, text: { type: "plain_text", text: buttons.approve } },
          { type: "button", action_id: ACTION.approveMessage, value: buttons.id, text: { type: "plain_text", text: buttons.approveMessage } },
          { type: "button", action_id: ACTION.ignore, value: buttons.id, text: { type: "plain_text", text: buttons.ignore } },
        ],
      });
    }
    return blocks;
  }

  async function sendApproval(a: Approval): Promise<void> {
    const vars = pingVars(a.ping);
    const buttons = {
      id: a.id,
      approve: render("approval_button_approve", vars),
      approveMessage: render("approval_button_approve_message", vars),
      ignore: render("approval_button_ignore", vars),
    };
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
        const messageId = await telegram.send(render("approval_request", vars), {
          buttons: [
            { text: buttons.approve, data: `a:${a.id}` },
            { text: buttons.approveMessage, data: `w:${a.id}` },
            { text: buttons.ignore, data: `i:${a.id}` },
          ],
        });
        state.setApprovalMessages(a.id, { telegramMessageId: messageId });
      } catch (e) {
        log.error("couldn't send Telegram approval", { error: String(e) });
      }
    }
  }

  /** The mode buttons, with the current mode ticked. */
  function modeButtons(): Button[] {
    const current = readOverride().mode;
    return MODES.map(([mode, label]) => ({ text: `${mode === current ? "✓ " : ""}${render(label, common())}`, data: `m:${mode}` }));
  }

  /** Sends a status message with the mode buttons under it. */
  async function telegramSend(text: string): Promise<number | undefined> {
    return telegram?.send(text, { buttons: modeButtons() });
  }

  /**
   * Shows an outcome on every copy of the approval request: the status is appended and the
   * buttons are removed, in Slack and Telegram alike.
   */
  async function updateApproval(id: string, status: string, slackStatus: string): Promise<void> {
    const a = state.getApproval(id);
    if (!a) return;
    const vars = pingVars(a.ping);
    if (a.slackChannel && a.slackTs) {
      const text = `${render("approval_request", vars, { slack: true })}\n\n${slackStatus}`;
      await client.chat
        .update({ channel: a.slackChannel, ts: a.slackTs, text, blocks: approvalBlocks(text) as never })
        .catch((e: unknown) => log.error("couldn't update Slack approval", { error: String(e) }));
    }
    if (telegram && a.telegramMessageId) {
      await telegram
        .edit(a.telegramMessageId, `${render("approval_request", vars)}\n\n${status}`)
        .catch((e: unknown) => log.error("couldn't update Telegram approval", { error: String(e) }));
    }
  }

  async function updateApprovalWith(
    id: string,
    name: "approval_approved" | "approval_ignored" | "approval_expired" | "approval_task_failed",
    ownerMessage = "",
  ) {
    const a = state.getApproval(id);
    if (!a) return;
    const vars = pingVars(a.ping);
    await updateApproval(id, withNote(render(name, vars), vars, ownerMessage), withNote(render(name, vars, { slack: true }), vars, ownerMessage, true));
  }

  /** Adds the owner's approval message (if any) under an outcome line. */
  function withNote(status: string, vars: TemplateVars<"approval_request">, ownerMessage: string, slack = false): string {
    if (!ownerMessage) return status;
    return `${status}\n${render("approval_with_message", { ...vars, owner_message: truncate(ownerMessage, APPROVAL_PREVIEW_CHARS) }, { slack })}`;
  }

  /**
   * The owner's answer, from Slack or Telegram. `ownerMessage` (approve with message) is added
   * to the task prompt as the owner's own instructions.
   */
  async function decide(id: string, decision: Decision, ownerMessage = ""): Promise<void> {
    ownerMessage = ownerMessage.trim();
    const r = approvals.resolve(id, decision);
    if (!r.ok) {
      if (r.reason === "expired") await updateApprovalWith(id, "approval_expired");
      return;
    }
    log.info("approval resolved", { id, decision, withMessage: Boolean(ownerMessage) });
    if (decision === "ignored") {
      await updateApprovalWith(id, "approval_ignored");
      return;
    }
    await updateApprovalWith(id, "approval_approved", ownerMessage);
    const p = r.approval.ping;
    const vars = { ...pingVars(p), message_text: truncate(p.messageText, PROMPT_MESSAGE_CHARS) };
    let message = render("task_prompt_ping", vars);
    if (ownerMessage) {
      message += `\n\n${render("task_prompt_owner_message", { ...vars, owner_message: truncate(ownerMessage, OWNER_MESSAGE_CHARS) })}`;
    }
    try {
      const task = await launcher.launch({
        title: render("task_title", { ...vars, instructions: "" }),
        message,
        clientRequestId: `${p.channel}:${p.ts}`,
        conversation: `${p.channel}:${p.threadTs}`,
        followUpNote: render("task_prompt_follow_up", common()),
      });
      const started = { ...pingVars(p), task_link: task.link };
      await updateApproval(
        id,
        withNote(render("approval_task_started", started), started, ownerMessage),
        withNote(render("approval_task_started", started, { slack: true }), started, ownerMessage, true),
      );
    } catch (e) {
      log.error("task launch failed", { id, error: String(e) });
      await updateApprovalWith(id, "approval_task_failed", ownerMessage);
    }
  }

  // --- Flow 1: someone pings the owner -------------------------------------------------------
  /** The offer shown to the pinger: `text` with the answer buttons under it. */
  function offerBlocks(text: string, id: string, vars: TemplateVars<"ephemeral_away">) {
    const button = (actionId: string, name: "ephemeral_button_notify" | "ephemeral_button_handover" | "ephemeral_button_dismiss", style?: "primary") => ({
      type: "button" as const,
      action_id: actionId,
      value: id,
      text: { type: "plain_text" as const, text: render(name, vars) },
      ...(style ? { style } : {}),
    });
    return [
      { type: "section" as const, text: { type: "mrkdwn" as const, text } },
      {
        type: "actions" as const,
        elements: [
          ...(config.pings.notifyButton ? [button(ACTION.notify, "ephemeral_button_notify")] : []),
          button(ACTION.handover, "ephemeral_button_handover", "primary"),
          button(ACTION.dismiss, "ephemeral_button_dismiss"),
        ],
      },
    ];
  }

  /**
   * Tells the owner about a ping, wherever approvals go. True as soon as one message is delivered
   * (Slack's client can spend a long time retrying); false if none of them were.
   */
  async function notifyOwner(p: PingInfo): Promise<boolean> {
    const vars = pingVars(p);
    const sends: Promise<unknown>[] = [];
    if (botDm) sends.push(client.chat.postMessage({ channel: botDm, text: render("owner_notification", vars, { slack: true }), unfurl_links: false }));
    if (telegram) sends.push(telegram.send(render("owner_notification", vars)));
    for (const s of sends) s.catch((e: unknown) => log.error("couldn't send notification", { error: String(e) }));
    return Promise.any(sends).then(
      () => true,
      () => false,
    );
  }

  async function handlePing(msg: SlackMessage): Promise<void> {
    if (!state.markSeen(`${msg.channel}:${msg.ts}`)) return;
    if (!(await allowedHere(msg)) || !(await ownerAway())) return;
    const requesterId = msg.user as string;
    const root = threadRoot(msg);
    if (!state.takeCooldown(`${requesterId}:${msg.channel}:${root}`, config.pings.cooldownMinutes * 60_000)) {
      log.info("ping in cooldown", { channel: msg.channel, ts: msg.ts });
      return;
    }
    if (!state.takeOfferSlot(requesterId, config.pings.perUserLimit, config.pings.perUserWindowMinutes * 60_000)) {
      log.info("per-user offer limit reached", { channel: msg.channel, ts: msg.ts });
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
      blocks: offerBlocks(text, id, vars),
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
        runtimeMode: config.launcher.prefixRuntimeMode || undefined,
        conversation: `${msg.channel}:${threadRoot(msg)}`,
        followUpNote: render("task_prompt_follow_up", common()),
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

  app.action(ACTION.notify, async ({ ack, body, respond }) => {
    await ack();
    const id = actionValue(body);
    const ping = state.answerPing(id, "notified");
    if (!ping || ping.requesterId !== body.user.id) return;
    const vars = pingVars(ping);
    if (await notifyOwner(ping)) {
      log.info("owner notified", { channel: ping.channel, ts: ping.ts });
      await respond({ replace_original: true, text: render("ephemeral_after_notify", vars, { slack: true }) });
      return;
    }
    // Never claim it got through when it didn't: say so and keep the buttons.
    state.reopenPing(id);
    const text = render("ephemeral_notify_failed", vars, { slack: true });
    await respond({ replace_original: true, text, blocks: offerBlocks(text, id, vars) });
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

  // Approve with message: a modal with a text box; submitting it approves.
  app.action(ACTION.approveMessage, async ({ ack, body, client: c }) => {
    await ack();
    if (body.user.id !== ownerId) return;
    const id = actionValue(body);
    const a = state.getApproval(id);
    if (!a) return;
    if (a.status !== "pending") return; // already answered; its message already shows the outcome
    const vars = pingVars(a.ping);
    await c.views.open({
      trigger_id: (body as { trigger_id: string }).trigger_id,
      view: {
        type: "modal",
        callback_id: ACTION.approveMessageModal,
        private_metadata: id,
        title: { type: "plain_text", text: truncate(render("approval_button_approve_message", vars), 24) },
        submit: { type: "plain_text", text: truncate(render("approval_button_approve", vars), 24) },
        blocks: [
          {
            type: "input",
            block_id: "message",
            label: { type: "plain_text", text: truncate(render("approval_message_prompt", vars), 2000) },
            element: { type: "plain_text_input", action_id: "message", multiline: true, max_length: OWNER_MESSAGE_CHARS },
          },
        ],
      },
    });
  });

  app.view(ACTION.approveMessageModal, async ({ ack, body, view }) => {
    if (body.user.id !== ownerId) return ack();
    const id = view.private_metadata;
    if (state.getApproval(id)?.status !== "pending") {
      // Answered elsewhere while the modal was open: keep the modal (and the typed text) and say so.
      return ack({ response_action: "errors", errors: { message: render("approval_already_answered", common()) } });
    }
    await ack();
    await decide(id, "approved", view.state.values.message?.message?.value ?? "");
  });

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
  const questions =
    telegram && config.telegram.questionPollSeconds > 0 && isQuestionSource(launcher)
      ? new QuestionForwarder(state, launcher, telegram, render, common)
      : undefined;

  const telegramLoop = telegram?.run({
    onButton: async (data, messageId) => {
      if (await questions?.onButton(data)) return;
      const [kind, arg = ""] = data.split(":", 2) as [string, string?];
      if (kind === "a" || kind === "i") return decide(arg, kind === "a" ? "approved" : "ignored");
      if (kind === "w") return askForApprovalMessage(arg, messageId);
      const mode = MODES.find(([m]) => m === arg)?.[0];
      if (kind !== "m" || !mode) return;
      const ack = applyOverride({ mode });
      await telegram?.edit(messageId, `${ack}\n\n${await statusLine()}`, modeButtons());
      await checkAwayChange({ silent: true });
    },
    onText: async (text, replyTo) => {
      if (replyTo && (await questions?.onReply(replyTo, text))) return;
      // A reply to a pending approval request (or to its "type your message" prompt) approves it
      // with that message. Commands are still commands, even as replies.
      const approvalId =
        replyTo && !text.trim().startsWith("/")
          ? (state.approvalByTelegramMessage(replyTo)?.id ?? state.get(`tg_message_prompt:${replyTo}`))
          : undefined;
      if (approvalId && state.getApproval(approvalId)?.status === "pending") {
        state.set(`tg_message_prompt:${replyTo}`, undefined);
        return decide(approvalId, "approved", text);
      }
      const cmd = text.trim().startsWith("/") ? parseOverride(text.trim()) : null;
      if (cmd) {
        const ack = applyOverride(cmd);
        await telegramSend(`${ack}\n\n${await statusLine()}`);
        await checkAwayChange({ silent: true });
        return;
      }
      // /status, /start or anything else: show the state with the mode buttons.
      await telegramSend(await statusLine());
    },
  });

  /** Telegram "Approve with message": opens the reply box; the reply approves (see onText). */
  async function askForApprovalMessage(id: string, requestMessageId: number): Promise<void> {
    const a = state.getApproval(id);
    if (!a || !telegram) return;
    if (a.status !== "pending") return; // already answered; its message already shows the outcome
    const promptId = await telegram.send(render("approval_message_prompt", pingVars(a.ping)), { replyTo: requestMessageId, forceReply: true });
    state.set(`tg_message_prompt:${promptId}`, id);
  }

  // Older versions used a reply keyboard; clear it from the chat once.
  if (telegram && !state.get("telegram_inline_v1")) {
    await telegram
      .send("…", { removeKeyboard: true })
      .then((id) => telegram.delete(id))
      .then(() => state.set("telegram_inline_v1", "1"))
      .catch((e: unknown) => log.warn("couldn't clear the old Telegram keyboard", { error: String(e) }));
  }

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
  const pollQuestions = () => void questions?.poll().catch((e: unknown) => log.error("question poll failed", { error: String(e) }));
  const questionTimer = questions ? setInterval(pollQuestions, config.telegram.questionPollSeconds * 1000) : undefined;
  pollQuestions();

  await app.start();
  await publishHome().catch((e: unknown) => log.warn("couldn't publish App Home", { error: String(e) }));
  log.info("Locum is running", { telegram: Boolean(telegram), slackApprovals: Boolean(botDm) });

  return async () => {
    clearInterval(timer);
    clearInterval(questionTimer);
    telegram?.stop();
    await telegramLoop;
    await app.stop();
  };
}
