import { describe, expect, it, vi } from "vitest";
import { TOKEN_PROGRAM_ID, USDC_MAINNET_MINT, WSOL_MINT } from "../src/constants.js";
import { previewDirectRoute } from "../src/treasury/routePreview.js";
import { encodeUnsignedTransaction as encode } from "./transactionFixture.js";

const wallet = "DzZWrUzYJr42qyoy1ptbbC1XRWxJ1sCHYcp5A1gcAf3q";
const source = "9xbWG5eSCLPpYryeSoZE2TkwsjTtEe1NiqbvSCHoFtN9";
const destination = "BGHXyAFZv9vBaMN5wdhYdLbyS8sfeD9YraXkSCtuEM3W";
const program = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const event = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
const other = "18LeLp3B8yGctKtWKAXXqdB6Lf1GxmEa2fRL5xxa1ta";
const terms = {
  wallet, inputMint: WSOL_MINT, outputMint: USDC_MAINNET_MINT,
  inAmount: "9007199254740993", quotedOutAmount: "10000001", minimumOutAmount: "9950000",
  slippageBps: 50, platformFeeBps: 100,
};
// Synthetic Borsh payload. The input exceeds Number.MAX_SAFE_INTEGER.
const data = [...Buffer.from("bb64facc31c4af1401000000000020008196980000000000320064000000010000000710270001", "hex")];
const parts = {
  signers: [wallet], writable: [source, destination],
  readonly: [WSOL_MINT, USDC_MAINNET_MINT, TOKEN_PROGRAM_ID, event, program, other],
};
const ix = { program: 7, accounts: [0, 1, 2, 3, 4, 5, 5, 7, 6, 7, 8], data };
const packet = (instruction = ix) => encode({ ...parts, instructions: [instruction] });
const rpc = { getLookupTables: vi.fn(async () => { throw new Error("Unexpected lookup"); }) };

describe("treasury Jupiter direct route preview", () => {
  it("compares exact integers and wallet-derived ATA addresses without releasing bytes", async () => {
    const preview = await previewDirectRoute(packet(), terms, rpc);
    expect(preview).toEqual({
      kind: "route_preview", authorized: false, source, destination,
      inAmount: terms.inAmount, quotedOutAmount: terms.quotedOutAmount,
      minimumOutAmount: terms.minimumOutAmount, slippageBps: 50, platformFeeBps: 100,
      unverifiedRemainingAccounts: [other], messageDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(rpc.getLookupTables).not.toHaveBeenCalled();
  });

  it.each([
    ["wallet", other], ["inputMint", other], ["outputMint", other],
    ["inAmount", "9007199254740992"], ["quotedOutAmount", "10000000"],
    ["minimumOutAmount", "9950001"], ["slippageBps", 49], ["platformFeeBps", 99],
  ] as const)("rejects changed expected %s", async (field, value) => {
    await expect(previewDirectRoute(packet(), { ...terms, [field]: value }, rpc)).rejects.toMatchObject({ code: "guard" });
  });

  it.each([
    ["discriminator", 0, 0], ["positive slippage", 28, 1], ["step count", 30, 2],
    ["swap variant", 34, 8], ["allocation", 35, 0], ["input index", 37, 1], ["output index", 38, 2],
  ] as const)("rejects a different %s", async (_, offset, byte) => {
    const changed = [...data];
    changed[offset] = byte;
    await expect(previewDirectRoute(packet({ ...ix, data: changed }), terms, rpc)).rejects.toMatchObject({ code: "guard" });
  });

  it.each([
    ["authority", 0], ["source", 1], ["destination", 2], ["source mint", 3], ["destination mint", 4],
    ["source program", 5], ["destination program", 6], ["optional destination", 7],
    ["event authority", 8], ["program account", 9],
  ] as const)("rejects a different %s account", async (_, index) => {
    const accounts = [...ix.accounts];
    accounts[index] = 8;
    await expect(previewDirectRoute(packet({ ...ix, accounts }), terms, rpc)).rejects.toMatchObject({ code: "guard" });
  });

  it.each([
    ["wrong program", packet({ ...ix, program: 8 })],
    ["extra instruction", encode({ ...parts, instructions: [ix, ix] })],
    ["short account list", packet({ ...ix, accounts: ix.accounts.slice(0, 9) })],
    ["short data", packet({ ...ix, data: data.slice(0, -1) })],
    ["trailing bytes", packet({ ...ix, data: [...data, 0] })],
    ["different writable destination", encode({ ...parts, writable: [destination, source], instructions: [ix] })],
  ])("refuses %s", async (_, message) => {
    await expect(previewDirectRoute(message, terms, rpc)).rejects.toMatchObject({ code: "guard" });
  });

  it("checks the resolved writable destination in a versioned message", async () => {
    const tx = encode({
      signers: [wallet], writable: [source], readonly: parts.readonly.slice(0, -1),
      tables: [{ address: other, writable: [0], readonly: [] }],
      instructions: [{ program: 6, accounts: [0, 1, 8, 2, 3, 4, 4, 6, 5, 6], data }],
    });
    const getLookupTables = vi.fn(async () => [[destination]]);
    await expect(previewDirectRoute(tx, terms, { getLookupTables })).resolves.toMatchObject({ destination, authorized: false });
    expect(getLookupTables).toHaveBeenCalledExactlyOnceWith([other]);
    await expect(previewDirectRoute(tx, terms, { getLookupTables: async () => [[other]] })).rejects.toThrow("associated token account");
  });
});
