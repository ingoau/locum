// Optional Telegram approvals over long polling (no public URL needed).
// Uses Telegram's reply keyboard (the buttons that replace the phone keyboard): pressing a button
// just sends its label as a message. Only messages from the configured chat ID are accepted.

import { log } from "./log.ts";

export interface TelegramHandlers {
  /** A text message from the owner's chat: a command or a keyboard button label. */
  onText(text: string): Promise<void>;
}

export interface SendOptions {
  /** Reply-keyboard button labels to show from now on (one row). */
  keyboard?: string[];
  /** Quote this earlier message. */
  replyTo?: number;
}

interface Update {
  update_id: number;
  message?: { chat: { id: number }; text?: string };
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

  async send(text: string, opts: SendOptions = {}): Promise<number> {
    const msg = await this.api<{ message_id: number }>("sendMessage", {
      chat_id: this.chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
      ...(opts.keyboard?.length
        ? {
            reply_markup: {
              keyboard: [opts.keyboard.map((text) => ({ text }))],
              resize_keyboard: true,
              is_persistent: true,
            },
          }
        : {}),
    });
    return msg.message_id;
  }

  /** Long-polls until stop() is called. */
  async run(handlers: TelegramHandlers): Promise<void> {
    let offset = 0;
    while (!this.stopped) {
      try {
        this.abort = new AbortController();
        const updates = await this.api<Update[]>(
          "getUpdates",
          { offset, timeout: 50, allowed_updates: ["message"] },
          AbortSignal.any([this.abort.signal, AbortSignal.timeout(65_000)]),
        );
        for (const u of updates) {
          offset = u.update_id + 1;
          const m = u.message;
          if (!m?.text || String(m.chat.id) !== this.chatId) continue;
          await handlers.onText(m.text).catch((e: unknown) => log.error("telegram message failed", { error: String(e) }));
        }
      } catch (e) {
        if (this.stopped) break;
        log.warn("telegram polling error; retrying", { error: String(e) });
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.abort?.abort();
  }
}
