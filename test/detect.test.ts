import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../src/config.ts";
import {
  channelAllowed,
  isAway,
  isPing,
  mentionsUser,
  normalizeMessage,
  overrideExpired,
  parseOverride,
  parsePrefix,
  plainSlackText,
  statusLooksAway,
  threadRoot,
  type SlackMessage,
} from "../src/detect.ts";

const OWNER = "UOWNER1";
const pings = DEFAULT_CONFIG.pings;
const ctx = { ownerId: OWNER, botDmChannel: "DBOT", pings };
const msg = (over: Partial<SlackMessage>): SlackMessage => ({ channel: "C1", channel_type: "channel", user: "UOTHER", ts: "1.1", text: "", ...over });

test("mentionsUser matches plain and labelled mentions only for that user", () => {
  assert.ok(mentionsUser(`hey <@${OWNER}>`, OWNER));
  assert.ok(mentionsUser(`hey <@${OWNER}|ingo>`, OWNER));
  assert.ok(!mentionsUser(`hey <@${OWNER}2>`, OWNER));
  assert.ok(!mentionsUser("hey @UOWNER1", OWNER));
});

test("isPing: mention from someone else", () => {
  assert.ok(isPing(msg({ text: `<@${OWNER}> ping` }), ctx));
});

test("isPing: ignores the owner, bots, and the bot DM", () => {
  assert.ok(!isPing(msg({ user: OWNER, text: `<@${OWNER}>` }), ctx));
  assert.ok(!isPing(msg({ bot_id: "B1", text: `<@${OWNER}>` }), ctx));
  assert.ok(!isPing(msg({ user: undefined, text: `<@${OWNER}>` }), ctx));
  assert.ok(!isPing(msg({ channel: "DBOT", channel_type: "im", text: `<@${OWNER}>` }), ctx));
});

test("isPing: DMs and group DMs are off by default, even with a mention", () => {
  const dm = msg({ channel: "D9", channel_type: "im", text: "hello" });
  const mentionDm = msg({ channel: "D9", channel_type: "im", text: `<@${OWNER}> hi` });
  const mentionGdm = msg({ channel: "G9", channel_type: "mpim", text: `<@${OWNER}> hi` });
  assert.ok(!isPing(dm, ctx) && !isPing(mentionDm, ctx) && !isPing(mentionGdm, ctx));
  const inDms = { ...ctx, pings: { ...pings, inDms: true } };
  assert.ok(isPing(mentionDm, inDms) && isPing(mentionGdm, inDms));
  assert.ok(!isPing(dm, inDms));
  assert.ok(isPing(dm, { ...ctx, pings: { ...pings, inDms: true, dmCountsAsPing: true } }));
  assert.ok(!isPing(msg({ channel: "G9", channel_type: "mpim", text: "hello" }), inDms));
});

test("isPing: @here/@channel/@everyone and groups are opt-in", () => {
  for (const [flag, text] of [["here", "<!here>"], ["channel", "<!channel>"], ["everyone", "<!everyone>"]] as const) {
    assert.ok(!isPing(msg({ text }), ctx), text);
    assert.ok(isPing(msg({ text }), { ...ctx, pings: { ...pings, [flag]: true } }), text);
  }
  const group = msg({ text: "<!subteam^S123|@devs> hi" });
  assert.ok(!isPing(group, ctx));
  assert.ok(isPing(group, { ...ctx, pings: { ...pings, userGroups: ["S123"] } }));
  assert.ok(!isPing(group, { ...ctx, pings: { ...pings, userGroups: ["S999"] } }));
});

test("normalizeMessage keeps normal subtypes and drops the rest", () => {
  assert.ok(normalizeMessage({ channel: "C", ts: "1", text: "x" }, false));
  assert.ok(normalizeMessage({ channel: "C", ts: "1", subtype: "thread_broadcast" }, false));
  assert.equal(normalizeMessage({ channel: "C", ts: "1", subtype: "channel_join" }, false), null);
  assert.equal(normalizeMessage({ channel: "C", ts: "1", subtype: "message_deleted" }, false), null);
});

test("normalizeMessage ignores edits unless enabled, then unwraps them", () => {
  const edit = { channel: "C", channel_type: "channel", ts: "2", subtype: "message_changed", message: { user: "U", text: "new", ts: "1" } };
  assert.equal(normalizeMessage(edit, false), null);
  const m = normalizeMessage(edit, true);
  assert.equal(m?.text, "new");
  assert.equal(m?.ts, "1");
  assert.equal(m?.channel, "C");
});

test("threadRoot is the thread, or the message itself", () => {
  assert.equal(threadRoot({ ts: "2", thread_ts: "1" }), "1");
  assert.equal(threadRoot({ ts: "2" }), "2");
});

test("parsePrefix", () => {
  assert.equal(parsePrefix("!a do the thing", "!a"), "do the thing");
  assert.equal(parsePrefix("  !a\n multi\nline ", "!a"), "multi\nline");
  assert.equal(parsePrefix("!a", "!a"), "");
  assert.equal(parsePrefix("!abc", "!a"), null);
  assert.equal(parsePrefix("say !a", "!a"), null);
  assert.equal(parsePrefix(">> help", ">>"), "help");
});

test("parseOverride", () => {
  assert.deepEqual(parseOverride("away"), { mode: "away" });
  assert.deepEqual(parseOverride("Away until 2026-12-24"), { mode: "away", returnDate: "2026-12-24" });
  assert.deepEqual(parseOverride("/back"), { mode: "back" });
  assert.deepEqual(parseOverride("/auto@MyBot"), { mode: "auto" });
  assert.equal(parseOverride("back later"), null);
  assert.equal(parseOverride("away from keyboard"), null);
  assert.equal(parseOverride("hello"), null);
});

test("statusLooksAway matches emoji and whole words, case-insensitively", () => {
  const p = DEFAULT_CONFIG.away.statusPatterns;
  assert.ok(statusLooksAway(":palm_tree:", "", p));
  assert.ok(statusLooksAway("", "OOO until Monday", p));
  assert.ok(statusLooksAway("", "Out of Office", p));
  assert.ok(!statusLooksAway(":coffee:", "In the zoo", p));
  assert.ok(!statusLooksAway("", "faraway thoughts", p));
});

test("isAway: override beats status; dated override expires", () => {
  const now = new Date("2026-12-10T12:00:00");
  const base = { statusAway: false, dndActive: false, dndCountsAsAway: false, now };
  assert.ok(isAway({ ...base, override: "away" }));
  assert.ok(!isAway({ ...base, override: "back", statusAway: true }));
  assert.ok(isAway({ ...base, override: "auto", statusAway: true }));
  assert.ok(!isAway({ ...base, override: "auto", dndActive: true }));
  assert.ok(isAway({ ...base, override: "auto", dndActive: true, dndCountsAsAway: true }));
  assert.ok(!isAway({ ...base, override: "away", returnDate: "2026-12-09" }));
  assert.ok(isAway({ ...base, override: "away", returnDate: "2026-12-10" }));
  assert.ok(!overrideExpired("next week", now));
});

test("channelAllowed", () => {
  const none = { allow: [], block: [] };
  assert.ok(channelAllowed("C1", "general", none));
  assert.ok(channelAllowed("C1", "general", { allow: ["#general"], block: [] }));
  assert.ok(channelAllowed("C1", "general", { allow: ["c1"], block: [] }));
  assert.ok(!channelAllowed("C2", "random", { allow: ["general"], block: [] }));
  assert.ok(!channelAllowed("C1", "general", { allow: ["general"], block: ["C1"] }));
  assert.ok(!channelAllowed("C1", undefined, { allow: [], block: ["c1"] }));
});

test("plainSlackText makes markup readable", () => {
  assert.equal(
    plainSlackText("<@U1> see <#C2|general> <https://x.y|link> <!here> a &lt;b&gt; &amp;", { U1: "Sam" }),
    "@Sam see #general link (https://x.y) @here a <b> &",
  );
});
