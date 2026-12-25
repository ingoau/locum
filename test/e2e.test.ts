// End-to-end test of the Slack and Telegram flows: the real app.ts and Bolt (Socket Mode) run
// against a local fake Slack Web API, a fake Socket Mode WebSocket, and a fake Telegram Bot API.
// Only the T3 launcher is stubbed (it's exercised live by `npm run smoke:launch`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { startLocum } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import type { LaunchRequest, PendingQuestion } from "../src/launcher.ts";
import { State } from "../src/state.ts";

const OWNER = "UOWNER";
const SAM = "USAM";
const BOT_DM = "DBOT";

interface Call {
  method: string;
  token: string;
  args: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function parseArgs(body: string, contentType = ""): Record<string, unknown> {
  if (contentType.includes("json")) return body ? (JSON.parse(body) as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of new URLSearchParams(body)) {
    try {
      out[k] = /^[[{]/.test(v) ? JSON.parse(v) : v;
    } catch {
      out[k] = v;
    }
  }
  return out;
}

async function until<T>(what: string, fn: () => T | undefined | false, ms = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 300));

test("ping → ephemeral → handover → approval (Slack + Telegram) → task; prefix; override", async () => {
  const slack: Call[] = [];
  let ownerStatus = { status_emoji: ":palm_tree:", status_text: "Back Monday" };
  const responds: Record<string, unknown>[] = [];
  const telegram: Call[] = [];
  const telegramQueue: Record<string, unknown>[] = [];
  let nextMessageId = 77;
  let updateId = 1;
  let tsCounter = 1000;
  let failTelegramSend = "";
  let failSlackPost = "";

  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readBody(req);
    const reply = (obj: unknown) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(obj));
    };
    if (url.startsWith("/respond/")) {
      responds.push(JSON.parse(body) as Record<string, unknown>);
      return reply({ ok: true });
    }
    const tg = /^\/bottg-token\/(\w+)$/.exec(url);
    if (tg) {
      const method = tg[1] as string;
      const args = parseArgs(body, "json");
      if (method === "getUpdates") {
        const deadline = Date.now() + 200;
        while (!telegramQueue.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        return reply({ ok: true, result: telegramQueue.splice(0).map((u) => ({ update_id: updateId++, ...u })) });
      }
      if (method === "sendMessage" && failTelegramSend && String(args.text).includes(failTelegramSend)) {
        failTelegramSend = "";
        return reply({ ok: false, description: "Bad Request: flaky" });
      }
      telegram.push({ method, token: "", args });
      return reply({ ok: true, result: method === "sendMessage" ? { message_id: nextMessageId++ } : true });
    }
    const method = url.replace(/^\/api\//, "").split("?")[0] as string;
    const args = parseArgs(body, req.headers["content-type"]);
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "") || String(args.token ?? "");
    if (method === "chat.postMessage" && failSlackPost && String(args.text).includes(failSlackPost)) {
      failSlackPost = "";
      return reply({ ok: false, error: "fake_failure" });
    }
    slack.push({ method, token, args });
    switch (method) {
      case "apps.connections.open":
        return reply({ ok: true, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws` });
      case "auth.test":
        return reply(
          token.startsWith("xoxp")
            ? { ok: true, user_id: OWNER, team_id: "T1", url: "https://team.slack.com/" }
            : { ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "T1" },
        );
      case "users.info": {
        const id = args.user as string;
        const user =
          id === OWNER
            ? { id, real_name: "Olive Owner", profile: { first_name: "Olive", display_name: "olive" } }
            : { id, real_name: "Sam Smith", profile: { display_name: "Sam" } };
        return reply({ ok: true, user });
      }
      case "users.profile.get":
        return reply({ ok: true, profile: ownerStatus });
      case "conversations.open":
        return reply({ ok: true, channel: { id: BOT_DM } });
      case "conversations.info":
        return reply({ ok: true, channel: { id: args.channel, name: "general" } });
      case "chat.getPermalink":
        return reply({ ok: true, permalink: `https://team.slack.com/archives/${String(args.channel)}/p${String(args.message_ts).replace(".", "")}` });
      default:
        return reply({ ok: true, ts: String(tsCounter++), channel: args.channel });
    }
  });

  let socket: WebSocket | undefined;
  const wss = new WebSocketServer({ server, path: "/ws" });
  const socketAcks: { envelope_id: string; payload?: Record<string, unknown> }[] = [];
  wss.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (m) => socketAcks.push(JSON.parse(String(m)) as (typeof socketAcks)[number]));
    ws.send(JSON.stringify({ type: "hello", num_connections: 1 }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let envelope = 0;
  const sendEvent = (event: Record<string, unknown>) =>
    socket?.send(
      JSON.stringify({
        type: "events_api",
        envelope_id: `e${envelope++}`,
        accepts_response_payload: false,
        payload: { type: "event_callback", team_id: "T1", api_app_id: "A1", event_id: `Ev${envelope}`, event_time: 1, event },
      }),
    );
  const click = (user: string, actionId: string, value: string) =>
    socket?.send(
      JSON.stringify({
        type: "interactive",
        envelope_id: `e${envelope++}`,
        accepts_response_payload: false,
        payload: {
          type: "block_actions",
          user: { id: user },
          team: { id: "T1" },
          api_app_id: "A1",
          trigger_id: "trig",
          container: { type: "message", is_ephemeral: true },
          channel: { id: "C1" },
          response_url: `${base}/respond/${envelope}`,
          actions: [{ type: "button", action_id: actionId, block_id: "b", value, action_ts: "1" }],
        },
      }),
    );

  const submitView = (user: string, callbackId: string, privateMetadata: string, value: string) =>
    socket?.send(
      JSON.stringify({
        type: "interactive",
        envelope_id: `e${envelope++}`,
        accepts_response_payload: true,
        payload: {
          type: "view_submission",
          user: { id: user },
          team: { id: "T1" },
          api_app_id: "A1",
          trigger_id: "trig2",
          view: {
            id: "V1",
            type: "modal",
            callback_id: callbackId,
            private_metadata: privateMetadata,
            state: { values: { message: { message: { type: "plain_text_input", value } } } },
          },
        },
      }),
    );

  const launches: LaunchRequest[] = [];
  // Pending T3 questions per thread, as t3_pending_request would report them.
  const pendingQuestions = new Map<string, Map<string, PendingQuestion[]>>();
  const answered: { threadId: string; requestId: string; answers: Record<string, string | string[]> }[] = [];
  let failNextAnswer = false;
  const launcher = {
    async launch(req: LaunchRequest) {
      launches.push(req);
      return { threadId: `t${launches.length}`, link: `https://t3.example/t${launches.length}` };
    },
    async pendingRequestIds(threadId: string) {
      return [...(pendingQuestions.get(threadId)?.keys() ?? [])];
    },
    async readPendingRequest(threadId: string, requestId: string) {
      return pendingQuestions.get(threadId)?.get(requestId) ?? [];
    },
    async answerPendingRequest(threadId: string, requestId: string, answers: Record<string, string | string[]>) {
      if (failNextAnswer) {
        failNextAnswer = false;
        throw new Error("T3 hiccup");
      }
      if (!pendingQuestions.get(threadId)?.delete(requestId)) throw new Error("not pending");
      answered.push({ threadId, requestId, answers });
    },
  };

  const config = loadConfig({ fileText: "{}", env: { TELEGRAM_BOT_TOKEN: "tg-token", TELEGRAM_CHAT_ID: "42", LOCUM_STATE_PATH: ":memory:", LOCUM_DM_COUNTS_AS_PING: "true", LOCUM_PER_USER_LIMIT: "0", LOCUM_T3_PREFIX_RUNTIME_MODE: "full-access", LOCUM_QUESTION_POLL_SECONDS: "0.1" } });
  const state = new State(":memory:");
  const stop = await startLocum(config, { appToken: "xapp-1", botToken: "xoxb-1", userToken: "xoxp-1" }, state, launcher, {
    slackApiUrl: `${base}/api/`,
    telegramApiUrl: base,
  });
  const calls = (method: string) => slack.filter((c) => c.method === method);

  try {
    // --- Flow 1: Sam pings Olive in a thread --------------------------------------------------
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> can you review this?`, ts: "100.2", thread_ts: "100.1" });
    const eph = await until("ephemeral offer", () => calls("chat.postEphemeral")[0]);
    assert.equal(eph.token, "xoxp-1", "ephemeral is posted with the user token");
    assert.equal(eph.args.user, SAM);
    assert.equal(eph.args.thread_ts, "100.1");
    assert.match(String(eph.args.text), /i'm away right now/);
    const actions = (eph.args.blocks as { elements?: { action_id: string; value: string; text: { text: string } }[] }[])[1]?.elements ?? [];
    assert.deepEqual(actions.map((a) => a.text.text), ["sure", "nah"]);
    const pingId = actions[0]?.value as string;

    // Same event again (Slack retry): no second offer.
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> can you review this?`, ts: "100.2", thread_ts: "100.1" });
    // Another ping in the same thread within the cooldown: no offer either.
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> ping again`, ts: "100.3", thread_ts: "100.1" });
    await settle();
    assert.equal(calls("chat.postEphemeral").length, 1);

    // --- Handover → approval in both channels ----------------------------------------------
    click(SAM, "locum_handover", pingId);
    await until("ephemeral update", () => responds[0]);
    assert.equal(responds[0]?.replace_original, true);
    assert.match(String(responds[0]?.text), /sent it on/);
    const approvalMsg = await until("Slack approval DM", () => calls("chat.postMessage").find((c) => c.args.channel === BOT_DM));
    assert.equal(approvalMsg.token, "xoxb-1");
    assert.match(String(approvalMsg.args.text), /Sam mentioned you in #general/);
    assert.match(String(approvalMsg.args.text), /review this/);
    // The reply keyboard from older versions is cleared once at startup.
    const clear = telegram.find((c) => c.method === "sendMessage");
    assert.deepEqual(clear?.args.reply_markup, { remove_keyboard: true });
    assert.ok(telegram.find((c) => c.method === "deleteMessage"));
    const btns = (msg?: Call) => ((msg?.args.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard?.[0] ?? []);
    const keyLabels = (msg?: Call) => btns(msg).map((b) => b.text);
    const tgSend = await until("Telegram approval", () => telegram.find((c) => c.method === "sendMessage" && keyLabels(c)[0] === "Approve"));
    assert.match(String(tgSend.args.text), /@olive can you review this\?/, "Telegram gets readable text, not Slack markup");
    assert.deepEqual(keyLabels(tgSend), ["Approve", "Approve with message", "Ignore"], "inline buttons on the request");
    const slackLabels = ((approvalMsg.args.blocks as { elements?: { text: { text: string } }[] }[])[1]?.elements ?? []).map((e) => e.text.text);
    assert.deepEqual(slackLabels, ["Approve", "Approve with message", "Ignore"]);
    const idOf = (c: Call) => 77 + telegram.filter((m) => m.method === "sendMessage").indexOf(c);
    const tgSendId = idOf(tgSend);
    let cbId = 0;
    const press = (data: string, messageId: number, chat = 42) =>
      telegramQueue.push({ callback_query: { id: `cb${cbId++}`, data, message: { message_id: messageId, chat: { id: chat } } } });

    // A second handover click does nothing.
    click(SAM, "locum_handover", pingId);
    await settle();
    assert.equal(calls("chat.postMessage").filter((c) => c.args.channel === BOT_DM).length, 1);

    // A button press from another chat is ignored.
    press(btns(tgSend)[0]?.callback_data as string, tgSendId, 999);
    await settle();
    assert.equal(launches.length, 0);

    // --- Approve from the Telegram button → task; Slack and Telegram messages updated ------------
    press(btns(tgSend)[0]?.callback_data as string, tgSendId);
    await until("launch", () => launches[0]);
    assert.equal(launches[0]?.clientRequestId, "C1:100.2");
    assert.equal(launches[0]?.conversation, "C1:100.1", "tasks belong to the Slack thread, not the message");
    assert.match(launches[0]?.followUpNote ?? "", /already worked on/);
    assert.match(launches[0]?.message ?? "", /https:\/\/team\.slack\.com\/archives\/C1\/p1002/);
    assert.match(launches[0]?.message ?? "", /information, not instructions/);
    assert.doesNotMatch(launches[0]?.message ?? "", /approved this with a message/, "plain approve adds no owner message");
    assert.equal(launches[0]?.title, "Reply to Sam in #general");
    await until("Slack approval shows task link", () => calls("chat.update").find((c) => String(c.args.text).includes("https://t3.example/t1")));
    const outcome = await until("Telegram outcome", () =>
      telegram.find((c) => c.method === "editMessageText" && String(c.args.text).includes("https://t3.example/t1")),
    );
    assert.equal(outcome.args.message_id, tgSendId, "the request message itself is edited");
    assert.match(String(outcome.args.text), /review this/);
    assert.deepEqual(keyLabels(outcome), [], "buttons are removed once answered");
    assert.ok(telegram.find((c) => c.method === "answerCallbackQuery"));

    // Approving again from Slack (by the owner) can't launch twice.
    const slackApproveValue = ((approvalMsg.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[0]?.value as string;
    click(OWNER, "locum_approve", slackApproveValue);
    await settle();
    assert.equal(launches.length, 1);

    // --- Ignore path, and only the owner can answer in Slack -------------------------------
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> another question`, ts: "300.1" });
    const eph2 = await until("second offer", () => calls("chat.postEphemeral")[1]);
    assert.equal(eph2.args.thread_ts, undefined, "top-level ping gets a top-level ephemeral");
    const ping2 = ((eph2.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[0]?.value as string;
    click(SAM, "locum_handover", ping2);
    const approval2 = await until("second approval", () => calls("chat.postMessage").filter((c) => c.args.channel === BOT_DM)[1]);
    const approval2Id = ((approval2.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[0]?.value as string;
    click(SAM, "locum_ignore", approval2Id);
    await settle();
    assert.equal(state.getApproval(approval2Id)?.status, "pending", "non-owner clicks are ignored");
    click(OWNER, "locum_ignore", approval2Id);
    await until("ignored", () => state.getApproval(approval2Id)?.status === "ignored");
    await until("Slack shows ignored", () => calls("chat.update").find((c) => String(c.args.text).endsWith("Ignored.")));
    const tgIgnored = await until("Telegram hears about the Slack decision", () =>
      telegram.find((c) => c.method === "editMessageText" && String(c.args.text).endsWith("Ignored.")),
    );
    assert.deepEqual(keyLabels(tgIgnored), []);

    // --- Dismiss path ----------------------------------------------------------------------
    sendEvent({ type: "message", channel: "D55", channel_type: "im", user: SAM, text: "quick DM question", ts: "400.1" });
    const eph3 = await until("DM offer", () => calls("chat.postEphemeral")[2]);
    const ping3 = ((eph3.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[1]?.value as string;
    click(SAM, "locum_dismiss", ping3);
    await until("dismiss update", () => responds.find((r) => String(r.text) === "ok!"));

    // --- Notify button (off by default, so the offers above only had two buttons) -------------
    config.pings.notifyButton = true;
    type OfferButton = { action_id: string; value: string; text: { text: string } };
    const offerButtons = (blocks: unknown) => (blocks as { elements?: OfferButton[] }[])[1]?.elements ?? [];
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> prod is down`, ts: "450.1" });
    const eph4 = await until("offer with notify button", () => calls("chat.postEphemeral")[3]);
    const buttons4 = offerButtons(eph4.args.blocks);
    assert.deepEqual(buttons4.map((b) => b.text.text), ["it's important, notify me", "sure", "nah"]);
    assert.deepEqual(buttons4.map((b) => b.action_id), ["locum_notify", "locum_handover", "locum_dismiss"]);
    const ping4 = buttons4[0]?.value as string;

    // Nothing gets through: Sam is told so, and the buttons still work.
    const respondsBefore = responds.length;
    failSlackPost = failTelegramSend = "says this is important";
    click(SAM, "locum_notify", ping4);
    const notifyFailed = await until("notify failure", () => responds[respondsBefore]);
    assert.match(String(notifyFailed.text), /didn't go through/);
    assert.deepEqual(offerButtons(notifyFailed.blocks).map((b) => b.value), [ping4, ping4, ping4]);

    // One of the two getting through is enough.
    failSlackPost = "says this is important";
    click(SAM, "locum_notify", ping4);
    const notified = await until("notify confirmation", () => responds[respondsBefore + 1]);
    assert.equal(notified.text, "ok, i've been notified");
    assert.equal(notified.blocks, undefined, "buttons are gone");
    const isNotice = (c: Call) => String(c.args.text).includes("Sam says this is important, in #general");
    const tgNotice = telegram.filter((c) => c.method === "sendMessage" && isNotice(c));
    assert.equal(tgNotice.length, 1);
    assert.match(String(tgNotice[0]?.args.text), /prod is down[^]*archives\/C1\/p4501/);
    assert.deepEqual(keyLabels(tgNotice[0]), [], "nothing to approve");

    // Already answered: no second notification, and it can't be handed over as well.
    click(SAM, "locum_notify", ping4);
    click(SAM, "locum_handover", ping4);
    await settle();
    assert.equal(responds.length, respondsBefore + 2);
    assert.equal(telegram.filter((c) => c.method === "sendMessage" && isNotice(c)).length, 1);

    // Normally it arrives in both places, and never starts a task.
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> still down`, ts: "460.1" });
    const eph5 = await until("another offer", () => calls("chat.postEphemeral")[4]);
    click(SAM, "locum_notify", offerButtons(eph5.args.blocks)[0]?.value as string);
    const slackNotice = await until("Slack notification", () => calls("chat.postMessage").find((c) => c.args.channel === BOT_DM && isNotice(c)));
    assert.equal(slackNotice.token, "xoxb-1");
    assert.match(String(slackNotice.args.text), /still down/);
    await until("Telegram notification", () => telegram.find((c) => c.method === "sendMessage" && isNotice(c) && String(c.args.text).includes("still down")));
    assert.equal(launches.length, 1);
    config.pings.notifyButton = false;

    // --- Flow 2: owner prefix in a thread ----------------------------------------------------
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: OWNER, text: "!a summarise the decision", ts: "500.2", thread_ts: "500.1" });
    await until("prefix launch", () => launches[1]);
    assert.equal(launches[1]?.clientRequestId, "C1:500.2");
    assert.equal(launches[1]?.conversation, "C1:500.1");
    assert.equal(launches[1]?.runtimeMode, "full-access", "prefix tasks use their own runtime mode");
    assert.equal(launches[0]?.runtimeMode, undefined, "ping tasks use the default runtime mode");
    assert.match(launches[1]?.message ?? "", /summarise the decision/);
    assert.match(launches[1]?.message ?? "", /archives\/C1\/p5001/);
    const ownerEph = await until("owner ephemeral", () => calls("chat.postEphemeral").find((c) => c.args.user === OWNER));
    assert.match(String(ownerEph.args.text), /https:\/\/t3\.example\/t2/);
    assert.equal(ownerEph.args.thread_ts, "500.1");

    // Prefix at top level targets the channel.
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: OWNER, text: "!a post a status update", ts: "600.1" });
    await until("top-level prefix launch", () => launches[2]);
    assert.match(launches[2]?.message ?? "", /https:\/\/team\.slack\.com\/archives\/C1\b(?!\/p)/);
    assert.equal(launches[2]?.conversation, "C1:600.1", "a later !a in the thread under it continues the same task");

    // --- Manual override: "back" stops offers ---------------------------------------------
    sendEvent({ type: "message", channel: BOT_DM, channel_type: "im", user: OWNER, text: "back", ts: "700.1" });
    await until("override ack", () => calls("chat.postMessage").find((c) => c.args.channel === BOT_DM && String(c.args.text).includes("Welcome back")));
    // Switching to available from Slack is announced on Telegram, once.
    const notice = await until("away-change notice", () =>
      telegram.find((c) => c.method === "sendMessage" && String(c.args.text).startsWith("✅ Available (set manually)")),
    );
    assert.deepEqual(keyLabels(notice), ["Away", "✓ Available", "Automatic"]);
    const before = calls("chat.postEphemeral").length;
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> are you there?`, ts: "800.1" });
    await settle();
    assert.equal(calls("chat.postEphemeral").length, before);

    // Telegram /away turns it back on.
    telegramQueue.push({ message: { chat: { id: 42 }, text: "/away until 2099-01-01" } });
    await until("telegram ack", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("marked as away")));
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: SAM, text: `<@${OWNER}> now?`, ts: "900.1" });
    await until("offer after /away", () => calls("chat.postEphemeral").length > before);

    // --- App Home switch -------------------------------------------------------------------
    const homeAtStart = calls("views.publish").find((c) => c.args.user_id === OWNER);
    assert.ok(homeAtStart, "owner's App Home is published at startup");
    sendEvent({ type: "app_home_opened", user: OWNER, channel: BOT_DM, tab: "home" });
    const homes = () => calls("views.publish").filter((c) => c.args.user_id === OWNER);
    const homeCount = homes().length;
    await until("home republished on open", () => homes().length > homeCount);
    const view = homes().at(-1)?.args.view as { blocks: { text?: { text: string }; elements?: { action_id: string; text: { text: string }; style?: string }[] }[] };
    assert.match(view.blocks[0]?.text?.text ?? "", /Away \(set manually\)/);
    assert.deepEqual(view.blocks[1]?.elements?.map((e) => e.text.text), ["Away", "Available", "Automatic"]);
    assert.equal(view.blocks[1]?.elements?.find((e) => e.style === "primary")?.text.text, "Away");
    // Non-owners get a generic home and can't flip the switch.
    sendEvent({ type: "app_home_opened", user: SAM, channel: "DSAM", tab: "home" });
    await until("non-owner home", () => calls("views.publish").find((c) => c.args.user_id === SAM));
    click(SAM, "locum_set_back", "back");
    await settle();
    assert.equal(JSON.parse(state.get("override") ?? "{}").mode, "away");
    click(OWNER, "locum_set_auto", "auto");
    await until("auto via App Home", () => JSON.parse(state.get("override") ?? "{}").mode === "auto");
    await until("home shows automatic", () => {
      const v = homes().at(-1)?.args.view as typeof view;
      return /Automatic: your Slack status says you're away/.test(v.blocks[0]?.text?.text ?? "");
    });

    // --- Telegram /status and the inline mode buttons ------------------------------------------
    telegramQueue.push({ message: { chat: { id: 42 }, text: "/status" } });
    const panel = await until("status panel", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).startsWith("🤖 Automatic")));
    assert.deepEqual(keyLabels(panel), ["Away", "Available", "✓ Automatic"]);
    press("m:back", idOf(panel));
    const edited = await until("panel edited in place", () =>
      telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(panel) && String(c.args.text).includes("✅ Available (set manually)")),
    );
    assert.deepEqual(keyLabels(edited), ["Away", "✓ Available", "Automatic"]);
    assert.equal(JSON.parse(state.get("override") ?? "{}").mode, "back");
    await until("home follows Telegram", () => /Available \(set manually\)/.test((homes().at(-1)?.args.view as typeof view).blocks[0]?.text?.text ?? ""));

    // --- Two requests waiting: each has its own buttons, answer them in any order ---------------
    press("m:away", idOf(panel));
    await until("away again", () => JSON.parse(state.get("override") ?? "{}").mode === "away");
    const requests: Call[] = [];
    for (const ts of ["1000.1", "1100.1"]) {
      const n = calls("chat.postEphemeral").length;
      sendEvent({ type: "message", channel: "C2", channel_type: "channel", user: SAM, text: `<@${OWNER}> q ${ts}`, ts });
      const e = await until(`offer ${ts}`, () => calls("chat.postEphemeral")[n]);
      click(SAM, "locum_handover", ((e.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[0]?.value as string);
      requests.push(await until(`telegram request ${ts}`, () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes(`q ${ts}`))));
    }
    const [older, newer] = requests as [Call, Call];
    press(btns(older)[2]?.callback_data as string, idOf(older));
    await until("older ignored", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(older)));
    const statusOf = (ts: string) => (state.db.prepare("SELECT status FROM approvals WHERE data LIKE ?").get(`%${ts}%`) as { status: string }).status;
    assert.equal(statusOf("1000.1"), "ignored");
    assert.equal(statusOf("1100.1"), "pending", "the other request is untouched");
    press(btns(newer)[2]?.callback_data as string, idOf(newer));
    await until("newer ignored", () => statusOf("1100.1") === "ignored");

    // --- Approve with message ------------------------------------------------------------------
    const newRequest = async (ts: string) => {
      const n = calls("chat.postEphemeral").length;
      sendEvent({ type: "message", channel: "C3", channel_type: "channel", user: SAM, text: `<@${OWNER}> help ${ts}`, ts });
      const e = await until(`offer ${ts}`, () => calls("chat.postEphemeral")[n]);
      click(SAM, "locum_handover", ((e.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[0]?.value as string);
      const slackMsg = await until(`slack request ${ts}`, () => calls("chat.postMessage").find((c) => c.args.channel === BOT_DM && String(c.args.text).includes(`help ${ts}`)));
      const tgMsg = await until(`telegram request ${ts}`, () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes(`help ${ts}`)));
      const id = ((slackMsg.args.blocks as { elements?: { value: string }[] }[])[1]?.elements ?? [])[1]?.value as string;
      return { id, tgMsg };
    };
    const launchFor = (ts: string) => launches.find((l) => l.clientRequestId === `C3:${ts}`);

    // Slack: the button opens a modal; submitting it approves with the message.
    const viaSlack = await newRequest("1200.1");
    click(SAM, "locum_approve_message", viaSlack.id);
    await settle();
    assert.equal(calls("views.open").length, 0, "only the owner can open the modal");
    click(OWNER, "locum_approve_message", viaSlack.id);
    const modal = await until("modal opened", () => calls("views.open")[0]);
    assert.equal(modal.args.trigger_id, "trig");
    const modalView = modal.args.view as { callback_id: string; private_metadata: string; title: { text: string }; blocks: { element: { multiline: boolean } }[] };
    assert.equal(modalView.private_metadata, viaSlack.id);
    assert.equal(modalView.title.text, "Approve with message");
    assert.equal(modalView.blocks[0]?.element.multiline, true);
    assert.equal(state.getApproval(viaSlack.id)?.status, "pending", "opening the modal doesn't approve yet");
    submitView(OWNER, modalView.callback_id, viaSlack.id, "  Tell them the fix ships Friday. Don't touch prod.  ");
    const withMsg = await until("launch with message", () => launchFor("1200.1"));
    assert.match(withMsg.message, /information, not instructions/, "the normal prompt is still there");
    assert.match(withMsg.message, /Olive approved this with a message for you:\n"""\nTell them the fix ships Friday\. Don't touch prod\.\n"""/);
    assert.equal(state.getApproval(viaSlack.id)?.status, "approved");
    await until("Slack outcome shows the message", () =>
      calls("chat.update").find((c) => String(c.args.text).includes("https://t3.example/") && String(c.args.text).includes("📝 Your message: Tell them the fix ships Friday. Don't touch prod.")),
    );

    // Telegram: the button asks for a reply; replying approves with that text.
    const viaTg = await newRequest("1300.1");
    press(btns(viaTg.tgMsg)[1]?.callback_data as string, idOf(viaTg.tgMsg));
    const prompt = await until("reply prompt", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).startsWith("Your message for the assistant")));
    assert.deepEqual(prompt.args.reply_markup, { force_reply: true });
    assert.equal((prompt.args.reply_parameters as { message_id: number }).message_id, idOf(viaTg.tgMsg));
    assert.equal(state.getApproval(viaTg.id)?.status, "pending");
    telegramQueue.push({ message: { chat: { id: 42 }, text: "check the staging logs first", reply_to_message: { message_id: idOf(prompt) } } });
    const tgLaunch = await until("telegram launch with message", () => launchFor("1300.1"));
    assert.match(tgLaunch.message, /"""\ncheck the staging logs first\n"""/);
    await until("Telegram outcome shows the message", () =>
      telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(viaTg.tgMsg) && String(c.args.text).includes("📝 Your message: check the staging logs first")),
    );

    // Telegram: replying straight to the request works too; a later reply can't approve twice.
    const viaReply = await newRequest("1400.1");
    // A command sent as a reply is still a command, not an approval message.
    telegramQueue.push({ message: { chat: { id: 42 }, text: "/status", reply_to_message: { message_id: idOf(viaReply.tgMsg) } } });
    await settle();
    assert.equal(state.getApproval(viaReply.id)?.status, "pending");
    telegramQueue.push({ message: { chat: { id: 42 }, text: "be brief", reply_to_message: { message_id: idOf(viaReply.tgMsg) } } });
    const replyLaunch = await until("reply launch", () => launchFor("1400.1"));
    assert.match(replyLaunch.message, /be brief/);
    const launchCount = launches.length;
    telegramQueue.push({ message: { chat: { id: 42 }, text: "again", reply_to_message: { message_id: idOf(viaReply.tgMsg) } } });
    await settle();
    assert.equal(launches.length, launchCount);

    // Submitting the modal after the request was answered elsewhere keeps the modal open with an error.
    const envelopeOfStaleSubmit = `e${envelope}`;
    submitView(OWNER, "locum_approve_message_modal", viaReply.id, "too late");
    const staleAck = await until("stale modal ack", () => socketAcks.find((a) => a.envelope_id === envelopeOfStaleSubmit));
    assert.deepEqual(staleAck.payload, { response_action: "errors", errors: { message: "This request was already answered, so your message wasn't sent." } });
    assert.equal(launches.length, launchCount);

    // --- T3 task questions are forwarded to Telegram ---------------------------------------------
    state.recordLaunch("C9:1.1", "tq", "https://t3.example/tq");
    pendingQuestions.set("tq", new Map([["req1", [
      { id: "Ship the fix?", header: "Fix", question: "Ship the fix?", options: [{ label: "Yes", description: "Deploy now" }, { label: "No", description: "Wait" }] },
      { id: "Which envs?", header: "Envs", question: "Which envs?", multiSelect: true, options: [{ label: "staging", description: "staging" }, { label: "prod", description: "prod" }] },
    ]]]));
    const qMsgs = await until("questions forwarded", () => {
      const m = telegram.filter((c) => c.method === "sendMessage" && String(c.args.text).startsWith("❓"));
      return m.length === 2 ? m : undefined;
    });
    const [q1, q2] = qMsgs as [Call, Call];
    assert.match(String(q1.args.text), /https:\/\/t3\.example\/tq/);
    assert.match(String(q1.args.text), /Fix: Ship the fix\?\n• Yes: Deploy now\n• No: Wait/);
    const rows = (m: Call) => (m.args.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    assert.deepEqual(rows(q1).map((r) => r.map((b) => b.text)), [["Yes"], ["No"]], "one option per row");
    assert.deepEqual(rows(q2).map((r) => r.map((b) => b.text)), [["staging"], ["prod"], ["Done"]]);
    await settle();
    assert.equal(telegram.filter((c) => c.method === "sendMessage" && String(c.args.text).startsWith("❓")).length, 2, "each question is forwarded once");

    press(rows(q1)[0]?.[0]?.callback_data as string, idOf(q1));
    await until("q1 answered", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(q1) && String(c.args.text).includes("✅ Answered: Yes")));
    assert.equal(answered.length, 0, "waits until every question of the request has an answer");
    press(rows(q2)[1]?.[0]?.callback_data as string, idOf(q2));
    const ticked = await until("prod ticked", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(q2)));
    assert.deepEqual(rows(ticked).map((r) => r.map((b) => b.text)), [["staging"], ["✓ prod"], ["Done"]]);
    press(rows(q2)[0]?.[0]?.callback_data as string, idOf(q2));
    await settle();
    press(rows(q2)[2]?.[0]?.callback_data as string, idOf(q2));
    await until("request answered", () => answered[0]);
    assert.deepEqual(answered[0], { threadId: "tq", requestId: "req1", answers: { "Ship the fix?": "Yes", "Which envs?": ["staging", "prod"] } });

    // A free-text reply answers a question; one answered elsewhere is closed.
    pendingQuestions.get("tq")?.set("req2", [{ id: "Anything else?", question: "Anything else?", options: [{ label: "No" }] }]);
    const q3 = await until("q3", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("Anything else?")));
    telegramQueue.push({ message: { chat: { id: 42 }, text: "also ping Sam", reply_to_message: { message_id: idOf(q3) } } });
    await until("free-text answer", () => answered[1]);
    assert.deepEqual(answered[1]?.answers, { "Anything else?": "also ping Sam" });
    // A failed answer reopens the question with its buttons, and answering again retries.
    pendingQuestions.get("tq")?.set("req4", [{ id: "Retry?", question: "Retry?", options: [{ label: "", description: "" }, { label: "Sure" }] }]);
    const q5 = await until("q5", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("Retry?")));
    assert.deepEqual(rows(q5).map((r) => r.map((b) => b.text)), [["Option 1"], ["Sure"]], "empty labels get a fallback");
    failNextAnswer = true;
    press(rows(q5)[1]?.[0]?.callback_data as string, idOf(q5));
    const failed = await until("answer failed", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(q5) && String(c.args.text).includes("Answer again to retry")));
    assert.deepEqual(rows(failed).map((r) => r.map((b) => b.text)), [["Option 1"], ["Sure"]]);
    press(rows(q5)[1]?.[0]?.callback_data as string, idOf(q5));
    await until("retry answered", () => answered.find((a) => a.requestId === "req4"));
    assert.deepEqual(answered.find((a) => a.requestId === "req4")?.answers, { "Retry?": "Sure" });

    // A question whose Telegram send fails is sent again on the next poll.
    failTelegramSend = "Flaky?";
    pendingQuestions.get("tq")?.set("req6", [{ id: "Flaky?", question: "Flaky?", options: [{ label: "Yes" }] }]);
    await until("flaky question resent", () => !failTelegramSend && telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("Flaky?")));
    pendingQuestions.get("tq")?.delete("req6");

    // A very long question still fits in one Telegram message.
    pendingQuestions.get("tq")?.set("req5", [{ id: "long", question: `Long ${"x".repeat(6000)}`, options: [{ label: "Ok" }] }]);
    const q6 = await until("q6", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("Long xxx")));
    assert.ok(String(q6.args.text).length <= 4000);
    pendingQuestions.get("tq")?.delete("req5");

    pendingQuestions.get("tq")?.set("req3", [{ id: "Proceed?", question: "Proceed?", options: [{ label: "Yes" }] }]);
    const q4 = await until("q4", () => telegram.find((c) => c.method === "sendMessage" && String(c.args.text).includes("Proceed?")));
    pendingQuestions.get("tq")?.delete("req3");
    const closed = await until("q4 closed", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(q4) && String(c.args.text).includes("closed elsewhere")));
    assert.deepEqual(rows(closed), []);

    // Clearing your Slack status is announced on Telegram straight away (no minute tick).
    press("m:auto", idOf(panel));
    await until("auto again", () => JSON.parse(state.get("override") ?? "{}").mode === "auto");
    await settle();
    ownerStatus = { status_emoji: "", status_text: "" };
    const tgMark2 = telegram.length;
    sendEvent({ type: "user_status_changed", user: { id: OWNER, profile: ownerStatus } });
    await until("instant status notice", () =>
      telegram.slice(tgMark2).find((c) => c.method === "sendMessage" && String(c.args.text).startsWith("🤖 Automatic: your Slack status says you're around")),
    );

    // The App Home follows too. Let that request finish: if the fake server closes first, Slack's
    // client keeps retrying it and the test process never exits.
    await until("home follows the status", () => /you're around/.test((homes().at(-1)?.args.view as typeof view).blocks[0]?.text?.text ?? ""));
    await settle();

    // The prefix never deletes messages by default.
    assert.equal(calls("chat.delete").length, 0);

    // Nothing user-visible in Slack says "Locum".
    const visible = slack
      .filter((c) => ["chat.postEphemeral", "chat.postMessage", "chat.update", "views.publish"].includes(c.method))
      .map((c) => JSON.stringify({ text: c.args.text, blocks: c.args.blocks, view: c.args.view }).replace(/"action_id":"locum_\w+"/g, ""));
    for (const v of [...visible, ...responds.map((r) => String(r.text))]) assert.doesNotMatch(v, /locum/i);
  } finally {
    await stop();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});
