// The approval state machine: pending → approved | ignored | expired. Transitions only ever
// happen from `pending`, atomically in SQLite, so a request answered in Slack can't then be
// approved again from Telegram (or by a double click).

import type { Approval, PingInfo, State } from "./state.ts";

export type Decision = "approved" | "ignored";

export type ResolveResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "already_resolved" | "expired"; approval: Approval };

export class Approvals {
  private readonly state: State;
  private readonly expiryMs: number;

  constructor(state: State, expiryMs: number) {
    this.state = state;
    this.expiryMs = expiryMs;
  }

  create(ping: PingInfo, now = Date.now()): Approval {
    return this.state.insertApproval(ping, now);
  }

  /** Applies the owner's decision. Requests past their expiry become `expired` instead. */
  resolve(id: string, decision: Decision, now = Date.now()): ResolveResult {
    const current = this.state.getApproval(id);
    if (!current) return { ok: false, reason: "not_found" };
    if (current.status === "pending" && now - current.createdAt >= this.expiryMs) {
      this.state.transitionApproval(id, "expired");
      return { ok: false, reason: "expired", approval: this.state.getApproval(id) as Approval };
    }
    if (!this.state.transitionApproval(id, decision)) {
      const after = this.state.getApproval(id) as Approval;
      return { ok: false, reason: after.status === "expired" ? "expired" : "already_resolved", approval: after };
    }
    return { ok: true, approval: this.state.getApproval(id) as Approval };
  }

  /** Expires every pending request past its time and returns the ones this call expired. */
  expireDue(now = Date.now()): Approval[] {
    const expired: Approval[] = [];
    for (const a of this.state.pendingApprovalsOlderThan(now - this.expiryMs)) {
      if (this.state.transitionApproval(a.id, "expired")) expired.push({ ...a, status: "expired" });
    }
    return expired;
  }
}
