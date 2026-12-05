import { test } from "node:test";
import assert from "node:assert/strict";
import { Approvals } from "../src/approvals.ts";
import { State, type PingInfo } from "../src/state.ts";

const HOUR = 3600_000;
const ping: PingInfo = {
  channel: "C1", ts: "1.1", threadTs: "1.1", requesterId: "U1", requesterName: "Sam",
  channelName: "#general", permalink: "https://x.slack.com/archives/C1/p11", messageText: "hi",
};
const setup = () => {
  const state = new State(":memory:");
  return { state, approvals: new Approvals(state, 24 * HOUR) };
};

test("a new approval is pending", () => {
  const { approvals } = setup();
  const a = approvals.create(ping, 0);
  assert.equal(a.status, "pending");
  assert.deepEqual(a.ping, ping);
});

test("approve once; later answers from any channel are rejected", () => {
  const { approvals } = setup();
  const a = approvals.create(ping, 0);
  const first = approvals.resolve(a.id, "approved", HOUR);
  assert.ok(first.ok);
  assert.equal(first.approval.status, "approved");
  const again = approvals.resolve(a.id, "approved", HOUR);
  assert.deepEqual([again.ok, !again.ok && again.reason], [false, "already_resolved"]);
  const ignore = approvals.resolve(a.id, "ignored", HOUR);
  assert.equal(!ignore.ok && ignore.reason, "already_resolved");
});

test("ignore is final too", () => {
  const { approvals } = setup();
  const a = approvals.create(ping, 0);
  assert.ok(approvals.resolve(a.id, "ignored", 1).ok);
  assert.equal(approvals.resolve(a.id, "approved", 2).ok, false);
});

test("answering after expiry expires the request instead", () => {
  const { approvals, state } = setup();
  const a = approvals.create(ping, 0);
  const r = approvals.resolve(a.id, "approved", 24 * HOUR);
  assert.equal(!r.ok && r.reason, "expired");
  assert.equal(state.getApproval(a.id)?.status, "expired");
});

test("expireDue expires only overdue pending requests, once", () => {
  const { approvals } = setup();
  const old = approvals.create(ping, 0);
  const fresh = approvals.create(ping, 20 * HOUR);
  const done = approvals.create(ping, 0);
  approvals.resolve(done.id, "ignored", 1);
  assert.deepEqual(approvals.expireDue(25 * HOUR).map((a) => a.id), [old.id]);
  assert.deepEqual(approvals.expireDue(25 * HOUR), []);
  assert.equal(approvals.resolve(fresh.id, "approved", 25 * HOUR).ok, true);
});

test("unknown ids", () => {
  const { approvals } = setup();
  const r = approvals.resolve("nope", "approved");
  assert.equal(!r.ok && r.reason, "not_found");
});

test("state: pings answer once, dedupe and cooldowns", () => {
  const state = new State(":memory:");
  const id = state.createPing(ping);
  assert.deepEqual(state.answerPing(id, "handed"), ping);
  assert.equal(state.answerPing(id, "dismissed"), undefined);
  assert.equal(state.markSeen("C1:1"), true);
  assert.equal(state.markSeen("C1:1"), false);
  assert.equal(state.takeCooldown("k", 1000, 0), true);
  assert.equal(state.takeCooldown("k", 1000, 500), false);
  assert.equal(state.takeCooldown("k", 1000, 1500), true);
});
