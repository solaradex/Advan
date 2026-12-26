import { getBase58Decoder } from "@solana/kit";
import { TOKEN_PROGRAM_ID, USDC_MAINNET_MINT as USDC, WSOL_MINT as SOL } from "../constants.js";
import { GuardError } from "../errors.js";
import type { SnapshotRow, SolanaRpc } from "../solana/rpc.js";

// Mainnet AMM v4 SOL/USDC only. Never populate these pins from a quote.
const AMM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const AUTHORITY = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
const COIN = "DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz";
const PC = "HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz";
const decoder = getBase58Decoder();
const key = (data: Buffer, offset: number) => decoder.decode(data.subarray(offset, offset + 32));

// Candidate compact CPI prefix: Raydium program followed by eight SwapBaseInV2
// accounts. Legacy, additional fee accounts and all other layouts stay blocked.
export function checkRemaining(
  keys: string[], writable: boolean[], wallet: string, source: string, destination: string,
) {
  const expected = [AMM, TOKEN_PROGRAM_ID, POOL, AUTHORITY, COIN, PC, source, destination, wallet];
  const flags = [false, false, true, false, true, true, true, true, true];
  if (keys.length !== expected.length || writable.length !== flags.length ||
      expected.some((k, i) => k !== keys[i] || flags[i] !== writable[i])) {
    throw new GuardError("Unsupported Raydium accounts or privileges");
  }
}

function verifyToken(row: SnapshotRow, mint: string, authority: string, role: string) {
  const b = row.bytes;
  if (row.owner !== TOKEN_PROGRAM_ID || row.executable || b.length !== 165 ||
      key(b, 0) !== mint || key(b, 32) !== authority || b[108] !== 1 ||
      b.readUInt32LE(72) !== 0 || b.readBigUInt64LE(121) !== 0n ||
      b.readUInt32LE(129) !== 0 || b.readUInt32LE(109) !== (mint === SOL ? 1 : 0)) {
    throw new GuardError("Invalid SPL token account for " + role);
  }
  return b.readBigUInt64LE(64);
}

function verifyMint(row: SnapshotRow, decimals: number) {
  const b = row.bytes;
  if (row.owner !== TOKEN_PROGRAM_ID || row.executable || b.length !== 82 ||
      b[44] !== decimals || b[45] !== 1 || b.readUInt32LE(0) > 1 || b.readUInt32LE(46) > 1) {
    throw new GuardError("Invalid classic SPL mint");
  }
}

interface WalletPair {
  wallet: string; source: string; destination: string; input: string; output: string; amount?: bigint;
}

// Without a wallet this is only a public pool diagnostic, never a route check.
export async function checkPoolSnapshot(
  rpc: Pick<SolanaRpc, "readRouteAccounts">, minContextSlot: number, pair?: WalletPair,
) {
  const user = pair && { ...pair };
  const keys = [AMM, POOL, SOL, USDC, COIN, PC];
  if (user) {
    if (!((user.input === SOL && user.output === USDC) || (user.input === USDC && user.output === SOL)) ||
        (user.amount !== undefined && user.amount <= 0n) || [...keys, AUTHORITY, TOKEN_PROGRAM_ID].includes(user.wallet)) {
      throw new GuardError("Unsupported wallet or pool pair");
    }
    keys.push(user.source, user.destination);
    if (new Set([...keys, user.wallet, AUTHORITY, TOKEN_PROGRAM_ID]).size !== keys.length + 3) {
      throw new GuardError("Unexpected account alias");
    }
  }
  const { slot, rows } = await rpc.readRouteAccounts(keys, minContextSlot);
  const [program, pool, sol, usdc, coin, pc, source, destination] = rows;
  if (!program.executable || program.owner !== "BPFLoaderUpgradeab1e11111111111111111111111" ||
      program.bytes.length !== 36 || program.bytes.readUInt32LE(0) !== 2) {
    throw new GuardError("Unexpected Raydium program account");
  }
  const b = pool.bytes;
  if (pool.owner !== AMM || pool.executable || b.length !== 752 ||
      ![1n, 6n].includes(b.readBigUInt64LE(0)) || b.readBigUInt64LE(8) !== 254n ||
      b.readBigUInt64LE(32) !== 9n || b.readBigUInt64LE(40) !== 6n ||
      key(b, 336) !== COIN || key(b, 368) !== PC || key(b, 400) !== SOL || key(b, 432) !== USDC) {
    throw new GuardError("Unexpected Raydium SOL/USDC pool state");
  }
  verifyMint(sol, 9);
  verifyMint(usdc, 6);
  verifyToken(coin, SOL, AUTHORITY, "SOL vault");
  verifyToken(pc, USDC, AUTHORITY, "USDC vault");
  if (user) {
    const balance = verifyToken(source, user.input, user.wallet, "wallet source");
    verifyToken(destination, user.output, user.wallet, "wallet destination");
    if (user.amount !== undefined && balance < user.amount) throw new GuardError("Insufficient source token balance");
  }
  return { slot, pool: POOL, walletAccountsChecked: Boolean(user), authorized: false as const };
}
