import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { existsSync } from "node:fs";
import type { TreasuryPolicy } from "../src/treasury/policy.js";
import { FakeJupiter, orderResponse, testConfig, toolContext } from "./helpers.js";

const policy: TreasuryPolicy = {
  id: "ops-v1",
  wallet: "wallet-1",
  allowedAgents: ["agent-1"],
  allowedMints: ["USDC", "SOL"],
  maxTradeUsd: 500,
  dailyExposureUsd: 1000,
  sessionExposureUsd: 600,
  maxSlippageBps: 100,
  maxPriceImpactPct: 1,
  maxRiskScore: 50,
  approvalAboveUsd: 250,
};

describe("treasury HTTP authorization", () => {
  let server: Server | undefined;
  let directory = "";
  let storePath = "";
  const approvalId = "556209d0-d910-4107-904d-1abe0b4308aa";
  const rpc = vi.fn();
  let port = 0;
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "advan-treasury-http-"));
    storePath = join(directory, "treasury.json");

    vi.stubEnv("TREASURY_STORE_PATH", storePath);
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");

    vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_server");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", undefined);
    rpc.mockReset().mockImplementation((name, args) => {
      if (name === "treasury_list_reviews") return Response.json([]);
      if (name === "treasury_get_policy") return Response.json({ policy, version: 1 });
      if (name === "treasury_decide_review") return Response.json({
        id: args.p_id, policyId: policy.id, policyVersion: 1, intentId: "intent-1",
        requestedAt: new Date().toISOString(), status: args.p_status, decidedBy: args.p_actor,
      });
      throw new Error("Unexpected database request");
    });
    originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/auth/v1/user")) {
        const authorization = new Headers(init?.headers).get("Authorization");
        const token = authorization?.replace(/^Bearer\s+/i, "");

        const users: Record<string, object> = {
          admin: { id: "admin-user", app_metadata: { treasury_role: "treasury_admin" } },
          approver: { id: "approver-user", app_metadata: { treasury_role: "treasury_approver" } },
          ordinary: { id: "ordinary-user", app_metadata: { role: "authenticated" } },
        };

        if (!token || token === "invalid") {
          return new Response("Unauthorized", { status: 401 });
        }

        return new Response(JSON.stringify(users[token] ?? {}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const base = "https://example.supabase.co/rest/v1/rpc/";
      if (String(input).startsWith(base)) {
        const headers = new Headers(init?.headers);
        expect(headers.get("apikey")).toBe("sb_secret_server");
        expect(headers.has("Authorization")).toBe(false);
        return rpc(String(input).slice(base.length), JSON.parse(String(init?.body)));
      }
      return originalFetch(input, init);
    });

    const app = createApp({
      ctx: toolContext(testConfig(), new FakeJupiter(orderResponse())),
      x402: null,
    });
    server = createServer(app);

    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test server port");
    port = address.port;
  });

  afterEach(async () => {
    const current = server;
    server = undefined;

    if (current) {
      await new Promise<void>((resolve, reject) => {
        current.close((error) => error ? reject(error) : resolve());
      });
    }

    vi.restoreAllMocks();
    vi.unstubAllEnvs();

    expect(existsSync(storePath)).toBe(false);
    expect(existsSync(storePath + ".audit.jsonl")).toBe(false);
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function request(path: string, token?: string, method = "GET", body?: unknown) {
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("rejects requests without a bearer token", async () => {
    const response = await request("/v1/treasury/approvals");
    expect(response.status).toBe(401);
  });

  it("rejects invalid Supabase sessions", async () => {
    const response = await request("/v1/treasury/approvals", "invalid");
    expect(response.status).toBe(401);
  });

  it("rejects ordinary authenticated users", async () => {
    const response = await request("/v1/treasury/approvals", "ordinary");
    expect(response.status).toBe(403);
  });

  it("allows approvers to view approvals but not policies", async () => {
    const approvals = await request("/v1/treasury/approvals", "approver");
    expect(approvals.status).toBe(200);

    const policies = await request("/v1/treasury/policies/ops-v1", "approver");
    expect(policies.status).toBe(403);
  });

  it("does not allow approvers to modify policies", async () => {
    const response = await request(
      "/v1/treasury/policies/ops-v1",
      "approver",
      "PUT",
      policy,
    );
    expect(response.status).toBe(403);
  });

  it("records the verified operator, not a forged decidedBy value", async () => {
    const response = await request(
      `/v1/treasury/approvals/${approvalId}/decision`,
      "approver",
      "POST",
      { status: "approved", decidedBy: "forged-user", reason: "HTTP security test" },
    );

    expect(response.status).toBe(200);

    const result = await response.json() as { decidedBy?: string; status?: string };
    expect(result.status).toBe("approved");
    expect(result.decidedBy).toBe("approver-user");

    expect(rpc).toHaveBeenCalledWith("treasury_decide_review", {
      p_id: approvalId, p_status: "approved", p_actor: "approver-user", p_reason: "HTTP security test",
    });
  });

  it("allows administrators to read treasury policies", async () => {
    const response = await request("/v1/treasury/policies/ops-v1", "admin");
    expect(response.status).toBe(200);

    const result = await response.json() as TreasuryPolicy;
    expect(result.id).toBe("ops-v1");
  });

  it("does not open a local store when server credentials are missing", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", undefined);
    const response = await request("/v1/treasury/policies/ops-v1", "admin", "PUT", policy);
    expect(response.status).toBe(503);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("fails closed without exposing database errors", async () => {
    rpc.mockResolvedValueOnce(Response.json({ message: "private details" }, { status: 500 }));
    const response = await request("/v1/treasury/approvals", "approver");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private details");
  });

  it("reports decision conflicts without a second write", async () => {
    rpc.mockResolvedValueOnce(Response.json({ code: "55000" }, { status: 400 }));
    const response = await request(`/v1/treasury/approvals/${approvalId}/decision`, "approver", "POST", { status: "approved" });
    expect(response.status).toBe(409);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("denies approver evaluation and malformed policy updates before querying PostgreSQL", async () => {
    expect((await request("/v1/treasury/evaluate", "approver", "POST", {})).status).toBe(403);
    expect((await request("/v1/treasury/policies/ops-v1", "admin", "PUT", { ...policy, approvalAboveUsd: -10 })).status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});
