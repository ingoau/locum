import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type RuntimeMode } from "../src/config.ts";
import { Launcher, ToolError, type LaunchRequest } from "../src/launcher.ts";
import { State } from "../src/state.ts";

interface FakeThread {
  runtimeMode: string;
  archived: boolean;
}

/** A launcher whose T3 is an in-memory fake. */
function setup() {
  const state = new State(":memory:");
  const launcher = new Launcher({ ...DEFAULT_CONFIG.launcher, url: "http://t3.invalid" }, state);
  const threads = new Map<string, FakeThread>();
  const launched: Record<string, unknown>[] = [];
  const sent: Record<string, unknown>[] = [];
  const fake: { failSend?: Error } = {};
  launcher.callTool = async (name, args) => {
    await new Promise((r) => setTimeout(r, 1));
    if (name === "t3_thread_launch") {
      launched.push(args);
      const threadId = `t${launched.length}`;
      threads.set(threadId, { runtimeMode: args.runtimeMode as string, archived: false });
      return { threadId, link: `https://t3.example/${threadId}` };
    }
    const thread = threads.get(args.threadId as string);
    if (!thread) throw new ToolError("thread_not_found");
    if (name === "t3_thread_read") return { thread };
    assert.equal(name, "t3_thread_send");
    if (fake.failSend) throw fake.failSend;
    sent.push(args);
    return {};
  };
  let n = 0;
  const ask = (conversation: string | undefined, runtimeMode?: RuntimeMode, over: Partial<LaunchRequest> = {}) =>
    launcher.launch({ title: "T", message: `m${++n}`, clientRequestId: `r${n}`, conversation, runtimeMode, followUpNote: "again", ...over });
  return { state, launcher, threads, launched, sent, fake, ask };
}

test("requests in the same Slack thread continue the same T3 thread", async () => {
  const { ask, launched, sent, state } = setup();
  const first = await ask("C1:1.1");
  const second = await ask("C1:1.1");
  assert.deepEqual(second, first);
  assert.equal(launched.length, 1);
  assert.equal(launched[0]?.message, "m1", "the first message has no follow-up note");
  assert.deepEqual(sent, [{ threadId: "t1", message: "again\n\nm2", mode: "auto", clientRequestId: "r2" }]);
  // Still one thread to watch for questions, and it survives a restart (it's in the state DB).
  assert.deepEqual(state.launchesSince(0), [first]);
  assert.deepEqual(state.getConversation("C1:1.1:auto"), first);
});

test("other Slack threads, and requests without one, get their own T3 thread", async () => {
  const { ask, launched, sent } = setup();
  await ask("C1:1.1");
  await ask("C1:2.2");
  await ask(undefined);
  await ask(undefined);
  assert.equal(launched.length, 4);
  assert.equal(sent.length, 0);
});

test("each runtime mode has its own T3 thread", async () => {
  const { ask, launched, sent } = setup();
  const prefix = await ask("C1:1.1", "full-access");
  const ping = await ask("C1:1.1");
  assert.notEqual(ping.threadId, prefix.threadId, "a mention never reaches the full-access thread");
  assert.deepEqual(launched.map((l) => l.runtimeMode), ["full-access", "auto"]);
  assert.equal((await ask("C1:1.1", "full-access")).threadId, prefix.threadId);
  assert.equal((await ask("C1:1.1", "auto")).threadId, ping.threadId, "the default mode, spelled out, is the same mode");
  assert.equal(sent.length, 2);
});

test("a thread that was deleted, archived or switched to another mode is replaced", async () => {
  const { ask, threads, launched, sent } = setup();
  const breakIt: ((id: string) => void)[] = [
    (id) => threads.delete(id),
    (id) => threads.set(id, { runtimeMode: "auto", archived: true }),
    (id) => threads.set(id, { runtimeMode: "full-access", archived: false }),
  ];
  let current = await ask("C1:1.1");
  for (const [i, f] of breakIt.entries()) {
    f(current.threadId);
    const next = await ask("C1:1.1");
    assert.notEqual(next.threadId, current.threadId);
    assert.equal(launched.length, i + 2);
    assert.doesNotMatch(launched.at(-1)?.message as string, /again/);
    current = next;
  }
  assert.equal(sent.length, 0);
  assert.equal((await ask("C1:1.1")).threadId, current.threadId, "the replacement is used from then on");
});

test("a refused send starts a new thread; an unreachable T3 is an error", async () => {
  const { ask, fake, launched } = setup();
  const first = await ask("C1:1.1");
  fake.failSend = new TypeError("fetch failed");
  await assert.rejects(ask("C1:1.1"), /fetch failed/);
  assert.equal(launched.length, 1, "the message may have arrived, so it isn't sent to a second thread");
  fake.failSend = undefined;
  assert.equal((await ask("C1:1.1")).threadId, first.threadId, "one failure doesn't block or lose the thread");
  fake.failSend = new ToolError("no");
  assert.notEqual((await ask("C1:1.1")).threadId, first.threadId);
});

test("requests that arrive together share one thread, and repeats do nothing", async () => {
  const { ask, launched, sent } = setup();
  const results = await Promise.all([ask("C1:1.1"), ask("C1:1.1"), ask("C1:1.1")]);
  assert.deepEqual(new Set(results.map((r) => r.threadId)), new Set(["t1"]));
  assert.deepEqual([launched.length, sent.map((s) => s.clientRequestId)], [1, ["r2", "r3"]]);
  await Promise.all([ask("C1:1.1", undefined, { clientRequestId: "same" }), ask("C1:1.1", undefined, { clientRequestId: "same" })]);
  await ask("C1:1.1", undefined, { clientRequestId: "same" });
  assert.equal(sent.length, 3);
});
