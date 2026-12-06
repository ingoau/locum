// Forwards questions from Locum's own T3 tasks (their prompt tool) to Telegram and sends the
// owner's answers back. T3 exposes pending questions over MCP (`t3_pending_request`), so this
// polls the threads Locum launched recently. Permission approvals can't be answered over MCP,
// so they aren't forwarded.
//
// Each question of a request gets its own Telegram message with its options as buttons (one
// per row). Tapping an option answers it; for multi-select questions taps tick options and
// "Done" answers. Replying to the message with text answers it with that text. Once every
// question of a request has an answer, they're sent to T3 together.

import type { PendingQuestion, QuestionSource } from "./launcher.ts";
import { log } from "./log.ts";
import type { ForwardedQuestion, State } from "./state.ts";
import type { Button, Telegram } from "./telegram.ts";
import type { Renderer, TemplateVars } from "./templates.ts";

/** How far back to look for threads Locum launched. */
const WATCH_MS = 24 * 3600_000;
const BUTTON_CHARS = 60;
/** Telegram's limit is 4096 characters per message; keep some room. */
const MESSAGE_CHARS = 4000;
const ANSWER_PREVIEW_CHARS = 500;

type Common = TemplateVars<"override_ack_auto">;

export class QuestionForwarder {
  private readonly state: State;
  private readonly source: QuestionSource;
  private readonly telegram: Telegram;
  private readonly render: Renderer;
  private readonly common: () => Common;
  private polling = false;

  constructor(state: State, source: QuestionSource, telegram: Telegram, render: Renderer, common: () => Common) {
    this.state = state;
    this.source = source;
    this.telegram = telegram;
    this.render = render;
    this.common = common;
  }

  /** Looks for new pending questions in recent tasks, and closes ones answered elsewhere. */
  async poll(now = Date.now()): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const { threadId, link } of this.state.launchesSince(now - WATCH_MS)) {
        try {
          await this.pollThread(threadId, link);
        } catch (e) {
          log.warn("couldn't check a task for questions", { threadId, error: String(e) });
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollThread(threadId: string, link: string): Promise<void> {
    const pending = new Set(await this.source.pendingRequestIds(threadId));
    for (const requestId of this.state.openRequests(threadId)) {
      if (!pending.has(requestId)) await this.closeRequest(threadId, requestId, "question_closed");
    }
    for (const requestId of pending) {
      if (!this.state.requestQuestions(threadId, requestId).length) {
        // Record every question of the request before sending any, so the set is always complete.
        const questions = await this.source.readPendingRequest(threadId, requestId);
        this.state.insertQuestions(questions.map((data, idx) => ({ threadId, requestId, idx, data, link })));
      }
      // Send whatever isn't on Telegram yet (new questions, or ones whose send failed last time).
      for (const q of this.state.requestQuestions(threadId, requestId)) {
        if (q.status !== "open" || q.telegramMessageId) continue;
        try {
          const messageId = await this.telegram.send(this.text(q), { buttons: this.buttons(q) });
          this.state.updateQuestion(q.id, { telegramMessageId: messageId });
          log.info("forwarded a task question to Telegram", { threadId, requestId, idx: q.idx });
        } catch (e) {
          log.warn("couldn't forward a task question; will retry", { threadId, requestId, idx: q.idx, error: String(e) });
        }
      }
    }
  }

  /** Handles a `q:`/`qd:` button press. Returns false if the data isn't a question button. */
  async onButton(data: string): Promise<boolean> {
    const [kind, id = "", arg = ""] = data.split(":", 3) as [string, string?, string?];
    if (kind !== "q" && kind !== "qd") return false;
    const q = this.state.getQuestion(id);
    if (!q || q.status !== "open") return true;
    if (kind === "qd") {
      if (!q.selected.length) return true;
      await this.answer(q, q.selected.map((i) => optionAnswer(q.question, i)));
      return true;
    }
    const i = Number(arg);
    if (!Number.isInteger(i) || !q.question.options[i]) return true;
    if (!q.question.multiSelect) {
      await this.answer(q, optionAnswer(q.question, i));
      return true;
    }
    const selected = q.selected.includes(i) ? q.selected.filter((x) => x !== i) : [...q.selected, i].sort((a, b) => a - b);
    this.state.updateQuestion(q.id, { selected });
    const updated = { ...q, selected };
    await this.editMessage(updated, this.text(updated), this.buttons(updated));
    return true;
  }

  /** A text reply to a forwarded question answers it. Returns false if `replyTo` isn't one. */
  async onReply(replyTo: number, text: string): Promise<boolean> {
    const q = this.state.questionByTelegramMessage(replyTo);
    if (!q) return false;
    if (q.status === "open" && text.trim()) await this.answer(q, text.trim());
    return true;
  }

  private async answer(q: ForwardedQuestion, answer: string | string[]): Promise<void> {
    this.state.updateQuestion(q.id, { status: "answered", answer });
    await this.editMessage(q, this.text({ ...q, status: "answered", answer }));
    const all = this.state.requestQuestions(q.threadId, q.requestId);
    if (all.some((x) => x.status !== "answered")) return;
    const answers = Object.fromEntries(all.map((x) => [x.question.id, x.answer ?? ""]));
    try {
      await this.source.answerPendingRequest(q.threadId, q.requestId, answers);
      log.info("answered a task question from Telegram", { threadId: q.threadId, requestId: q.requestId });
    } catch (e) {
      log.error("couldn't answer a task question", { threadId: q.threadId, requestId: q.requestId, error: String(e) });
      // Reopen the question just answered, so answering it again retries. If the request is gone
      // in T3 (answered there), the next poll closes it.
      this.state.updateQuestion(q.id, { status: "open", answer: null, selected: [] });
      const reopened = { ...q, status: "open" as const, answer: undefined, selected: [] };
      await this.editMessage(reopened, clip(`${this.text(reopened)}\n\n${this.render("question_send_failed", this.vars(reopened))}`), this.buttons(reopened));
    }
  }

  /** Edits a question's Telegram message; a failed edit is logged, never fatal. */
  private async editMessage(q: ForwardedQuestion, text: string, buttons?: Button[][]): Promise<void> {
    if (!q.telegramMessageId) return;
    await this.telegram
      .edit(q.telegramMessageId, clip(text), buttons)
      .catch((e: unknown) => log.warn("couldn't update a forwarded question", { error: String(e) }));
  }

  private async closeRequest(threadId: string, requestId: string, why: "question_closed"): Promise<void> {
    for (const q of this.state.requestQuestions(threadId, requestId)) {
      this.state.updateQuestion(q.id, { status: "closed" });
      await this.editMessage(q, `${this.text(q, true)}\n\n${this.render(why, this.vars(q))}`);
    }
  }

  private vars(q: ForwardedQuestion): TemplateVars<"question_forwarded"> {
    const options = q.question.options
      .map((o, i) => `${q.selected.includes(i) ? "☑" : "•"} ${o.label || `Option ${i + 1}`}${o.description && o.description !== o.label ? `: ${o.description}` : ""}`)
      .join("\n");
    return {
      ...this.common(),
      task_link: q.link,
      header: q.question.header || "Question",
      question: q.question.question,
      options,
    };
  }

  private text(q: ForwardedQuestion, base = false): string {
    const vars = this.vars(q);
    const text = this.render("question_forwarded", vars);
    if (base || q.status !== "answered") return clip(text);
    const answer = truncate(Array.isArray(q.answer) ? q.answer.join(", ") : (q.answer ?? ""), ANSWER_PREVIEW_CHARS);
    return clip(`${text}\n\n${this.render("question_answered", { ...vars, answer })}`);
  }

  private buttons(q: ForwardedQuestion): Button[][] {
    if (q.status !== "open") return [];
    const rows = q.question.options.map((o, i) => [
      { text: `${q.question.multiSelect && q.selected.includes(i) ? "✓ " : ""}${truncate(o.label || `Option ${i + 1}`, BUTTON_CHARS)}`, data: `q:${q.id}:${i}` },
    ]);
    if (q.question.multiSelect) rows.push([{ text: this.render("question_button_done", this.vars(q)), data: `qd:${q.id}` }]);
    return rows;
  }
}

function optionAnswer(q: PendingQuestion, i: number): string {
  const o = q.options[i];
  return o ? (o.value ?? o.label) : "";
}

/** Keeps a message under Telegram's length limit, cutting from the middle (the question text). */
function clip(s: string): string {
  if (s.length <= MESSAGE_CHARS) return s;
  const half = MESSAGE_CHARS / 2 - 1;
  return `${s.slice(0, half)}…${s.slice(s.length - half)}`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
