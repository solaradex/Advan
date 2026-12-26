import { createHash } from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { USDC_MAINNET_MINT, WSOL_MINT } from "../src/constants.js";
import { createSolanaRpc } from "../src/solana/rpc.js";
import { buildSwapTx } from "../src/tools/buildSwap.js";
import { transactionMessageDigest } from "../src/treasury/executionGuard.js";
import { FakeJupiter, REFERRAL, REFERRAL_TOKEN_ACCOUNT as fee, orderResponse, testConfig, toolContext } from "./helpers.js";
import { encodeUnsignedTransaction as encode } from "./transactionFixture.js";

const input = { taker: REFERRAL, inputMint: WSOL_MINT, outputMint: USDC_MAINNET_MINT, amount: "100000000" };
const signers = [REFERRAL];
const basic = { signers, writable: [fee] };
const legacy = encode(basic);
const message = Buffer.from(legacy, "base64");
const table = { address: WSOL_MINT, writable: [0], readonly: [] };
const v0 = encode({ signers, tables: [table], instructions: [{ program: 1, accounts: [0, 2] }] });

function context(transaction: string) {
  return toolContext(testConfig(), new FakeJupiter(orderResponse({ transaction })));
}

function change(offset: number, byte: number) {
  const copy = Buffer.from(message);
  copy[offset] = byte;
  return copy.toString("base64");
}

function lookup(address: string, deactivation = 0xffffffffffffffffn) {
  const bytes = Buffer.alloc(56 + 32);
  bytes.writeUInt32LE(1);
  bytes.writeBigUInt64LE(deactivation, 4);
  bytes.writeBigUInt64LE(12n, 12);
  bytes.set(getBase58Encoder().encode(address), 56);
  return { owner: "AddressLookupTab1e1111111111111111111111111", executable: false, data: [bytes.toString("base64"), "base64"] };
}

function withTables(transaction: string, rows: unknown[], slot = 13) {
  const ctx = context(transaction);
  const fetcher = vi.fn(async (_url: unknown, options?: RequestInit) => {
    if (!options?.body) throw new Error("Missing RPC request");
    return Response.json({ result: { context: { slot }, value: rows } });
  });
  ctx.rpc = createSolanaRpc("https://rpc.invalid", 1000, fetcher);
  return { ctx, fetcher };
}

describe("unsigned swap message structure", () => {
  it.each([
    ["empty instructions", encode({ ...basic, instructions: [] })],
    ["payer as program", encode({ ...basic, instructions: [{ program: 0, accounts: [0, 1] }] })],
    ["invalid program", encode({ ...basic, instructions: [{ program: 3, accounts: [0, 1] }] })],
    ["invalid later account", encode({ ...basic, instructions: [{ program: 2, accounts: [0, 1] }, { program: 2, accounts: [3] }] })],
    ["duplicate keys", encode({ ...basic, readonly: [fee] })],
    ["loaded program", encode({ ...basic, tables: [table], instructions: [{ program: 3, accounts: [0, 1] }] })],
    ["duplicate loaded index", encode({ ...basic, tables: [{ ...table, readonly: [0] }] })],
    ["empty table reference", encode({ ...basic, tables: [{ ...table, writable: [] }] })],
    ["duplicate table reference", encode({ ...basic, tables: [table, table] })],
    ["readonly payer", change(66, 1)],
    ["invalid readonly count", change(67, 3)],
    ["wrong signature count", change(65, 2)],
    ["unsupported version", change(65, 130)],
    ["trailing bytes", Buffer.concat([message, Buffer.from([1])]).toString("base64")],
    ["truncated data", message.subarray(0, -1).toString("base64")],
    ["oversized packet", Buffer.alloc(1233).toString("base64")],
    ["extra padding", legacy + "="],
    ["invalid base64", " " + legacy],
  ])("rejects %s before handoff or digest", async (_, tx) => {
    const ctx = context(tx);
    await expect(buildSwapTx(input, ctx)).rejects.toMatchObject({ code: "guard" });
    expect(() => transactionMessageDigest(tx)).toThrow(/Unable to decode/);
    expect(JSON.stringify(ctx.log.events)).not.toContain(tx);
  });

  it("does not bind a signed message as unsigned", () => {
    expect(() => transactionMessageDigest(change(1, 1))).toThrow(/Unable to decode/);
  });

  it("binds the exact decoded bytes for legacy and v0", async () => {
    for (const tx of [legacy, v0]) {
      const { ctx, fetcher } = withTables(tx, [lookup(fee)]);
      const result = await buildSwapTx(input, ctx);
      const digest = createHash("sha256").update(Buffer.from(tx, "base64").subarray(65)).digest("hex");
      expect(result.treasuryBinding.transactionMessageDigest).toBe(digest);
      expect(transactionMessageDigest(tx.replace(/=+$/, ""))).toBe(digest);
      expect(fetcher).toHaveBeenCalledTimes(tx === legacy ? 0 : 1);
    }
  });

  it("requires an actual instruction reference to the taker", async () => {
    const tx = encode({ ...basic, instructions: [{ program: 2, accounts: [1] }] });
    await expect(buildSwapTx(input, context(tx))).rejects.toMatchObject({ code: "guard" });
  });

  it("checks RFQ co-signing even with a different router name", async () => {
    const tx = encode({ signers: [REFERRAL, WSOL_MINT], writable: [fee] });
    const ctx = toolContext(testConfig(), new FakeJupiter(orderResponse({ transaction: tx, swapType: "rfq" })));
    await expect(buildSwapTx({ ...input, selfBroadcast: true }, ctx)).rejects.toMatchObject({ code: "upstream" });
  });

  it.each([
    ["unused", encode({ ...basic, instructions: [{ program: 2, accounts: [0] }] })],
    ["read-only", encode({ signers, readonly: [fee] })],
    ["unused lookup", encode({ signers, tables: [table] })],
    ["read-only lookup", encode({ signers, tables: [{ ...table, writable: [], readonly: [0] }],
      instructions: [{ program: 1, accounts: [0, 2] }] })],
  ])("does not count an %s referral account", async (_, tx) => {
    await expect(buildSwapTx(input, withTables(tx, [lookup(fee)]).ctx)).rejects.toMatchObject({ code: "fee_check_failure" });
  });

  it("orders all loaded writable keys before loaded read-only keys in one RPC snapshot", async () => {
    const tx = encode({ signers, tables: [{ ...table, writable: [], readonly: [0] }, { ...table, address: USDC_MAINNET_MINT }],
      instructions: [{ program: 1, accounts: [0, 2] }] });
    const { ctx, fetcher } = withTables(tx, [lookup(WSOL_MINT), lookup(fee)]);
    expect((await buildSwapTx(input, ctx)).referralAccountInTransaction).toBe("present");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      method: "getMultipleAccounts",
      params: [[WSOL_MINT, USDC_MAINNET_MINT], { encoding: "base64", commitment: "confirmed" }],
    });
  });

  it.each([
    ["missing", [null]], ["short response", []], ["wrong owner", [{ ...lookup(fee), owner: REFERRAL }]],
    ["malformed", [{ ...lookup(fee), data: ["AA==", "base64"] }]],
    ["executable", [{ ...lookup(fee), executable: true }]],
    ["deactivating", [lookup(fee, 13n)]],
    ["duplicate resolved address", [lookup(REFERRAL)]],
  ])("withholds bytes for a %s table even with a static referral", async (_, rows) => {
    const tx = encode({ ...basic, tables: [table] });
    await expect(buildSwapTx(input, withTables(tx, rows).ctx)).rejects.toThrow();
  });

  it("does not accept a future table snapshot", async () => {
    await expect(buildSwapTx(input, withTables(v0, [lookup(fee)], 11).ctx)).rejects.toMatchObject({ code: "upstream" });
  });

  it("withholds the transaction on RPC failure even in fee warning mode", async () => {
    const ctx = toolContext(testConfig({ FEE_CHECK_MODE: "warn" }), new FakeJupiter(orderResponse({ transaction: v0 })));
    ctx.rpc = createSolanaRpc("https://rpc.invalid", 1000, async () => { throw new Error("private RPC details"); });
    await expect(buildSwapTx(input, ctx)).rejects.toMatchObject({
      code: "upstream", message: "Unable to verify Solana address lookup tables",
    });
    expect(JSON.stringify(ctx.log.events)).not.toContain("private RPC details");
  });

  it("rejects an index outside the active table prefix", async () => {
    await expect(buildSwapTx(input, withTables(v0, [lookup(fee)], 12).ctx)).rejects.toThrow();
    const tx = encode({ ...basic, tables: [{ ...table, writable: [1] }] });
    await expect(buildSwapTx(input, withTables(tx, [lookup(fee)]).ctx)).rejects.toThrow();
  });
});
