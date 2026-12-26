import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { TreasuryPgAdapter } from "../src/treasury/postgres.js";
import { FakeJupiter, orderResponse, testConfig, toolContext } from "./helpers.js";

// Local throwaway cluster only. CI supplies PostgreSQL, never production credentials.
const url = process.env.TREASURY_TEST_DATABASE_URL;
const policy = { id: "ops", wallet: "w", maxTradeUsd: 500, dailyExposureUsd: 1000,
  maxSlippageBps: 100, maxPriceImpactPct: 1, approvalAboveUsd: 250 };
const intent = { id: "proposal", agentId: "agent", wallet: "w", inputMint: "USDC", outputMint: "SOL",
  amountUsd: 300, slippageBps: 10, priceImpactPct: 0.2, tokenRiskScore: 5, routeRiskScore: 5,
  protocolRiskScore: 5, dailyExposureUsd: 0 };
const adapter = new TreasuryPgAdapter({ supabaseUrl: "https://advan.invalid", serviceRoleKey: "sb_secret_test" });

describe.skipIf(!url)("PostgreSQL treasury ledger", () => {
  let pool: pg.Pool;
  let admin: pg.Client;
  const dbName = "advan_test_" + randomUUID().replaceAll("-", "");
  const servers: Server[] = [];
  const roots: string[] = [];
  const original = globalThis.fetch;

  beforeAll(async () => {
    const endpoint = new URL(url!);
    if (!["localhost","127.0.0.1"].includes(endpoint.hostname) || endpoint.search || endpoint.pathname !== "/postgres") {
      throw new Error("Only a disposable local PostgreSQL cluster is allowed");
    }
    admin = new pg.Client({connectionString: url});
    await admin.connect();
    for (const role of ["anon","authenticated","service_role"]) {
      if (!(await admin.query("select 1 from pg_roles where rolname=$1", [role])).rowCount) {
        await admin.query("create role " + role + (role === "service_role" ? " bypassrls" : ""));
      }
    }
    await admin.query("create database " + dbName);
    endpoint.pathname = "/" + dbName;
    pool = new pg.Pool({ connectionString: endpoint.href });
    const directory = "supabase/migrations/";
    for (const file of readdirSync(directory).filter(f => f.endsWith(".sql")).sort()) {
      await pool.query(readFileSync(directory + file, "utf8"));
    }
    vi.stubEnv("SUPABASE_URL","https://advan.invalid");
    vi.stubEnv("SUPABASE_ANON_KEY","test-anon");
    vi.stubEnv("SUPABASE_SECRET_KEY","sb_secret_test");

    // Bridge PostgREST calls to real SQL functions, including named parameters and role grants.
    vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init) => {
      const u = new URL(String(input));
      if (u.hostname !== "advan.invalid") return original(input,init);
      if (u.pathname === "/auth/v1/user") {
        const id = new Headers(init?.headers).get("Authorization")?.split(" ")[1];
        return Response.json({ id, app_metadata: { treasury_role: "treasury_" + id } });
      }
      const rpc = u.pathname.match(/^\/rest\/v1\/rpc\/(treasury_[a-z_]+)$/)?.[1];
      if (!rpc || new Headers(init?.headers).get("apikey") !== "sb_secret_test") throw new Error("Unexpected RPC");
      const args = JSON.parse(String(init?.body));
      const params = Object.keys(args).map((key,i) => {
        if (!/^p_[a-z_]+$/.test(key)) throw new Error("Invalid parameter");
        return key + " => $" + (i+1);
      });
      const client = await pool.connect();
      try {
        await client.query("set role service_role");
        const result = await client.query(`select to_jsonb(public.${rpc}(${params.join(",")})) as value`, Object.values(args));
        return Response.json(result.rows[0].value);
      } catch (error) {
        return Response.json({ code: (error as pg.DatabaseError).code }, {status:400});
      } finally {
        await client.query("reset role");
        client.release();
      }
    });

    for (let i=0;i<2;i++) {
      const server = createServer(createApp({ ctx: toolContext(testConfig(), new FakeJupiter(orderResponse())), x402: null }));
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      roots.push(`http://127.0.0.1:${address.port}/v1/treasury`);
    }
  }, 20000);

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const server of servers) await new Promise<void>(resolve => server.close(() => resolve()));
    if (pool) {
      await pool.end();
      await admin.query("drop database " + dbName);
    }
    await admin?.end();
  });

  async function call(server: number, path: string, method = "GET", body?: unknown, role="admin") {
    const res = await original(roots[server]+path, {
      method, headers: { Authorization: "Bearer " + role, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {status: res.status, body: await res.json() as Record<string, unknown>};
  }

  it("checks storage with an empty read and exposes no records", async () => {
    const response = await original(new URL("/health",roots[0]));
    expect(await response.json()).toMatchObject({checks:{treasuryStorage:"supabase-postgres",treasuryDatabase:"connected"}});
  });

  it("archives legacy history once and refuses to overwrite a changed policy", async () => {
    const archive = {store:{policies:{old:{...policy,id:"old"}},approvals:{legacy:{status:"approved"}}},audit:[]};
    expect((await adapter.importArchive("a".repeat(64),archive)).importedPolicies).toBe(1);
    expect((await adapter.importArchive("a".repeat(64),archive)).alreadyImported).toBe(true);
    expect((await adapter.getPolicy("old"))?.version).toBe(1);
    expect(await adapter.listReviews(10,0)).toEqual([]);
    archive.store.policies.old.maxTradeUsd = 501;
    await expect(adapter.importArchive("b".repeat(64),archive)).rejects.toThrow(/conflict/);
    expect((await pool.query("select count(*)::int as n from treasury_legacy_archives")).rows[0].n).toBe(1);
  });

  it("persists across instances, deduplicates reviews and serializes competing decisions", async () => {
    expect((await call(0,"/policies/ops","PUT",policy)).status).toBe(200);
    expect((await call(1,"/policies/ops")).body).toEqual(policy);
    const evaluate = (i: number) => call(i,"/evaluate","POST",{policyId:"ops",intent});
    const [a,b] = await Promise.all([evaluate(0),evaluate(1)]);
    expect([a.status,b.status]).toEqual([202,202]);
    expect(a.body).toEqual(b.body);
    const id = (a.body.approval as {id:string}).id;
    const changed = await call(1,"/evaluate","POST",{policyId:"ops",intent:{...intent,amountUsd:301}});
    expect(changed.status).toBe(409);
    const decisions = await Promise.all(["approved","rejected"].map((status,i) =>
      call(i,`/approvals/${id}/decision`,"POST",{status,decidedBy:"forged"},"approver")));
    expect(decisions.map(r => r.status).sort()).toEqual([200,409]);
    const list = await call(0,"/approvals","GET",undefined,"approver");
    expect(list.body.approvals).toMatchObject([{id,decidedBy:"approver"}]);
    expect((await pool.query("select kind from treasury_audit_events where policy_id='ops'")).rowCount).toBe(4);
    expect((await pool.query("select * from treasury_bound_approvals")).rowCount).toBe(0);
  });

  it("prevents stale reviews and records denied or allowed intents without new reviews", async () => {
    const p = {...policy,id:"versions"};
    await adapter.putPolicy(p,"admin");
    const evaluate = (id:string, amountUsd:number) => call(0,"/evaluate","POST",{policyId:p.id,intent:{...intent,id,amountUsd}});
    expect((await evaluate("allow",10)).body.decision).toBe("allow");
    expect((await evaluate("deny",510)).body.decision).toBe("deny");
    const review = (await evaluate("stale",300)).body.approval as {id:string};
    await adapter.putPolicy({...p,maxTradeUsd:200},"admin");
    await expect(adapter.decideReview(review.id,"approved","reviewer")).rejects.toThrow(/conflict/);
    expect((await adapter.decideReview(review.id,"rejected","reviewer")).status).toBe("rejected");
    expect((await pool.query("select * from treasury_evaluations where policy_id='versions'")).rowCount).toBe(3);
  });

  it("rolls back a policy change when the audit insert fails", async () => {
    await pool.query("alter table treasury_audit_events add constraint test_failure check (policy_id <> 'rollback')");
    await expect(adapter.putPolicy({...policy,id:"rollback"},"admin")).rejects.toThrow();
    expect(await adapter.getPolicy("rollback")).toBeNull();
  });

  it("blocks public roles and direct service writes to audit history", async () => {
    for (const role of ["anon","authenticated"]) {
      const {rows} = await pool.query("select has_function_privilege($1,'treasury_put_policy(jsonb,text)','execute') as rpc, has_table_privilege($1,'treasury_reviews','select') as read",[role]);
      expect(rows[0]).toEqual({rpc:false,read:false});
    }
    expect((await pool.query("select has_table_privilege('service_role','treasury_audit_events','update,delete,truncate') as writable")).rows[0].writable).toBe(false);
  });

  async function budget(wallet:string, daily=100, session=70, maxTrade=100) {
    const settings = {...policy, id:"budget-"+wallet, wallet, dailyExposureUsd:daily,
      sessionExposureUsd:session, maxTradeUsd:maxTrade};
    const {version} = await adapter.putPolicy(settings,"admin");
    return {wallet, policyId:settings.id, policyVersion:version, sessionId:"s"};
  }

  it("charges reserved amounts across sessions, allows equality and releases capacity", async () => {
    const limits = await budget("caps",250,150,100);
    const reserve = (id:string, amountUsd:number, sessionId="s") =>
      adapter.reserveExposure({...limits, sessionId, intentId:id, idempotencyKey:id, amountUsd});
    const first = await reserve("first",100);
    await reserve("second",50);
    await expect(reserve("session-over",0.000001)).rejects.toThrow(/limit/);
    await reserve("third",100,"other");
    await expect(reserve("day-over",0.000001,"other")).rejects.toThrow(/limit/);
    await adapter.releaseReservation(first.id);
    await reserve("replacement",100);
    await expect(reserve("first",100)).rejects.toThrow(/conflict/);
  });

  it("requires the stored wallet, current version and positive exact amounts", async () => {
    const b = await budget("strict",250,150,100);
    const request = {...b, intentId:"strict", idempotencyKey:"strict", amountUsd:101};
    const extra = {...request, dailyLimitUsd:9999, sessionLimitUsd:9999};
    await expect(adapter.reserveExposure(extra)).rejects.toThrow(/limit/);
    await expect(adapter.reserveExposure({...request, amountUsd:0.0000001})).rejects.toThrow();
    await expect(adapter.reserveExposure({...request, wallet:"other",amountUsd:1})).rejects.toThrow(/conflict/);
    await expect(adapter.reserveExposure({...request, policyId:"missing",amountUsd:1})).rejects.toThrow(/conflict/);
    const newer = await budget("strict",250,0,100);
    await expect(adapter.reserveExposure({...request, amountUsd:1})).rejects.toThrow(/conflict/);
    await expect(adapter.reserveExposure({...request, ...newer, amountUsd:1})).rejects.toThrow(/limit/);
    expect((await pool.query("select id from treasury_exposure_reservations where wallet='strict'")).rowCount).toBe(0);
  });

  it("serializes concurrent reservations against stored caps, even with extra limit fields", async () => {
    const b = await budget("race");
    const reserve = (id:string, amountUsd:number,sessionId="s") => {
      const request = {...b,sessionId,amountUsd,intentId:id,idempotencyKey:id,dailyLimitUsd:9999,sessionLimitUsd:9999};
      return adapter.reserveExposure(request);
    };
    const results = await Promise.allSettled([reserve("a",60),reserve("b",60)]);
    expect(results.filter(r => r.status==="fulfilled")).toHaveLength(1);
    await expect(reserve("c",20)).rejects.toThrow(/limit/);
    await expect(reserve("d",41,"other")).rejects.toThrow(/limit/);
    await reserve("e",40,"other");
  });

  it("restricts the new RPC and closes the caller-limit and direct table write paths", async () => {
    for (const role of ["anon","authenticated","service_role"]) {
      const {rows} = await pool.query(`select
        has_function_privilege($1,'public.treasury_reserve_policy_exposure(text,integer,text,text,text,text,numeric)','execute') as rpc,
        has_function_privilege($1,'public.treasury_reserve_exposure(text,text,text,text,numeric,numeric,numeric)','execute') as legacy,
        has_table_privilege($1,'public.treasury_exposure_reservations','insert,update,delete,truncate') as writable`,[role]);
      expect(rows[0]).toEqual({rpc: role==="service_role",legacy:false,writable:false});
    }
  });

  it("returns one reservation on concurrent retries and prevents rekeying an active intent", async () => {
    const b = await budget("retry");
    const args = {...b, amountUsd:20, intentId:"order", idempotencyKey:"original"};
    const [a,bis] = await Promise.all([adapter.reserveExposure(args),adapter.reserveExposure(args)]);
    expect(a.id).toBe(bis.id);
    await expect(adapter.reserveExposure({...args,amountUsd:21})).rejects.toThrow(/conflict/);
    await expect(adapter.reserveExposure({...args,idempotencyKey:"other"})).rejects.toThrow(/conflict/);
    const updated = await budget("retry",110);
    await expect(adapter.reserveExposure({...args,...updated})).rejects.toThrow(/conflict/);
    expect((await pool.query("select id from treasury_exposure_reservations where wallet='retry'")).rowCount).toBe(1);
  });

  it("shares daily capacity between policies on one wallet when session caps are absent", async () => {
    const first = {...policy, id:"shared1",wallet:"shared",dailyExposureUsd:100};
    const input = {wallet:first.wallet,policyVersion:1,amountUsd:60,sessionId:"s",intentId:"one",idempotencyKey:"k1"};
    await adapter.putPolicy(first,"admin");
    await adapter.putPolicy({...first,id:"shared2"},"admin");
    await adapter.reserveExposure({...input,policyId:"shared1"});
    await expect(adapter.reserveExposure({...input,policyId:"shared2",intentId:"two",idempotencyKey:"k2"}))
      .rejects.toThrow(/limit/);
  });

  it("rejects a wrong policy binding and rolls back consumption after a policy update", async () => {
    const b = await budget("versioned");
    const r = await adapter.reserveExposure({...b,amountUsd:20,intentId:"ord",idempotencyKey:"k"});
    const intent = {intentId:r.intent_id,wallet:r.wallet,policyId:b.policyId,inputMint:"USDC",outputMint:"SOL",
      amount:"1",quoteResponse:{},transactionMessageDigest:"d".repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()};
    const args = {intent,reservationId:r.id,amountUsd:20};
    await expect(adapter.createApproval({...args,intent:{...intent,policyId:"other"}})).rejects.toThrow(/conflict/);
    const approval = await adapter.createApproval(args);
    await adapter.decideApproval({id:approval.id,status:"approved",verifiedOperatorId:"approver"});
    await budget("versioned",90);
    await expect(adapter.consumeApproval({approvalId:approval.id,currentIntent:intent,verifiedOperatorId:"approver"}))
      .rejects.toThrow(/conflict/);
    expect((await pool.query("select status from treasury_exposure_reservations where id=$1",[r.id])).rows[0].status).toBe("reserved");
    expect((await pool.query("select status from treasury_bound_approvals where id=$1",[approval.id])).rows[0].status).toBe("approved");
  });

  it("blocks prior-day approval and retries while keeping rejection available", async () => {
    const b = await budget("rollover");
    const request = {...b,amountUsd:70,intentId:"yesterday",idempotencyKey:"old"};
    const r = await adapter.reserveExposure(request);
    const approval = await adapter.createApproval({intent:{intentId:r.intent_id,wallet:r.wallet,policyId:b.policyId,
      inputMint:"USDC",outputMint:"SOL",amount:"1",quoteResponse:{},transactionMessageDigest:"e".repeat(64),
      expiresAt:new Date(Date.now()+60000).toISOString()},reservationId:r.id,amountUsd:70});
    await pool.query("update treasury_exposure_reservations set utc_day=utc_day-1 where id=$1",[r.id]);
    await expect(adapter.reserveExposure(request)).rejects.toThrow(/conflict/);
    const decision = {id:approval.id,verifiedOperatorId:"approver"};
    await expect(adapter.decideApproval({...decision,status:"approved"})).rejects.toThrow(/conflict/);
    await adapter.reserveExposure({...request,intentId:"today",idempotencyKey:"new"});
    expect((await adapter.decideApproval({...decision,status:"rejected"})).status).toBe("rejected");
  });

  it("prevents replay, changed intent, duplicate keys and forged approvals", async () => {
    const base = {...await budget("bound"),intentId:"i",amountUsd:40,idempotencyKey:"same"};
    const r = await adapter.reserveExposure(base);
    expect((await adapter.reserveExposure(base)).id).toBe(r.id);
    await expect(adapter.reserveExposure({...base,sessionId:"different"})).rejects.toThrow();
    await expect(adapter.reserveExposure({...base,intentId:"different"})).rejects.toThrow();
    const currentIntent = {intentId:"i",wallet:"bound",policyId:base.policyId,inputMint:"USDC",outputMint:"SOL",
      amount:"100",quoteResponse:{price:10},transactionMessageDigest:"a".repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()};
    const approval = await adapter.createApproval({intent:currentIntent,reservationId:r.id,amountUsd:40});
    await expect(adapter.createApproval({intent:currentIntent,reservationId:r.id,amountUsd:40})).rejects.toThrow(/conflict/);
    await expect(adapter.releaseReservation(r.id)).rejects.toThrow(/conflict/);
    const approvalId = approval.id;
    await adapter.decideApproval({id:approvalId,status:"approved",verifiedOperatorId:"operator"});
    const consume = {approvalId,currentIntent,verifiedOperatorId:"operator"};
    await expect(adapter.consumeApproval({...consume,verifiedOperatorId:"other"})).rejects.toThrow();
    await expect(adapter.consumeApproval({...consume,currentIntent:{...currentIntent,amount:"200"}})).rejects.toThrow();
    const attempts = await Promise.allSettled([adapter.consumeApproval(consume),adapter.consumeApproval(consume)]);
    expect(attempts.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect((await pool.query("select status from treasury_exposure_reservations where id=$1",[r.id])).rows[0].status).toBe("committed");
    await expect(adapter.reserveExposure({...base,intentId:"next",idempotencyKey:"next",amountUsd:31})).rejects.toThrow(/limit/);
    await expect(adapter.reserveExposure({...base,sessionId:"another",intentId:"next",idempotencyKey:"next",amountUsd:61})).rejects.toThrow(/limit/);
  });

  it("releases reserved exposure on rejection", async () => {
    const r = await adapter.reserveExposure({...await budget("reject"),intentId:"i2",amountUsd:40,idempotencyKey:"k"});
    const approval = await adapter.createApproval({intent:{intentId:"i2",wallet:"reject",policyId:"budget-reject",inputMint:"A",
      outputMint:"B",amount:"1",quoteResponse:{},transactionMessageDigest:"b".repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()},
      reservationId:r.id,amountUsd:40});
    await adapter.decideApproval({id:approval.id,status:"rejected",verifiedOperatorId:"operator"});
    expect((await pool.query("select status from treasury_exposure_reservations where id=$1",[r.id])).rows[0].status).toBe("released");
  });

  it("releases abandoned reservations and expired approved bindings exactly once", async () => {
    const input = {...await budget("release",50),intentId:"t",amountUsd:40,idempotencyKey:"first"};
    const orphan = await adapter.reserveExposure(input);
    await adapter.releaseReservation(orphan.id);
    await expect(adapter.releaseReservation(orphan.id)).rejects.toThrow();
    const r = await adapter.reserveExposure({...input,idempotencyKey:"second"});
    const a = await adapter.createApproval({intent:{intentId:"t",wallet:"release",policyId:input.policyId,inputMint:"A",
      outputMint:"B",amount:"1",quoteResponse:{},transactionMessageDigest:"b".repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()},
      reservationId:r.id,amountUsd:40});
    await adapter.decideApproval({id:a.id,status:"approved",verifiedOperatorId:"operator"});
    await pool.query("update treasury_bound_approvals set expires_at = now() - interval '1 minute' where id=$1",[a.id]);
    expect(await adapter.expireApprovals()).toBe(1);
    expect(await adapter.expireApprovals()).toBe(0);
    expect((await pool.query("select status from treasury_exposure_reservations where id=$1",[r.id])).rows[0].status).toBe("released");
  });
});
