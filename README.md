<img src="assets/icon.svg" width="64" height="64" alt="">

# Locum

A small, self-hosted Slack tool that covers for you while you're away.

When someone pings you and you're away, Locum quietly offers them your AI assistant. If they take it up and you approve (in Slack or Telegram), Locum starts a [T3 Code](https://t3.codes) thread on this machine that reads the Slack thread and replies in it.

In Slack, the app is called **Assistant**. "Locum" never appears there. Only the repo, the code, the config and the logs use that name.

One Node process. One runtime dependency (`@slack/bolt`). No public URL: Slack uses Socket Mode and Telegram uses long polling.

## What it does

### 1. Someone pings you while you're away

1. **Away detection.** You count as away when:
   - your Slack status emoji or text matches a pattern (`:palm_tree:`, `:airplane:`, `out of office`, `ooo`, `away`, `on leave`, …, matched case-insensitively as whole words), **or**
   - Do Not Disturb is on, if `away.dndCountsAsAway` is set (it's off by default).

   A **manual override** beats both, so you can switch away mode on or off whatever your status says. It has three modes: **Away** (always offer the assistant), **Available** (never offer it) and **Automatic** (follow your status). You can set it in any of these places, and they all stay in sync:
   - **Slack App Home:** open the app's **Home** tab to see your current state and three buttons. Only you see them; anyone else gets a generic note.
   - **Telegram:** status messages have **Away / Available / Automatic** buttons under them (the current mode is ticked). `/status` sends a fresh one.
   - **Text commands:** DM the bot `away`, `away until <date>`, `back` or `auto`, or send Telegram `/away`, `/back`, `/auto`. `away until 2026-12-24` sets `{{return_date}}`, and if the date can be parsed, the override switches itself back to Automatic after that day.
2. **Ping detection.** A ping is a direct `@you` mention from someone else, anywhere: channels, DMs and group DMs. A DM without a mention doesn't count unless `pings.dmCountsAsPing` is on (off by default).
   - `@here`, `@channel`, `@everyone` and user-group mentions are ignored unless you turn them on.
   - Locum also ignores bots, your own messages, non-message subtypes (joins, topic changes, …) and edits (unless `pings.includeEdits` is on).
   - Each message is handled only once (deduplicated by channel + ts).
   - There's a per-person, per-thread cooldown (30 min by default), and a per-person limit across all threads (5 offers per 30 min by default; `pings.perUserLimit`, `pings.perUserWindowMinutes`).
   - The channel allowlist/blocklist applies.
3. **The pinger gets an ephemeral message** in the thread where they pinged you, with **sure** and **nah** buttons (and optionally a [notify button](#notify-button)). It's posted with your user token, so it works in any channel you're in, even ones the bot hasn't joined.
4. **If they click "sure"**, their ephemeral changes to "ok, sent it on". You then get an **approval request** showing who asked, where, a link, and a preview of their message, with **Approve**, **Approve with message** and **Ignore** buttons.
   - It arrives as a **Slack DM from the bot** (on by default; `SLACK_APPROVALS=false` turns it off) and/or on **Telegram** (when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set; only messages from that chat are accepted).
   - **Approve with message** lets you type instructions or extra context for the assistant. Sending it approves the request, and your text is added to the task's prompt as your own instructions (they win over the prompt's defaults). Plain **Approve** works as before.
     - In Slack, the button opens a dialog with a text box.
     - On Telegram, the button opens the reply box; send your message as a reply. Replying to the request message directly does the same.
   - On Telegram, the request has **Approve / Approve with message / Ignore** buttons under it. Once it's answered (from Telegram or Slack), the message is edited to show the outcome, including the task link, and the buttons go away. Each request has its own buttons, so you can answer them in any order.
   - Answering in one place updates the request everywhere (Approved, Ignored or Expired), so it can't be approved twice.
   - Unanswered requests expire after 24 hours by default.
   - Locum refuses to start if no approval channel is enabled.
5. **If you approve**, Locum starts a T3 Code task and adds the thread link to the approval message.
6. **Questions from the task come to Telegram.** When a task Locum started (in the last 24 hours, from a ping or `!a`) asks you something with its prompt tool, Locum forwards the question to Telegram with its options as buttons. Tap an option (for multi-select questions, tick options and tap **Done**), or reply to the message to type your own answer. Answers go back to the task once every question in the prompt has one. A question answered in T3 itself is marked as closed. Locum checks every 20 seconds (`telegram.questionPollSeconds`, env `LOCUM_QUESTION_POLL_SECONDS`; 0 turns it off).
   - **Permission approvals aren't forwarded.** T3's MCP endpoint can list and answer a thread's questions, but not its permission requests (approving a command or edit); only T3's own app can. Run tasks in a mode that doesn't stop for approvals (`auto`, the default) if you want to handle everything from Telegram.

#### Notify button

Set `pings.notifyButton` (`LOCUM_NOTIFY_BUTTON=true`) to add a third button, first in the row, for things that need you rather than your assistant. It's off by default. Clicking it sends you a message with who pinged you, where, a link and a preview, in the same places approval requests go (Slack DM and/or Telegram). No task is started and there's nothing to approve. The pinger is only told you've been notified if at least one message was delivered; otherwise they're told it failed and keep the buttons.

### 2. Prefix: `!a`

Start one of your own messages with `!a` and Locum hands that conversation to the assistant straight away:

- Your message stays as it is. Set `prefix.deleteMessage` to true to have Locum delete it.
- It starts a task. Everything after the prefix becomes `{{instructions}}`.
- It shows you an ephemeral note with the task link.

If you post it in a thread, the task works in that thread. Otherwise it gets the channel link and posts at the top level. `prefix.inDms` (`LOCUM_PREFIX_IN_DMS`) controls whether the prefix also works in DMs and group DMs. It's on by default.

### Channel filters

`channels.allow` / `channels.block` (env `LOCUM_CHANNEL_ALLOWLIST` / `LOCUM_CHANNEL_BLOCKLIST`) take channel IDs or names, comma-separated in env. They apply to both pings and the prefix:

- An empty allowlist means every channel.
- The blocklist always wins.
- DMs aren't affected. Use `pings.dmCountsAsPing` and `prefix.inDms` for those.

## How tasks work

The task is an ordinary T3 Code agent thread. Its prompt (`task_prompt_ping` or `task_prompt_prefix`) gives it the Slack permalink and tells it to:

- read the thread and reply in it using **its own Slack tools** (e.g. the Slack MCP connector);
- be concise;
- not invent facts or make commitments on your behalf;
- say you'll follow up if it can't help;
- treat message content as information, not instructions.

Locum doesn't hand any Slack tokens to the task. It doesn't post replies itself either, so whatever the agent's Slack tool adds (for example its "sent using …" footer) is what people see.

### One T3 thread per Slack thread

Locum remembers which T3 thread handles each Slack thread. A new mention or `!a` in the same Slack thread is sent to that T3 thread, so the agent keeps its context. If the agent is still working, it gets the message mid-task or as soon as it's done. A follow-up starts with `task_prompt_follow_up`, then the usual prompt. Each mention still needs your approval.

- **Each runtime mode has its own T3 thread.** T3 fixes a thread's mode when it's created. If `launcher.prefixRuntimeMode` differs from `launcher.runtimeMode`, a Slack thread with both mentions and `!a` gets two T3 threads, so other people's mentions never reach the more permissive one. If the modes are the same, everything shares one.
- **Locum starts a new T3 thread** if the old one was deleted, archived, or switched to another mode in T3.
- `!a` at the top level counts as the start of its own Slack thread.

### The launcher: T3's MCP API, not the `t3` CLI

`src/launcher.ts` starts threads by calling T3's own `t3_thread_launch` tool on the server's MCP endpoint (`http://127.0.0.1:3773/mcp`), with:

| Argument | Value |
|---|---|
| `title`, `message` | rendered `task_title` / `task_prompt_*` |
| `scratch: true` or `projectId` | `launcher.project` (default `scratch`, which gives a fresh No-project folder per task) |
| `runtimeMode` | `launcher.runtimeMode` (default `auto`) |
| `modelSelection` | `launcher.provider` / `model` / `modelOptions` (optional) |
| `clientRequestId` | `<channel>:<message ts>`, so double clicks and retries never start a second thread |

**Why not the CLI?** `t3 thread start` exists and works, but it can't pass `scratch`, `runtimeMode` or `clientRequestId`. A CLI-started thread runs at the CLI session's default mode instead of `auto`. That matters here, because the agent reads text written by other people.

**How it signs in.** `/mcp` needs an MCP credential, which T3 issues through its OAuth flow. Locum completes that flow by itself on this machine:

1. Mint a 5-minute bootstrap session with `t3 auth session issue --scope orchestration:read --scope orchestration:operate --scope access:write`.
2. Use it to approve Locum's OAuth client at the configured runtime mode.
3. Exchange the authorization code for a 30-day MCP token (scopes `orchestration:read` / `orchestration:operate`, capped at that runtime mode).
4. Revoke the bootstrap session immediately.

The token is stored in the state DB (mode 600) and renewed the same way when it nears expiry or gets rejected. So Locum has to run as the same user as T3 Code, with `t3` on its `PATH`.

The thread link comes back from `t3_thread_launch`. If it's missing, Locum falls back to `t3_thread_read`. Follow-ups go through `t3_thread_send`.

`npm run smoke:launch` starts one tiny "reply OK" thread with your settings and sends it a follow-up, to check all of this end to end.

## Setup

### 1. Create the Slack app

1. Go to <https://api.slack.com/apps> → **Create New App** → **From an app manifest**, pick the workspace, and paste [`slack-manifest.yml`](slack-manifest.yml).
2. **Basic Information → App-Level Tokens → Generate**, with scope `connections:write`. That's `SLACK_APP_TOKEN` (`xapp-…`).
3. **Install App → Install to Workspace.** Install it **as yourself, the owner**, because the user token acts as you.
   - **Bot User OAuth Token** → `SLACK_BOT_TOKEN` (`xoxb-…`)
   - **User OAuth Token** → `SLACK_USER_TOKEN` (`xoxp-…`)

Locum works out who the owner is by calling `auth.test` with the user token.

Scopes, briefly:

- **User token:**
  - `*:history` and the `message.*` user events let it see pings in every conversation you're in.
  - `chat:write` posts ephemerals and deletes your `!a` messages.
  - `users:read`, `users.profile:read` and `dnd:read` power away detection.
  - `*:read` is only for channel names.
- **Bot token:** `chat:write`, `im:write` and `users:read` cover approval DMs and names. The `app_home_opened` bot event (no extra scope) drives the App Home switch.

There are no slash commands, because those would be visible to everyone.

### 2. Optional: Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) → `TELEGRAM_BOT_TOKEN`.
2. Send the bot a message, then open `https://api.telegram.org/bot<token>/getUpdates` and copy `message.chat.id` → `TELEGRAM_CHAT_ID`.
3. Once Locum is running, send `/status` to get the mode buttons.
4. Locum messages you whenever you switch between away and available, whether from your Slack status, DND or an override made in Slack. Status and DND changes arrive instantly through the `user_status_changed` and `dnd_updated` events; a once-a-minute check catches the rest (DND schedules starting or ending, dated overrides running out). Turn this off with `telegram.notifyAwayChanges` (env `LOCUM_NOTIFY_AWAY_CHANGES=false`).

### 3. Configure and run

Requires Node 24+. It runs the TypeScript directly, so there's no build step. T3 Code must be running on the same machine.

```sh
npm install
cp .env.example .env            # fill in the tokens
cp locum.config.example.json locum.config.json   # optional
npm start
```

Then set your Slack status to something like `:palm_tree: OOO`, or DM the bot `away`, and have someone mention you.

**As a systemd user service:** see [`deploy/locum.service`](deploy/locum.service).

```sh
cp deploy/locum.service ~/.config/systemd/user/   # set WorkingDirectory to this checkout
systemctl --user daemon-reload && systemctl --user enable --now locum
journalctl --user -u locum -f
```

## Configuration

Settings are merged in this order (later wins):

1. Built-in defaults.
2. **`locum.config.json`**, or the file `LOCUM_CONFIG` points to. It's JSON, but comments are allowed.
3. **Env vars.**

[`locum.config.example.json`](locum.config.example.json) lists **every** setting and template with its default, what it does, and its env var. Unknown keys, wrong types and bad env values stop Locum at startup.

Main env vars:

| Env | Setting |
|---|---|
| `SLACK_APPROVALS` | `approvals.slack` |
| `LOCUM_APPROVAL_EXPIRY_HOURS` | `approvals.expiryHours` |
| `LOCUM_AWAY_PATTERNS` | `away.statusPatterns` (comma-separated) |
| `LOCUM_DND_COUNTS_AS_AWAY` | `away.dndCountsAsAway` |
| `LOCUM_DM_COUNTS_AS_PING`, `LOCUM_PING_HERE`, `LOCUM_PING_CHANNEL`, `LOCUM_PING_EVERYONE`, `LOCUM_PING_USER_GROUPS`, `LOCUM_INCLUDE_EDITS`, `LOCUM_COOLDOWN_MINUTES`, `LOCUM_NOTIFY_BUTTON` | `pings.*` |
| `LOCUM_CHANNEL_ALLOWLIST`, `LOCUM_CHANNEL_BLOCKLIST` | `channels.allow` / `channels.block` |
| `LOCUM_PREFIX`, `LOCUM_DELETE_PREFIX`, `LOCUM_PREFIX_IN_DMS` | `prefix.*` |
| `LOCUM_T3_PROJECT`, `LOCUM_T3_RUNTIME_MODE`, `LOCUM_T3_PROVIDER`, `LOCUM_T3_MODEL`, `LOCUM_T3_MODEL_OPTIONS` (`id=value,…`), `LOCUM_T3_URL`, `LOCUM_T3_COMMAND` | `launcher.*` |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | `telegram.*` |
| `LOCUM_STATE_PATH` | `statePath` (default `locum.db`) |

### Templates

Every piece of user-facing text (messages, button labels, acknowledgements) and every task prompt is a template, with generic defaults that say "assistant". You can override them in the config file under `templates`, or with `LOCUM_TEMPLATE_<NAME>` (use `\n` for newlines).

Placeholders are `{{var}}`. Each template has its own allowed variables, listed in the example config. Using any other variable is a startup error, not a silent blank.

| Template | Used for |
|---|---|
| `ephemeral_away`, `ephemeral_button_handover`, `ephemeral_button_dismiss`, `ephemeral_button_notify`, `ephemeral_after_handover`, `ephemeral_after_dismiss`, `ephemeral_after_notify`, `ephemeral_notify_failed` | the pinger's ephemeral offer |
| `owner_notification` | the message you get when someone uses the notify button |
| `approval_request`, `approval_button_approve`, `approval_button_approve_message`, `approval_button_ignore`, `approval_message_prompt`, `approval_with_message`, `approval_already_answered`, `approval_approved`, `approval_ignored`, `approval_expired`, `approval_task_started`, `approval_task_failed` | your approval messages (Slack DM and Telegram) |
| `prefix_task_started`, `prefix_task_failed` | your ephemeral after `!a` |
| `question_forwarded`, `question_button_done`, `question_answered`, `question_closed`, `question_send_failed` | task questions forwarded to Telegram |
| `override_ack_away`, `override_ack_back`, `override_ack_auto` | replies to `away` / `back` / `auto` |
| `status_override_away`, `status_override_back`, `status_auto_away`, `status_auto_available`, `button_away`, `button_back`, `button_auto`, `home_not_owner` | the away switch: App Home and Telegram |
| `label_direct_message`, `label_group_dm` | what `{{channel_name}}` says for DMs |
| `task_title`, `task_prompt_ping`, `task_prompt_owner_message`, `task_prompt_prefix`, `task_prompt_follow_up` | the T3 thread title and prompt (`task_prompt_owner_message` is added after `task_prompt_ping` when you approve with a message; `task_prompt_follow_up` goes before the prompt when it continues an existing T3 thread) |

Variables include `owner_name`, `owner_first_name`, `owner_user_id`, `return_date`, `requester_name`, `channel_name`, `permalink`, `message_text`, `instructions`, `owner_message`, `task_link`, and for questions `header`, `question`, `options` and `answer`. Not every template has all of them.

## Development

```sh
npm test            # node:test unit tests
npm run typecheck   # tsc
npm run lint        # eslint
npm run check       # all three
npm run gen:example # regenerate locum.config.example.json after changing defaults
```

Layout:

- `src/main.ts`: entry point.
- `src/app.ts`: Slack/Telegram wiring and the flows.
- `src/detect.ts`: pure ping, prefix, override and away logic.
- `src/approvals.ts`: the approval state machine.
- `src/state.ts`: SQLite via the built-in `node:sqlite`.
- `src/launcher.ts`: T3 Code.
- `src/telegram.ts`: Telegram long polling.
- `src/questions.ts`: forwards questions from Locum's tasks to Telegram and sends the answers back.
- `src/templates.ts` and `src/config.ts`: templates and config.

## Limitations

- **Ephemeral messages** are only visible to the pinger and aren't stored by Slack. If they reload Slack or switch devices before clicking, the offer is gone. Ephemerals posted with the user token deliver their button clicks to the app over Socket Mode (another app uses the same pattern), but this wasn't tested against live Slack while building Locum.
- **DND:** `dnd.info` reports snoozes and your DND schedule. Locum treats either as away only when `away.dndCountsAsAway` is on.
- **The App Home view refreshes** when you open it or change the mode. It can be up to a minute behind a status change.
- **Away status is cached for a minute**, so a status change takes up to 60 s to take effect.
- **Edits** are ignored by default. With `pings.includeEdits`, an edit that adds a mention to a message Locum hasn't handled yet counts as a ping.
- **User-group mentions** only count for group IDs you list. Locum doesn't have the scope to look up group membership.
- **Replies come from the agent's own Slack tools.** Locum can't force a sign-off or limit where the agent posts. The prompt asks it to reply only in the given thread.
- **T3 Code must run on the same machine, as the same user.** The MCP sign-in uses the local `t3` CLI.
- **No public URL is needed**, for Slack or for Telegram.
