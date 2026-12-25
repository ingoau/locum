import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ConfigError, DEFAULT_CONFIG, loadConfig, stripJsonComments } from "../src/config.ts";

const load = (fileText?: string, env: Record<string, string> = {}) => loadConfig({ fileText, env });

test("defaults load with no file and no env", () => {
  assert.deepEqual(load(), DEFAULT_CONFIG);
});

test("file overrides defaults, env overrides file", () => {
  const file = JSON.stringify({ prefix: { trigger: "!file" }, pings: { cooldownMinutes: 5 }, templates: { approval_ignored: "file" } });
  const c1 = load(file);
  assert.equal(c1.prefix.trigger, "!file");
  assert.equal(c1.prefix.deleteMessage, false);
  assert.equal(c1.pings.cooldownMinutes, 5);
  assert.equal(c1.templates.approval_ignored, "file");

  const c2 = load(file, { LOCUM_PREFIX: "!env", LOCUM_COOLDOWN_MINUTES: "7", LOCUM_TEMPLATE_APPROVAL_IGNORED: "env\\nline" });
  assert.equal(c2.prefix.trigger, "!env");
  assert.equal(c2.pings.cooldownMinutes, 7);
  assert.equal(c2.templates.approval_ignored, "env\nline");
});

test("env parses booleans, lists and key=value maps", () => {
  const c = load(undefined, {
    SLACK_APPROVALS: "true",
    LOCUM_DND_COUNTS_AS_AWAY: "yes",
    LOCUM_NOTIFY_BUTTON: "true",
    LOCUM_CHANNEL_BLOCKLIST: "#random, C123",
    LOCUM_T3_MODEL: "m",
    LOCUM_T3_PROVIDER: "p",
    LOCUM_T3_MODEL_OPTIONS: "effort=high,fast=true",
    LOCUM_T3_RUNTIME_MODE: "full-access",
  });
  assert.equal(c.away.dndCountsAsAway, true);
  assert.equal(c.pings.notifyButton, true);
  assert.deepEqual(c.channels.block, ["#random", "C123"]);
  assert.deepEqual(c.launcher.modelOptions, { effort: "high", fast: "true" });
  assert.equal(c.launcher.runtimeMode, "full-access");
});

test("unknown settings, wrong types and bad env values are errors", () => {
  assert.throws(() => load(JSON.stringify({ prefx: {} })), /prefx: unknown setting/);
  assert.throws(() => load(JSON.stringify({ pings: { cooldownMinutes: "5" } })), /expected number/);
  assert.throws(() => load(undefined, { LOCUM_DELETE_PREFIX: "maybe" }), /LOCUM_DELETE_PREFIX/);
  assert.throws(() => load(undefined, { LOCUM_TEMPLATE_NOPE: "x" }), /unknown template "nope"/);
  assert.throws(() => load(undefined, { LOCUM_T3_RUNTIME_MODE: "yolo" }), /runtimeMode/);
});

test("unknown template variables are a startup error", () => {
  assert.throws(() => load(undefined, { LOCUM_TEMPLATE_EPHEMERAL_AWAY: "{{task_link}}" }), ConfigError);
  assert.throws(() => load(JSON.stringify({ templates: { approval_request: "{{whoever}}" } })), /whoever/);
});

test("at least one approval channel is required", () => {
  assert.throws(() => load(undefined, { SLACK_APPROVALS: "false" }), /no approval channel/);
  const c = load(undefined, { SLACK_APPROVALS: "false", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" });
  assert.equal(c.approvals.slack, false);
  assert.throws(() => load(undefined, { TELEGRAM_BOT_TOKEN: "t" }), /both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
});

test("comments are stripped outside strings only", () => {
  const text = `{
    // line comment
    "a": "http://x // not a comment", /* block */ "b": "/* nor this */"
  }`;
  assert.deepEqual(JSON.parse(stripJsonComments(text)), { a: "http://x // not a comment", b: "/* nor this */" });
});

test("the example config parses and matches the defaults exactly", () => {
  const example = readFileSync(new URL("../locum.config.example.json", import.meta.url), "utf8");
  assert.deepEqual(load(example), DEFAULT_CONFIG);
});
