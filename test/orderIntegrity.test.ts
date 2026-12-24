import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { USDC_MAINNET_MINT, WSOL_MINT } from "../src/constants.js";
import { createApp } from "../src/http/app.js";
import { createJupiterClient } from "../src/jupiter/client.js";
import { createMcpServer } from "../src/mcp/server.js";
import { encodeUnsignedTransaction } from "../src/solana/unsignedTx.js";
import { buildSwapTx } from "../src/tools/buildSwap.js";
import { getQuote } from "../src/tools/getQuote.js";
import { FakeJupiter, REFERRAL, REFERRAL_TOKEN_ACCOUNT, orderResponse, testConfig, toolContext } from "./helpers.js";

const quote = { inputMint: WSOL_MINT, outputMint: USDC_MAINNET_MINT, amount: "100000000", slippageBps: 50 };
const swap = { ...quote, taker: REFERRAL };
const transaction = encodeUnsignedTransaction({ signers: [REFERRAL], writable: [REFERRAL_TOKEN_ACCOUNT] });
const order = { ...orderResponse({ transaction }), swapMode: "ExactIn", taker: REFERRAL };

function context(overrides: Record<string, unknown>) {
  const jupiter = createJupiterClient({
    baseUrl: "https://jupiter.invalid", timeoutMs: 1000,
    fetchImpl: async () => Response.json({ ...order, ...overrides }),
  });
  return toolContext(testConfig({ MAX_TRADE_USD: "off" }), jupiter);
}

describe("Jupiter order integrity", () => {
  it.each([
    ["missing input", { inputMint: undefined }],
    ["changed input", { inputMint: REFERRAL }],
    ["changed output", { outputMint: REFERRAL }],
    ["different taker", { taker: USDC_MAINNET_MINT }],
    ["missing taker", { taker: null }],
    ["wrong mode", { swapMode: "ExactOut" }],
    ["missing mode", { swapMode: undefined }],
    ["different amount", { inAmount: "100000001" }],
    ["scientific notation", { inAmount: "1e8" }],
    ["zero output", { outAmount: "0" }],
    ["missing threshold", { otherAmountThreshold: null }],
    ["weaker minimum", { otherAmountThreshold: "9949999" }],
    ["impossible minimum", { otherAmountThreshold: "10000001" }],
    ["negative slippage", { slippageBps: -1 }],
    ["missing slippage", { slippageBps: undefined }],
    ["malformed slippage", { slippageBps: "0x32" }],
    ["fractional slippage", { slippageBps: 49.5 }],
    ["wider slippage", { slippageBps: 51 }],
  ] as const)("withholds the transaction for %s", async (_, overrides) => {
    const ctx = context(overrides);
    await expect(buildSwapTx(swap, ctx)).rejects.toMatchObject({ code: "upstream", status: 502, message: /^Jupiter / });
    expect(JSON.stringify(ctx.log.events)).not.toContain(transaction);
  });

  it("accepts a matching exact input and tighter slippage", async () => {
    const ctx = context({ slippageBps: 25, otherAmountThreshold: "9975000" });
    await expect(buildSwapTx({ ...swap, amount: "0100000000" }, ctx)).resolves.toMatchObject({ transaction });
  });

  it("preserves a zero slippage request", async () => {
    await expect(buildSwapTx({ ...swap, slippageBps: 0 }, context({}))).rejects.toMatchObject({ code: "upstream" });
    const exact = context({ slippageBps: 0, otherAmountThreshold: order.outAmount });
    await expect(buildSwapTx({ ...swap, slippageBps: 0 }, exact)).resolves.toMatchObject({ transaction });
  });

  it("accepts a quote without a taker and rounds only to a whole base unit", async () => {
    const ctx = context({ taker: null, transaction: null, outAmount: "10000001", otherAmountThreshold: "9950000" });
    await expect(getQuote(quote, ctx)).resolves.toMatchObject({ transaction: null, outAmount: "10000001" });
  });

  it("uses the server ceiling when no slippage is requested", async () => {
    const ctx = context({ slippageBps: 301, otherAmountThreshold: "9699000" });
    await expect(buildSwapTx({ ...swap, slippageBps: undefined }, ctx)).rejects.toMatchObject({ code: "guard" });
  });

  it("compares quote quantities beyond the safe integer range without rounding", async () => {
    const ctx = context({ inAmount: "9007199254740993", taker: null, transaction: null });
    await expect(getQuote({ ...quote, amount: "9007199254740992" }, ctx)).rejects.toMatchObject({ code: "upstream" });
  });

  it("treats a malformed amount as invalid input before contacting Jupiter", async () => {
    const jupiter = new FakeJupiter(order);
    await expect(buildSwapTx({ ...swap, amount: "1.2" }, toolContext(testConfig(), jupiter)))
      .rejects.toMatchObject({ code: "validation", status: 400 });
    expect(jupiter.calls).toHaveLength(0);
  });

  it("checks the second order after a referral retry", async () => {
    const first = { ...order, feeMint: USDC_MAINNET_MINT, feeBps: 2, referralAccount: null };
    const jupiter = new FakeJupiter({ ...first, inAmount: "900000000" });
    jupiter.queue = [first];
    await expect(buildSwapTx(swap, toolContext(testConfig(), jupiter))).rejects.toMatchObject({ code: "upstream" });
    expect(jupiter.calls).toHaveLength(2);
  });

  it("withholds mismatched orders over HTTP", async () => {
    const server = createServer(createApp({ ctx: context({ outputMint: REFERRAL }), x402: null }));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const r = await fetch("http://127.0.0.1:" + address.port + "/v1/build_swap_tx", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(swap),
      });
      expect(r.status).toBe(502);
      expect(await r.json()).toEqual({ code: "upstream", error: expect.any(String) });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("withholds mismatched orders over MCP", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    const server = createMcpServer(context({ inAmount: "100000001" }), null);
    try {
      await server.connect(b);
      await client.connect(a);
      const result = await client.callTool({ name: "build_swap_tx", arguments: swap });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("upstream");
      expect(JSON.stringify(result)).not.toContain(transaction);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
