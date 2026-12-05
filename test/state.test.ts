import assert from "node:assert/strict";
import { test } from "node:test";
import { State } from "../src/state.ts";

test("global offer limit: N per window, 0 = unlimited", () => {
  const s = new State(":memory:");
  const win = 30 * 60_000;
  for (let i = 0; i < 5; i++) assert.ok(s.takeOfferSlot(5, win, 1000 + i));
  assert.ok(!s.takeOfferSlot(5, win, 2000));
  assert.ok(s.takeOfferSlot(5, win, 1000 + win + 1)); // the first one has aged out
  for (let i = 0; i < 20; i++) assert.ok(s.takeOfferSlot(0, win, 5000));
});
