// Optional Telegram approvals over long polling (no public URL needed).
// Only callbacks and commands from the configured chat ID are accepted.

import { log } from "./log.ts";

export interface TelegramButton {
  text: string;
  data: string;
}

export interface TelegramHandlers {
  /** A button press. Returns the toast text to show, if any. */
  onCallback(data: string): Promise<string | undefined>;
  /** A text message (e.g. `/away`). Returns a reply to send, if any. */
  onText(text: string): Promise<string | undefined>;
}

interface Update {
  update_id: number;
  message?: { chat: { id: number }; text?: string };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
}

export class Telegram {
  private readonly token: string;
  private readonly chatId: string;
  private readonly apiUrl: string;
  private stopped = false;
  private abort?: AbortController;

  constructor(token: string, chatId: string, apiUrl = "https://api.telegram.org") {
    this.token = token;
    this.chatId = chatId;
    this.apiUrl = apiUrl;
  }

  private async api<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.apiUrl}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const json = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!json.ok) throw new Error(`Telegram ${method}: ${json.description ?? res.status}`);
    return json.result;
  }

  private keyboard(buttons: TelegramButton[]) {
    return buttons.length ? { inline_keyboard: [buttons.map((b) => ({ text: b.text, callback_data: b.data }))] } : undefined;
  }

  async send(text: string, buttons: TelegramButton[] = []): Promise<number> {
    const msg = await this.api<{ message_id: number }>("sendMessage", {
      chat_id: this.chatId,
      text,
      link_preview_options: { is_disabled: true },
      reply_markup: this.keyboard(buttons),
    });
    return msg.message_id;
  }

  async edit(messageId: number, text: string, buttons: TelegramButton[] = []): Promise<void> {
    try {
      await this.api("editMessageText", {
        chat_id: this.chatId,
        message_id: messageId,
        text,
        link_preview_options: { is_disabled: true },
        reply_markup: this.keyboard(buttons) ?? { inline_keyboard: [] },
      });
    } catch (e) {
      if (!String(e).includes("message is not modified")) throw e;
    }
  }

  /** Long-polls until stop() is called. */
  async run(handlers: TelegramHandlers): Promise<void> {
    let offset = 0;
    while (!this.stopped) {
      try {
        this.abort = new AbortController();
        const updates = await this.api<Update[]>(
          "getUpdates",
          { offset, timeout: 50, allowed_updates: ["message", "callback_query"] },
          AbortSignal.any([this.abort.signal, AbortSignal.timeout(65_000)]),
        );
        for (const u of updates) {
          offset = u.update_id + 1;
          await this.handle(u, handlers).catch((e: unknown) => log.error("telegram update failed", { error: String(e) }));
        }
      } catch (e) {
        if (this.stopped) break;
        log.warn("telegram polling error; retrying", { error: String(e) });
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  private async handle(u: Update, handlers: TelegramHandlers): Promise<void> {
    const cb = u.callback_query;
    if (cb) {
      if (String(cb.message?.chat.id) !== this.chatId) {
        await this.api("answerCallbackQuery", { callback_query_id: cb.id });
        return;
      }
      const toast = await handlers.onCallback(cb.data ?? "");
      await this.api("answerCallbackQuery", { callback_query_id: cb.id, ...(toast ? { text: toast } : {}) });
      return;
    }
    const m = u.message;
    if (m?.text && String(m.chat.id) === this.chatId) {
      const reply = await handlers.onText(m.text);
      if (reply) await this.send(reply);
    }
  }

  stop(): void {
    this.stopped = true;
    this.abort?.abort();
  }
}
