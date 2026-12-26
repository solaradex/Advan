import { getBase58Encoder } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { TOKEN_PROGRAM_ID as token, USDC_MAINNET_MINT as usdc, WSOL_MINT as sol } from "../src/constants.js";
import { createSolanaRpc } from "../src/solana/rpc.js";
import { previewDirectRouteWithAccounts } from "../src/treasury/routePreview.js";
import { checkPoolSnapshot, checkRemaining } from "../src/treasury/raydiumAccounts.js";
import { encodeUnsignedTransaction as encode } from "./transactionFixture.js";

const wallet = "DzZWrUzYJr42qyoy1ptbbC1XRWxJ1sCHYcp5A1gcAf3q";
const source = "9xbWG5eSCLPpYryeSoZE2TkwsjTtEe1NiqbvSCHoFtN9";
const destination = "BGHXyAFZv9vBaMN5wdhYdLbyS8sfeD9YraXkSCtuEM3W";
const jup = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const event = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
const amm = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const pool = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const authority = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
const coin = "DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz";
const pc = "HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz";
const terms = { wallet, inputMint: sol, outputMint: usdc, inAmount: "9007199254740993",
  quotedOutAmount: "10000001", minimumOutAmount: "9950000", slippageBps: 50, platformFeeBps: 0 };
const accounts = [0, 1, 2, 6, 7, 8, 8, 10, 9, 10, 11, 8, 3, 12, 4, 5, 1, 2, 0];
function packet(indices = accounts, fee = 0) {
  const data = Buffer.from("bb64facc31c4af1401000000000020008196980000000000320000000000010000000710270001", "hex");
  data.writeUInt16LE(fee, 26);
  return encode({ signers: [wallet], writable: [source, destination, pool, coin, pc],
    readonly: [sol, usdc, token, event, jup, amm, authority],
    instructions: [{ program: 10, accounts: indices, data: [...data] }] });
}

const put = (b: Buffer, off: number, address: string) => b.set(getBase58Encoder().encode(address), off);
function spl(mint: string, owner: string) {
  const b = Buffer.alloc(165);
  put(b, 0, mint);
  put(b, 32, owner);
  b.writeBigUInt64LE(BigInt(terms.inAmount), 64);
  b[108] = 1;
  if (mint === sol) b[109] = 1;
  return b;
}
function mint(decimals: number) {
  const b = Buffer.alloc(82);
  b[44] = decimals;
  b[45] = 1;
  return b;
}
function snapshot() {
  const state = Buffer.alloc(752);
  state[0] = 6;
  state[8] = 254;
  state[32] = 9;
  state[40] = 6;
  [coin, pc, sol, usdc].forEach((id, i) => put(state, 336 + 32 * i, id));
  const loader = Buffer.alloc(36);
  loader[0] = 2;
  return [
    { owner: "BPFLoaderUpgradeab1e11111111111111111111111", bytes: loader, executable: true },
    { owner: amm, bytes: state, executable: false },
    ...[mint(9), mint(6), spl(sol, authority), spl(usdc, authority), spl(sol, wallet), spl(usdc, wallet)]
      .map(bytes => ({ owner: token, bytes, executable: false })),
  ];
}
function fixture(rows = snapshot(), slot = 500) {
  const fetcher = vi.fn(async (_url: unknown, _opts?: RequestInit) => Response.json({
    result: { context: { slot }, value: rows.map(({ bytes, ...rest }) => ({
      ...rest, data: [bytes.toString("base64"), "base64"],
    })) },
  }));
  return { fetcher, rpc: createSolanaRpc("https://test.invalid", 5000, fetcher) };
}

describe("direct route account preview", () => {
  it("reads one confirmed snapshot and never releases or authorizes", async () => {
    const { rpc, fetcher } = fixture();
    const result = await previewDirectRouteWithAccounts(packet(), terms, rpc, 499);
    expect(result).toMatchObject({ slot: 500, walletAccountsChecked: true, authorized: false, pool });
    expect(result).not.toHaveProperty("transaction");
    expect(result).not.toHaveProperty("unverifiedRemainingAccounts");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      method: "getMultipleAccounts", params: [[amm, pool, sol, usdc, coin, pc, source, destination],
        { commitment: "confirmed", minContextSlot: 499, encoding: "base64" }],
    });
  });
  it("keeps pool-only diagnostics separate", async () => {
    await expect(checkPoolSnapshot(fixture(snapshot().slice(0, 6)).rpc, 0))
      .resolves.toMatchObject({ walletAccountsChecked: false, authorized: false });
  });
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])("requires exact remaining position and permissions %i", async i => {
    const { rpc, fetcher } = fixture();
    const changed = [...accounts];
    changed[10 + i] = 9;
    await expect(previewDirectRouteWithAccounts(packet(changed), terms, rpc, 500)).rejects.toThrow("privileges");
    expect(fetcher).not.toHaveBeenCalled();
    const flags = [false, false, true, false, true, true, true, true, true];
    flags[i] = !flags[i];
    expect(() => checkRemaining([amm, token, pool, authority, coin, pc, source, destination, wallet],
      flags, wallet, source, destination)).toThrow("privileges");
  });
  it.each([accounts.slice(0,-1), [...accounts, 5]].map(indices => ({ indices })))("refuses unexpected length", async ({ indices }) => {
    await expect(previewDirectRouteWithAccounts(packet(indices), terms, fixture().rpc, 500)).rejects.toThrow("privileges");
  });
  it("withholds fee layouts pending recipient verification", async () => {
    await expect(previewDirectRouteWithAccounts(packet(accounts, 100), { ...terms, platformFeeBps: 100 },
      fixture().rpc, 500)).rejects.toThrow("Fee-bearing");
  });
  it.each([
    ["program", 0, 0], ["pool disabled", 1, 0], ["nonce", 1, 8], ["different vault", 1, 336],
    ["different pool mint", 1, 432], ["mint decimals", 2, 44], ["uninitialized mint", 3, 45],
    ["vault authority", 4, 32], ["vault mint", 5, 0], ["source mint", 6, 0], ["source owner", 6, 32],
    ["destination owner", 7, 32], ["destination mint", 7, 0], ["delegate", 6, 72],
    ["native flag", 6, 109], ["close authority", 7, 129], ["insufficient raw balance", 6, 64],
  ] as const)("rejects invalid %s", async (_, i, offset) => {
    const rows = snapshot();
    rows[i].bytes[offset] ^= 1;
    await expect(previewDirectRouteWithAccounts(packet(), terms, fixture(rows).rpc, 500)).rejects.toMatchObject({ code: "guard" });
  });
  it.each([4, 5, 6, 7])("refuses frozen or foreign token data %i", async i => {
    const rows = snapshot();
    rows[i].bytes[108] = 2;
    await expect(previewDirectRouteWithAccounts(packet(), terms, fixture(rows).rpc, 500)).rejects.toThrow("SPL");
    rows[i].bytes[108] = 1;
    rows[i].owner = amm;
    await expect(previewDirectRouteWithAccounts(packet(), terms, fixture(rows).rpc, 500)).rejects.toThrow("SPL");
  });
  it("rejects stale, missing or failed reads without revealing the endpoint", async () => {
    for (const rpc of [fixture(snapshot(), 499).rpc, fixture(snapshot().slice(1)).rpc,
      createSolanaRpc("https://test.invalid", 1000, async () => Response.json({ result: {context:{slot:500}, value:Array(8).fill(null)} })),
      createSolanaRpc("https://test.invalid", 1000, async () => { throw new Error("private"); })]) {
      await expect(previewDirectRouteWithAccounts(packet(), terms, rpc, 500)).rejects.toMatchObject({
        code: "upstream", message: "Unable to read the complete Solana route account snapshot",
      });
    }
  });
});
