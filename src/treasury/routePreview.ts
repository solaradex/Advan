import { checkPoolSnapshot, checkRemaining } from "./raydiumAccounts.js";
import { TOKEN_PROGRAM_ID } from "../constants.js";
import { GuardError } from "../errors.js";
import { associatedTokenAddress } from "../jupiter/referralPda.js";
import type { SolanaRpc } from "../solana/rpc.js";
import { assertSwapSigners, inspectUnsignedTransaction, resolveSwapAccounts } from "../solana/unsignedTx.js";

const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const EVENT_AUTHORITY = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
const ROUTE_V2 = Buffer.from("bb64facc31c4af14", "hex");

interface RouteExpectation {
  wallet: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  quotedOutAmount: string;
  minimumOutAmount: string;
  slippageBps: number;
  platformFeeBps: number;
}

// Jupiter V6 route_v2. Only one fixed-width Raydium step (variant 7).
// Reject other layouts instead of reading a prefix as a complete route.
function readDirectRoute(bytes: Uint8Array) {
  const data = Buffer.from(bytes);
  if (data.length !== 39 || !data.subarray(0, 8).equals(ROUTE_V2) ||
      data.readUInt32LE(30) !== 1 || data[34] !== 7 ||
      data.readUInt16LE(35) !== 10_000 || data[37] !== 0 || data[38] !== 1) {
    throw new GuardError("Unsupported Jupiter route plan");
  }
  const input = data.readBigUInt64LE(8);
  const quoted = data.readBigUInt64LE(16);
  const slippageBps = data.readUInt16LE(24);
  const platformFeeBps = data.readUInt16LE(26);
  const positiveSlippageBps = data.readUInt16LE(28);
  if (!input || !quoted || slippageBps >= 10_000 || platformFeeBps >= 10_000 || positiveSlippageBps !== 0) {
    throw new GuardError("Unsupported route amounts or fees");
  }
  const floor = quoted * BigInt(10_000 - slippageBps) / 10_000n;
  if (!floor) throw new GuardError("Route minimum rounds to zero");
  return {
    inAmount: input.toString(), quotedOutAmount: quoted.toString(),
    minimumOutAmount: floor.toString(), slippageBps, platformFeeBps,
  };
}

/**
 * Internal comparison only. Callers must supply independent expectations.
 * Address derivation cannot establish current ownership or CPI effects.
 * Never use a preview as approval or return transaction bytes from here.
 */
export async function previewDirectRoute(
  base64: string, expectation: Readonly<RouteExpectation>, rpc: Pick<SolanaRpc, "getLookupTables">,
) {
  return (await inspectRoute(base64, expectation, rpc)).preview;
}

// Internal only. An independently observed minimum slot bounds snapshot age.
export async function previewDirectRouteWithAccounts(
  base64: string, expectation: Readonly<RouteExpectation>,
  rpc: Pick<SolanaRpc, "getLookupTables" | "readRouteAccounts">, minContextSlot: number,
) {
  const expected = { ...expectation };
  const { preview, roles } = await inspectRoute(base64, expected, rpc);
  const { unverifiedRemainingAccounts, ...summary } = preview;
  if (preview.platformFeeBps !== 0) throw new GuardError("Fee-bearing account layouts are not verified");
  checkRemaining(unverifiedRemainingAccounts, roles, expected.wallet, preview.source, preview.destination);
  const snapshot = await checkPoolSnapshot(rpc, minContextSlot, {
    wallet: expected.wallet, input: expected.inputMint, output: expected.outputMint,
    source: preview.source, destination: preview.destination, amount: BigInt(preview.inAmount),
  });
  return { ...summary, ...snapshot, authorized: false as const };
}

async function inspectRoute(
  base64: string, expectation: Readonly<RouteExpectation>, rpc: Pick<SolanaRpc, "getLookupTables">,
) {
  const expected = { ...expectation };
  const tx = inspectUnsignedTransaction(base64);
  assertSwapSigners(tx, { taker: expected.wallet, jupiterz: false });
  const [ix] = tx.instructions;
  if (tx.instructions.length !== 1 || tx.staticAccounts[ix.programIndex] !== JUPITER) {
    throw new GuardError("Expected a single Jupiter instruction");
  }
  const terms = readDirectRoute(ix.data);
  if (terms.inAmount !== expected.inAmount || terms.quotedOutAmount !== expected.quotedOutAmount ||
      terms.minimumOutAmount !== expected.minimumOutAmount || terms.slippageBps !== expected.slippageBps ||
      terms.platformFeeBps !== expected.platformFeeBps) {
    throw new GuardError("Encoded Jupiter terms differ from expected terms");
  }

  const indices = ix.accountIndices;
  if (indices.length < 10 || indices[0] !== 0 ||
      !tx.writable.has(indices[1]) || !tx.writable.has(indices[2]) ||
      [3, 4, 5, 6, 8].some(pos => tx.writable.has(indices[pos]))) {
    throw new GuardError("Unexpected Jupiter account roles");
  }
  const keys = await resolveSwapAccounts(tx, rpc);
  const accounts = indices.map(i => keys[i]);
  // An omitted optional destination uses the program ID as its placeholder.
  if (expected.inputMint === expected.outputMint || accounts[3] !== expected.inputMint ||
      accounts[4] !== expected.outputMint || accounts[5] !== TOKEN_PROGRAM_ID ||
      accounts[6] !== TOKEN_PROGRAM_ID || accounts[7] !== JUPITER ||
      accounts[8] !== EVENT_AUTHORITY || accounts[9] !== JUPITER) {
    throw new GuardError("Unsupported Jupiter accounts or mint pair");
  }
  const [source, destination] = await Promise.all([
    associatedTokenAddress(expected.wallet, accounts[3], TOKEN_PROGRAM_ID),
    associatedTokenAddress(expected.wallet, accounts[4], TOKEN_PROGRAM_ID),
  ]);
  if (accounts[1] !== source || accounts[2] !== destination) {
    throw new GuardError("Source or destination differs from the wallet's associated token account");
  }
  const preview = {
    kind: "route_preview" as const, authorized: false as const, messageDigest: tx.messageDigest,
    ...terms, source, destination, unverifiedRemainingAccounts: accounts.slice(10),
  };
  return { preview, roles: indices.slice(10).map(i => tx.writable.has(i)) };
}
