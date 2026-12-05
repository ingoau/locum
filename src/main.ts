import { existsSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { startLocum } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { Launcher } from "./launcher.ts";
import { log } from "./log.ts";
import { State } from "./state.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

// Node races IPv6/IPv4 with a 250 ms budget per address. On hosts with slow IPv4 routes and no
// IPv6 (e.g. to api.telegram.org) every attempt then fails, so give each address longer.
setDefaultAutoSelectFamilyAttemptTimeout(2000);

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new ConfigError(`${name} is not set (see .env.example)`);
  return v;
}

try {
  const config = loadConfig();
  const secrets = {
    appToken: required("SLACK_APP_TOKEN"),
    botToken: required("SLACK_BOT_TOKEN"),
    userToken: required("SLACK_USER_TOKEN"),
  };
  const state = new State(config.statePath);
  const launcher = new Launcher(config.launcher, state);
  const stop = await startLocum(config, secrets, state, launcher);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      log.info(`received ${signal}, stopping`);
      void stop().finally(() => process.exit(0));
    });
  }
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    process.exit(2);
  }
  throw e;
}
