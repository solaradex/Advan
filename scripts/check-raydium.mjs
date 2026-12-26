import { createSolanaRpc } from "../dist/solana/rpc.js";
import { checkPoolSnapshot } from "../dist/treasury/raydiumAccounts.js";
import { associatedTokenAddress } from "../dist/jupiter/referralPda.js";
import { SOLANA_MAINNET_RPC, WSOL_MINT, USDC_MAINNET_MINT, TOKEN_PROGRAM_ID } from "../dist/constants.js";

try {
  const url = new URL(process.env.SOLANA_RPC_URL || SOLANA_MAINNET_RPC);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error();
  const rpc = createSolanaRpc(url.href, 15000);
  const wallet = process.argv[2];
  if (process.argv.length > 3) throw new Error();
  const pair = wallet ? {
    wallet, input: WSOL_MINT, output: USDC_MAINNET_MINT,
    source: await associatedTokenAddress(wallet, WSOL_MINT, TOKEN_PROGRAM_ID),
    destination: await associatedTokenAddress(wallet, USDC_MAINNET_MINT, TOKEN_PROGRAM_ID),
  } : undefined;
  const result = await checkPoolSnapshot(rpc, 0, pair);
  console.log("PASS public Raydium SOL/USDC pool, mints and vault authorities", result);
} catch (error) {
  console.error(error?.code === "guard" ? error.message : "Unable to verify public pool snapshot");
  process.exitCode = 1;
}
