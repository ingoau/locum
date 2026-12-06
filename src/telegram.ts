// Optional Telegram approvals over long polling (no public URL needed).
// Buttons are inline buttons attached to individual messages; nothing replaces the phone keyboard.
// Only messages and button presses from the configured chat ID are accepted.

import { log } from "./log.ts";

export interface Button {
  text: string;
  /** callback_data, at most 64 bytes. */
  data: string;
}

export interface TelegramHandlers {
  /** A text message from the owner's chat: a command, or a reply to one of Locum's messages. */
  onText(text: string, replyToMessageId?: number): Promise<void>;
  /** An inline button press in the owner's chat. */
  onButton(data: string, messageId: number): Promise<void>;
}

export interface SendOptions {
  /** Inline buttons on this message: one row, or a list of rows. */
  buttons?: Button[] | Button[][];
  /** Quote this earlier message. */
  replyTo?: number;
  /** Clear a reply keyboard left over from older versions. */
  removeKeyboard?: boolean;
  /** Open the reply box on the owner's phone, so their next message answers this one. */
  forceReply?: boolean;
}

interface Update {
  update_id: number;
  message?: { chat: { id: number }; text?: string; reply_to_message?: { message_id: number } };
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number } } };
}

function markup(buttons?: Button[] | Button[][]) {
  if (!buttons?.length) return { inline_keyboard: [] };
  const rows = (Array.isArray(buttons[0]) ? buttons : [buttons]) as Button[][];
  return { inline_keyboard: rows.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) };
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
      ...(opts.removeKeyboard
        ? { reply_markup: { remove_keyboard: true } }
        : opts.forceReply
          ? { reply_markup: { force_reply: true } }
          : opts.buttons?.length
            ? { reply_markup: markup(opts.buttons) }
            : {}),
    });
    return msg.message_id;
  }

  /** Replaces a message's text and buttons (no buttons = remove them). */
  async edit(messageId: number, text: string, buttons?: Button[] | Button[][]): Promise<void> {
    try {
      await this.api("editMessageText", {
        chat_id: this.chatId,
        message_id: messageId,
        text,
        link_preview_options: { is_disabled: true },
        reply_markup: markup(buttons),
      });
    } catch (e) {
      if (!String(e).includes("message is not modified")) throw e;
    }
  }

  async delete(messageId: number): Promise<void> {
    await this.api("deleteMessage", { chat_id: this.chatId, message_id: messageId });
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
    const q = u.callback_query;
    if (q) {
      // Answer first so the button stops spinning, even if the action (e.g. a launch) takes a while.
      await this.api("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
      if (q.message && String(q.message.chat.id) === this.chatId && q.data) await handlers.onButton(q.data, q.message.message_id);
      return;
    }
    const m = u.message;
    if (m?.text && String(m.chat.id) === this.chatId) await handlers.onText(m.text, m.reply_to_message?.message_id);
  }

  stop(): void {
    this.stopped = true;
    this.abort?.abort();
  }
}
