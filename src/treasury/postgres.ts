import { z } from "zod";
import type { TreasuryPolicy, TreasuryIntent, TreasuryEvaluation } from "./policy.js";
import { policySchema, reviewSchema, type StoredEvaluation } from "./governance.js";
import type { BoundExecutionIntent } from "./executionGuard.js";
import { executionDigest } from "./executionGuard.js";

export interface PgReservation {
  id: string; wallet: string; intent_id: string; session_id: string; idempotency_key: string;
  amount_usd: number; status: "reserved" | "committed" | "released"; utc_day: string;
}
export interface PgApproval {
  id: string; intent_id: string; policy_id: string; wallet: string; intent_digest: string;
  transaction_message_digest: string; quote_json: unknown; intent_json: BoundExecutionIntent;
  reservation_id: string; amount_usd: number; status: "pending" | "approved" | "rejected" | "consumed" | "expired";
  expires_at: string; decided_at?: string; decided_by?: string; decision_reason?: string;
}
export interface TreasuryPgConfig { supabaseUrl: string; serviceRoleKey: string; }

export class TreasuryConflict extends Error {}

/** Server-only PostgREST adapter. Never construct this in browser code. */
export class TreasuryPgAdapter {
  private readonly base: string;
  constructor(config: TreasuryPgConfig) {
    const url = new URL(config.supabaseUrl.trim());
    const key = config.serviceRoleKey.trim();
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/"
        || url.search || url.hash || !key || key.startsWith("sb_publishable_")) {
      throw new Error("Invalid treasury database configuration");
    }
    this.base = url.origin;
    this.key = key;
  }
  static fromEnv(): TreasuryPgAdapter {
    const serviceRoleKey = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceRoleKey || serviceRoleKey === process.env.SUPABASE_ANON_KEY?.trim()) {
      throw new Error("Treasury database unconfigured");
    }
    return new TreasuryPgAdapter({ supabaseUrl: process.env.SUPABASE_URL ?? "", serviceRoleKey });
  }

  private readonly key: string;
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.base}/rest/v1/${path}`, {
      ...init,
      redirect: "error",
      headers: {
        apikey: this.key,
        // New Supabase secret keys are opaque, legacy service_role keys are JWTs.
        ...(!this.key.startsWith("sb_secret_") ? { Authorization: `Bearer ${this.key}` } : {}),
        "Content-Type": "application/json",
      },
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { code?: string } | null;
      if (["23505", "40001", "55000"].includes(error?.code ?? "")) {
        throw new TreasuryConflict("Treasury state conflict");
      }
      throw new Error("Treasury database unavailable");
    }
    return await response.json() as T;
  }

  async checkStorage(): Promise<void> {
    const result = await this.request<unknown>("rpc/treasury_list_reviews", {
      method: "POST", body: JSON.stringify({ p_limit: 0, p_offset: 0 }), signal: AbortSignal.timeout(2000),
    });
    z.array(z.never()).length(0).parse(result);
  }

  private rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.request("rpc/" + name, { method: "POST", body: JSON.stringify(args) });
  }

  async putPolicy(policy: TreasuryPolicy, actor: string) {
    const result = await this.rpc("treasury_put_policy", { p_policy: policy, p_actor: actor });
    return z.object({ saved: z.literal(true), policyId: z.literal(policy.id), version: z.number().int().positive() }).parse(result);
  }

  async getPolicy(id: string) {
    const result = await this.rpc("treasury_get_policy", { p_id: id });
    const row = z.object({ policy: policySchema, version: z.number().int().positive() }).nullable().parse(result);
    if (row && row.policy.id !== id) throw new Error("Unexpected treasury policy");
    return row;
  }

  async recordEvaluation(intent: TreasuryIntent, evaluation: TreasuryEvaluation, version: number, actor: string) {
    const result = await this.rpc("treasury_record_evaluation", {
      p_policy_id: evaluation.policyId, p_version: version, p_intent: intent,
      p_evaluation: evaluation, p_actor: actor,
    }) as StoredEvaluation;
    if (result?.intentId !== evaluation.intentId || result.policyId !== evaluation.policyId ||
        result.policyVersion !== version || result.decision !== evaluation.decision) {
      throw new Error("Invalid evaluation response");
    }
    if (result.decision === "approval_required") reviewSchema.parse(result.approval);
    return result;
  }

  async listReviews(limit: number, offset: number) {
    const result = await this.rpc("treasury_list_reviews", { p_limit: limit, p_offset: offset });
    return reviewSchema.array().parse(result);
  }

  async decideReview(id: string, status: "approved" | "rejected", actor: string, reason?: string) {
    const result = reviewSchema.parse(await this.rpc("treasury_decide_review", {
      p_id: id, p_status: status, p_actor: actor, p_reason: reason ?? null,
    }));
    if (result.id !== id || result.decidedBy !== actor || result.status !== status) throw new Error("Invalid decision");
    return result;
  }

  async importArchive(digest: string, archive: unknown) {
    return z.object({ alreadyImported: z.boolean(), importedPolicies: z.number().optional() })
      .parse(await this.rpc("treasury_import_archive", { p_digest: digest, p_archive: archive }));
  }

  async releaseReservation(id: string) {
    return this.rpc("treasury_release_reservation", { p_id: id });
  }

  async expireApprovals(batchSize = 200) {
    return z.number().int().nonnegative().parse(await this.rpc("treasury_expire_pending", { p_batch_size: batchSize }));
  }

  async reserveExposure(input: {
    wallet: string; intentId: string; sessionId: string; idempotencyKey: string;
    amountUsd: number; dailyLimitUsd: number; sessionLimitUsd?: number;
  }): Promise<PgReservation> {
    if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0 || Number(input.amountUsd.toFixed(6)) !== input.amountUsd ||
        !Number.isFinite(input.dailyLimitUsd) || input.dailyLimitUsd <= 0 ||
        (input.sessionLimitUsd != null && (!Number.isFinite(input.sessionLimitUsd) || input.sessionLimitUsd <= 0))) {
      throw new Error("Invalid reservation limits or USD precision");
    }
    const rows = await this.request<PgReservation[]>("rpc/treasury_reserve_exposure", {
      method: "POST",
      body: JSON.stringify({
        p_wallet: input.wallet, p_intent_id: input.intentId, p_session_id: input.sessionId,
        p_idempotency_key: input.idempotencyKey, p_amount_usd: input.amountUsd,
        p_daily_limit_usd: input.dailyLimitUsd, p_session_limit_usd: input.sessionLimitUsd ?? null,
      }),
    });
    const row = Array.isArray(rows) ? rows[0] : rows as unknown as PgReservation;
    if (!row?.id || row.session_id !== input.sessionId || row.intent_id !== input.intentId
        || row.wallet !== input.wallet || row.amount_usd !== input.amountUsd) {
      throw new TreasuryConflict("Reservation does not match request");
    }
    return row;
  }

  async createApproval(input: {
    intent: BoundExecutionIntent; reservationId: string; amountUsd: number; ttlSeconds?: number;
  }): Promise<PgApproval> {
    const ttl = input.ttlSeconds ?? 300;
    if (!Number.isInteger(ttl) || ttl < 30 || ttl > 1800 || !Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
      throw new Error("Invalid approval TTL or amount");
    }
    const expiry = Date.parse(input.intent.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error("Intent expired");
    const expiresAt = new Date(Math.min(expiry, Date.now() + ttl * 1000)).toISOString();
    if (!/^[a-f0-9]{64}$/i.test(input.intent.transactionMessageDigest)
      || !input.intent.intentId.trim() || !input.intent.policyId.trim() || !input.intent.wallet.trim()) {
      throw new Error("Invalid transaction binding or incomplete intent");
    }
    const rows = await this.request<PgApproval[]>("rpc/treasury_create_bound_approval", {
      method: "POST",
      body: JSON.stringify({
        p_intent_id: input.intent.intentId,
        p_policy_id: input.intent.policyId,
        p_wallet: input.intent.wallet,
        p_intent_digest: executionDigest(input.intent),
        p_transaction_message_digest: input.intent.transactionMessageDigest,
        p_quote_json: input.intent.quoteResponse,
        p_intent_json: input.intent,
        p_reservation_id: input.reservationId,
        p_amount_usd: input.amountUsd,
        p_expires_at: expiresAt,
      }),
    });
    const row = Array.isArray(rows) ? rows[0] : rows as unknown as PgApproval;
    if (!row?.id || row.status !== "pending" || row.reservation_id !== input.reservationId) {
      throw new Error("Treasury approval RPC returned an invalid approval");
    }
    return row;
  }

  async getApproval(id: string): Promise<PgApproval | null> {
    const rows = await this.request<PgApproval[]>(`treasury_bound_approvals?id=eq.${encodeURIComponent(id)}&select=*`);
    return rows[0] ?? null;
  }

  async decideApproval(input: { id: string; status: "approved" | "rejected"; verifiedOperatorId: string; reason?: string }): Promise<PgApproval> {
    if (!input.verifiedOperatorId.trim()) throw new Error("Verified operator identity required");
    const rows = await this.request<PgApproval[]>("rpc/treasury_decide_approval", {
      method: "POST",
      body: JSON.stringify({
        p_approval_id: input.id, p_status: input.status,
        p_verified_operator_id: input.verifiedOperatorId, p_reason: input.reason ?? null,
      }),
    });
    const row = Array.isArray(rows) ? rows[0] : rows as unknown as PgApproval;
    if (!row?.id) throw new Error("Treasury decision RPC returned no approval");
    return row;
  }

  async consumeApproval(input: {
    approvalId: string; currentIntent: BoundExecutionIntent; verifiedOperatorId: string;
  }): Promise<PgApproval> {
    const expiry = Date.parse(input.currentIntent.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now() || !input.verifiedOperatorId.trim() ||
        !/^[a-f0-9]{64}$/i.test(input.currentIntent.transactionMessageDigest)) {
      throw new Error("Expired or incomplete authorization");
    }
    const rows = await this.request<PgApproval[]>("rpc/treasury_consume_approval", {
      method: "POST",
      body: JSON.stringify({
        p_approval_id: input.approvalId, p_verified_operator_id: input.verifiedOperatorId,
        p_current_intent_digest: executionDigest(input.currentIntent),
        p_current_transaction_message_digest: input.currentIntent.transactionMessageDigest,
      }),
    });
    const row = Array.isArray(rows) ? rows[0] : rows as unknown as PgApproval;
    if (row?.id !== input.approvalId || row.status !== "consumed") throw new Error("Invalid consumption result");
    return row;
  }

  async listPendingApprovals(wallet?: string): Promise<PgApproval[]> {
    const query = new URLSearchParams({ select: "*", status: "eq.pending", expires_at: `gt.${new Date().toISOString()}`, order: "created_at.asc" });
    if (wallet) query.set("wallet", `eq.${wallet}`);
    return this.request<PgApproval[]>(`treasury_bound_approvals?${query.toString()}`);
  }
}
