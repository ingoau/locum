// Starts one tiny T3 Code thread with the configured launcher settings, to check sign-in,
// project, runtime mode and model selection end to end. Usage: npm run smoke:launch
import { existsSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { Launcher } from "../src/launcher.ts";
import { State } from "../src/state.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const config = loadConfig();
const launcher = new Launcher(config.launcher, new State(config.statePath));
const result = await launcher.launch({
  title: "Locum launcher smoke test",
  message: "This is a launcher smoke test. Don't run any tools. Reply with just: OK",
  clientRequestId: `smoke:${Date.now()}`,
});
console.log(JSON.stringify(result, null, 2));
