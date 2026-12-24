import { afterEach, describe, expect, it, vi } from "vitest";
import { TreasuryPgAdapter } from "../src/treasury/postgres.js";

const db = (key = "sb_secret_test") => new TreasuryPgAdapter({
  supabaseUrl: "https://example.supabase.co", serviceRoleKey: key,
});

afterEach(() => vi.restoreAllMocks());

describe("Treasury PostgREST transport", () => {
  it("rejects missing, public and misdirected credentials", () => {
    for (const key of ["  ", "sb_publishable_test"]) expect(() => db(key)).toThrow();
    expect(() => new TreasuryPgAdapter({supabaseUrl: "http://example.net", serviceRoleKey: "test"})).toThrow();
  });

  it("passes policy IDs through JSON, never through URL filters", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(null));
    expect(await db().getPolicy("p1&select=*")).toBeNull();
    expect(spy).toHaveBeenCalledWith("https://example.supabase.co/rest/v1/rpc/treasury_get_policy", expect.objectContaining({
      method: "POST", redirect: "error", body: JSON.stringify({p_id: "p1&select=*"}),
    }));
  });

  it("supports legacy service role JWTs", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([]));
    await db("legacy.jwt.test").listReviews(5,0);
    expect(spy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ apikey: "legacy.jwt.test", Authorization: "Bearer legacy.jwt.test" }),
    }));
  });
});
