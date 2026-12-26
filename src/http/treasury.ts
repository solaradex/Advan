import type { Express, Request, RequestHandler, Response } from "express";
import { decisionSchema, evaluationSchema, pageSchema, policySchema } from "../treasury/governance.js";
import { evaluateTreasuryIntent } from "../treasury/policy.js";
import { TreasuryConflict, TreasuryPgAdapter } from "../treasury/postgres.js";
import { verifySupabaseTreasuryOperator } from "../treasury/supabaseAuth.js";

type Handler = (req: Request, res: Response, db: TreasuryPgAdapter, actor: string) => Promise<void>;

// Zero rows, one shared read at most every 30 seconds. Fly liveness stays independent.
export function treasuryHealthProbe() {
  let nextCheck = 0;
  let pending: Promise<string>;
  return () => {
    if (Date.now() >= nextCheck) {
      nextCheck = Date.now() + 30_000;
      pending = Promise.resolve().then(async () => {
        await TreasuryPgAdapter.fromEnv().checkStorage();
        return "connected";
      }).catch(() => "unavailable");
    }
    return pending;
  };
}

export function registerTreasury(app: Express): void {
  const route = (role: "admin" | "approver", handle: Handler): RequestHandler => async (req, res) => {
    res.set("Cache-Control", "no-store");
    const supabaseUrl = process.env.SUPABASE_URL?.trim();
    const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
    if (!supabaseUrl || !anonKey) {
      res.status(503).json({ error: "Treasury authentication unavailable", code: "treasury_unconfigured" });
      return;
    }
    const operator = await verifySupabaseTreasuryOperator({ authorization: req.header("authorization"), supabaseUrl, anonKey });
    if (!operator) {
      res.status(401).json({ error: "Valid Supabase session required", code: "unauthorized" });
      return;
    }
    if (!operator.canApprove || (role === "admin" && operator.role !== "treasury_admin")) {
      res.status(403).json({ error: "Insufficient treasury permissions", code: "forbidden" });
      return;
    }
    try {
      await handle(req, res, TreasuryPgAdapter.fromEnv(), operator.id);
    } catch (error) {
      if (error instanceof TreasuryConflict) {
        res.status(409).json({
          error: "Treasury record changed or already decided",
          code: req.params.id ? "approval_conflict" : "treasury_conflict",
        });
        return;
      }
      // Never echo upstream bodies, request headers or database details.
      res.status(503).json({ error: "Treasury storage unavailable", code: "treasury_unavailable" });
    }
  };

  app.put("/v1/treasury/policies/:id", route("admin", async (req, res, db, actor) => {
    const policy = policySchema.safeParse(req.body);
    if (!policy.success || policy.data.id !== req.params.id) {
      res.status(400).json({ error: "Invalid policy or mismatched ID", code: "invalid_policy" });
      return;
    }
    res.json(await db.putPolicy(policy.data, actor));
  }));

  app.get("/v1/treasury/policies/:id", route("admin", async (req, res, db) => {
    const row = await db.getPolicy(req.params.id);
    if (!row) { res.status(404).json({ error: "Policy not found", code: "policy_not_found" }); return; }
    res.json(row.policy);
  }));

  app.get("/v1/treasury/approvals", route("approver", async (req, res, db) => {
    const page = pageSchema.safeParse(req.query);
    if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "invalid_page" }); return; }
    res.json({ approvals: await db.listReviews(page.data.limit, page.data.offset) });
  }));

  app.post("/v1/treasury/approvals/:id/decision", route("approver", async (req, res, db, actor) => {
    const decision = decisionSchema.safeParse({ id: req.params.id, status: req.body?.status, reason: req.body?.reason });
    if (!decision.success) {
      res.status(400).json({ error: "Invalid approval decision", code: "invalid_approval" });
      return;
    }
    const { id, status, reason } = decision.data;
    res.json(await db.decideReview(id, status, actor, reason));
  }));

  app.post("/v1/treasury/evaluate", route("admin", async (req, res, db, actor) => {
    const parsed = evaluationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid policyId or intent", code: "invalid_treasury_request" });
      return;
    }
    const { policyId, intent } = parsed.data;
    const row = await db.getPolicy(policyId);
    if (!row) { res.status(404).json({ error: "Policy not found", code: "policy_not_found" }); return; }
    const evaluation = evaluateTreasuryIntent(row.policy, intent);
    const result = await db.recordEvaluation(intent, evaluation, row.version, actor);
    res.status(result.approval?.status === "pending" ? 202 : 200).json(result);
  }));
}
