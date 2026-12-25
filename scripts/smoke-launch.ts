// Starts one tiny T3 Code thread with the configured launcher settings and sends it a follow-up, to
// check sign-in, project, runtime mode, model selection and thread reuse end to end.
// Usage: npm run smoke:launch
import { existsSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { Launcher } from "../src/launcher.ts";
import { State } from "../src/state.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const config = loadConfig();
const launcher = new Launcher(config.launcher, new State(config.statePath));
const id = `smoke:${Date.now()}`;
const ask = (n: number) =>
  launcher.launch({
    title: "Locum launcher smoke test",
    message: `This is launcher smoke test message ${n}. Don't run any tools. Reply with just: OK ${n}`,
    clientRequestId: `${id}:${n}`,
    conversation: id,
  });
const first = await ask(1);
console.log(JSON.stringify(first, null, 2));
const second = await ask(2);
if (second.threadId !== first.threadId) throw new Error(`the follow-up went to another thread: ${second.link}`);
console.log("follow-up sent to the same thread");
