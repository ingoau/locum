import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TEMPLATES, TEMPLATE_VARS, makeRenderer, renderString, templateVariables, validateTemplates } from "../src/templates.ts";

test("renders variables, tolerating whitespace inside braces", () => {
  assert.equal(renderString("Hi {{ name }}, {{name}}!", { name: "Sam" }), "Hi Sam, Sam!");
});

test("rendering a variable with no value throws", () => {
  assert.throws(() => renderString("Hi {{nobody}}", {}), /nobody/);
});

test("slack rendering escapes values but not the template", () => {
  const r = makeRenderer({ ...DEFAULT_TEMPLATES, approval_ignored: "<b>{{requester_name}}</b>" });
  const vars = { owner_name: "", owner_first_name: "", owner_user_id: "", return_date: "", requester_name: "a<b>&c", channel_name: "", permalink: "", message_text: "" };
  assert.equal(r("approval_ignored", vars, { slack: true }), "<b>a&lt;b&gt;&amp;c</b>");
  assert.equal(r("approval_ignored", vars), "<b>a<b>&c</b>");
});

test("validateTemplates reports unknown variables and template names", () => {
  assert.deepEqual(validateTemplates({ ephemeral_away: "{{owner_name}}" }), []);
  const problems = validateTemplates({ ephemeral_away: "{{task_link}}", nope: "x" });
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /ephemeral_away.*task_link/);
  assert.match(problems.join("\n"), /unknown template "nope"/);
});

test("every default template only uses its allowed variables", () => {
  assert.deepEqual(validateTemplates(DEFAULT_TEMPLATES), []);
  assert.deepEqual(Object.keys(DEFAULT_TEMPLATES).sort(), Object.keys(TEMPLATE_VARS).sort());
});

test("no default template mentions Locum or vendor branding", () => {
  for (const [name, t] of Object.entries(DEFAULT_TEMPLATES)) {
    assert.doesNotMatch(t, /locum|claude|anthropic/i, name);
  }
});

test("templateVariables lists names in order", () => {
  assert.deepEqual(templateVariables("{{a}} {{ b }} {{a}}"), ["a", "b", "a"]);
});
