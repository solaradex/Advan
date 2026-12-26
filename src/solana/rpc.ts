import { getBase58Decoder } from "@solana/kit";
import { UpstreamError } from "../errors.js";

export interface MintAccount {
  decimals: number;
  supply: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  tokenProgram: string;
  extensions: string[];
}

export interface TokenHolding {
  pubkey: string;
  mint: string;
  amount: string;
  decimals: number;
  uiAmount: number | null;
  state?: string;
  programId: string;
}

export interface LargestAccount {
  address: string;
  amount: string;
  decimals: number;
}

export interface SnapshotRow {
  owner: string;
  executable: boolean;
  bytes: Buffer;
}

export interface SolanaRpc {
  readRouteAccounts(keys: string[], minContextSlot: number): Promise<{ slot: number; rows: SnapshotRow[] }>;
  getBalance(owner: string): Promise<bigint>;
  getMint(mint: string): Promise<MintAccount | null>;
  getTokenAccountsByOwner(owner: string, programId: string): Promise<TokenHolding[]>;
  getTokenLargestAccounts(mint: string): Promise<LargestAccount[]>;
  /** `unknown` means the RPC call failed. Callers must not treat that as "missing". */
  accountExists(address: string): Promise<boolean | "unknown">;
  getLookupTables(addresses: string[]): Promise<string[][]>;
}

export function createSolanaRpc(rpcUrl: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): SolanaRpc {
  async function call<T>(method: string, params: unknown[]): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new UpstreamError(`Solana RPC ${method} failed: ${(error as Error).message}`);
    }
    const body = (await response.json()) as { result?: T; error?: { message?: string } };
    if (!response.ok || body.error) {
      throw new UpstreamError(body.error?.message ?? `Solana RPC ${method} HTTP ${response.status}`);
    }
    return body.result as T;
  }

  return {
    async getBalance(owner) {
      const result = await call<{ value: number }>("getBalance", [owner]);
      return BigInt(result.value);
    },
    async getMint(mint) {
      const result = await call<{ value: RpcAccount | null }>("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
      if (!result.value) return null;
      const parsed = result.value.data?.parsed;
      if (!parsed || parsed.type !== "mint" || !parsed.info) return null;
      const info = parsed.info;
      const extensions = Array.isArray(info.extensions)
        ? info.extensions
            .map((entry) => (entry && typeof entry.extension === "string" ? entry.extension : ""))
            .filter((name) => name.length > 0)
        : [];
      return {
        decimals: info.decimals ?? 0,
        supply: info.supply ?? "0",
        mintAuthority: info.mintAuthority ?? null,
        freezeAuthority: info.freezeAuthority ?? null,
        tokenProgram: result.value.owner,
        extensions,
      };
    },
    async getTokenAccountsByOwner(owner, programId) {
      const result = await call<{ value: RpcTokenAccount[] }>("getTokenAccountsByOwner", [
        owner,
        { programId },
        { encoding: "jsonParsed" },
      ]);
      return (result.value ?? []).map((row) => {
        const info = row.account.data.parsed.info;
        return {
          pubkey: row.pubkey,
          mint: info.mint,
          amount: info.tokenAmount.amount,
          decimals: info.tokenAmount.decimals,
          uiAmount: info.tokenAmount.uiAmount,
          state: info.state,
          programId,
        };
      });
    },
    async getTokenLargestAccounts(mint) {
      const result = await call<{ value: LargestAccount[] }>("getTokenLargestAccounts", [mint]);
      return result.value ?? [];
    },
    async accountExists(address) {
      try {
        const result = await call<{ value: unknown }>("getAccountInfo", [address, { encoding: "base64" }]);
        return result.value != null;
      } catch {
        return "unknown";
      }
    },
    async readRouteAccounts(keys, minContextSlot) {
      try {
        if (!keys.length || keys.length > 100 || !Number.isSafeInteger(minContextSlot) || minContextSlot < 0) {
          throw new Error();
        }
        const { context, value } = await call<{ context: { slot: number }; value: (LookupAccount | null)[] }>(
          "getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed", minContextSlot }],
        );
        if (!Number.isSafeInteger(context.slot) || context.slot < minContextSlot ||
            !Array.isArray(value) || value.length !== keys.length) throw new Error();
        const rows = value.map(row => {
          if (!row || typeof row.owner !== "string" || typeof row.executable !== "boolean" ||
              !Array.isArray(row.data) || row.data.length !== 2 || row.data[1] !== "base64" ||
              typeof row.data[0] !== "string" || row.data[0].length > 1004) throw new Error();
          const bytes = Buffer.from(row.data[0], "base64");
          if (bytes.toString("base64") !== row.data[0]) throw new Error();
          return { owner: row.owner, executable: row.executable, bytes };
        });
        return { slot: context.slot, rows };
      } catch {
        throw new UpstreamError("Unable to read the complete Solana route account snapshot");
      }
    },
    async getLookupTables(addresses) {
      try {
        const { context, value } = await call<{ context: { slot: number }; value: (LookupAccount | null)[] }>(
          "getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }],
        );
        if (!Number.isSafeInteger(context.slot) || context.slot < 0 ||
            !Array.isArray(value) || value.length !== addresses.length) throw new Error("invalid snapshot");
        return value.map(row => lookupTableAddresses(row, BigInt(context.slot)));
      } catch {
        throw new UpstreamError("Unable to verify Solana address lookup tables");
      }
    },
  };
}

interface LookupAccount {
  owner: string;
  executable: boolean;
  data: [string, string];
}

// Solana LookupTableMeta occupies the first 56 bytes. Conservatively decline
// deactivating tables and ignore addresses added during the snapshot slot.
function lookupTableAddresses(row: LookupAccount | null, slot: bigint): string[] {
  if (row?.owner !== "AddressLookupTab1e1111111111111111111111111" || row.executable !== false ||
      !Array.isArray(row.data) || row.data[1] !== "base64" || typeof row.data[0] !== "string" ||
      row.data[0].length > Math.ceil((56 + 256 * 32) / 3) * 4) throw new Error("invalid lookup account");
  const bytes = Buffer.from(row.data[0], "base64");
  const count = (bytes.length - 56) / 32;
  if (bytes.toString("base64") !== row.data[0] || !Number.isInteger(count) || count < 1 || count > 256 ||
      bytes.readUInt32LE(0) !== 1 || bytes.readBigUInt64LE(4) !== 0xffffffffffffffffn ||
      bytes[21] > 1 || bytes[20] > count) throw new Error("invalid lookup metadata");
  const extended = bytes.readBigUInt64LE(12);
  if (extended > slot) throw new Error("inconsistent snapshot");
  const active = extended === slot ? bytes[20] : count;
  const decoder = getBase58Decoder();
  return Array.from({ length: active }, (_, i) => decoder.decode(bytes.subarray(56 + 32 * i, 56 + 32 * (i + 1))));
}

interface RpcAccount {
  owner: string;
  data?: {
    parsed?: {
      type?: string;
      info?: {
        decimals?: number;
        supply?: string;
        mintAuthority?: string | null;
        freezeAuthority?: string | null;
        extensions?: Array<{ extension?: string }>;
      };
    };
  };
}

interface RpcTokenAccount {
  pubkey: string;
  account: {
    data: {
      parsed: {
        info: {
          mint: string;
          state?: string;
          tokenAmount: { amount: string; decimals: number; uiAmount: number | null };
        };
      };
    };
  };
}
