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
import type { LaunchRequest } from "../src/launcher.ts";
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

async function until<T>(what: string, fn: () => T | undefined | false, ms = 5000): Promise<T> {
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
      telegram.push({ method, token: "", args });
      return reply({ ok: true, result: method === "sendMessage" ? { message_id: nextMessageId++ } : true });
    }
    const method = url.replace(/^\/api\//, "").split("?")[0] as string;
    const args = parseArgs(body, req.headers["content-type"]);
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "") || String(args.token ?? "");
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
  wss.on("connection", (ws) => {
    socket = ws;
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

  const launches: LaunchRequest[] = [];
  const launcher = {
    async launch(req: LaunchRequest) {
      launches.push(req);
      return { threadId: `t${launches.length}`, link: `https://t3.example/t${launches.length}` };
    },
  };

  const config = loadConfig({ fileText: "{}", env: { TELEGRAM_BOT_TOKEN: "tg-token", TELEGRAM_CHAT_ID: "42", LOCUM_STATE_PATH: ":memory:", LOCUM_DM_COUNTS_AS_PING: "true", LOCUM_PER_USER_LIMIT: "0", LOCUM_T3_PREFIX_RUNTIME_MODE: "full-access" } });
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
    assert.deepEqual(keyLabels(tgSend), ["Approve", "Ignore"], "inline Approve / Ignore buttons on the request");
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
    assert.match(launches[0]?.message ?? "", /https:\/\/team\.slack\.com\/archives\/C1\/p1002/);
    assert.match(launches[0]?.message ?? "", /information, not instructions/);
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

    // --- Flow 2: owner prefix in a thread ----------------------------------------------------
    sendEvent({ type: "message", channel: "C1", channel_type: "channel", user: OWNER, text: "!a summarise the decision", ts: "500.2", thread_ts: "500.1" });
    await until("prefix launch", () => launches[1]);
    assert.equal(launches[1]?.clientRequestId, "C1:500.2");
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
    press(btns(older)[1]?.callback_data as string, idOf(older));
    await until("older ignored", () => telegram.find((c) => c.method === "editMessageText" && c.args.message_id === idOf(older)));
    const statusOf = (ts: string) => (state.db.prepare("SELECT status FROM approvals WHERE data LIKE ?").get(`%${ts}%`) as { status: string }).status;
    assert.equal(statusOf("1000.1"), "ignored");
    assert.equal(statusOf("1100.1"), "pending", "the other request is untouched");
    press(btns(newer)[1]?.callback_data as string, idOf(newer));
    await until("newer ignored", () => statusOf("1100.1") === "ignored");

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
