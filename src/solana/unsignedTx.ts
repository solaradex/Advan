import { createHash } from "node:crypto";
import { getCompiledTransactionMessageCodec, getTransactionDecoder } from "@solana/kit";
import { GuardError } from "../errors.js";
import type { SolanaRpc } from "./rpc.js";

const MAX_PACKET_BYTES = 1232;

export interface AddressLookup {
  lookupTableAddress: string;
  writableIndexes: number[];
  readonlyIndexes: number[];
}

export interface InspectedTransaction {
  feePayer: string;
  signers: string[];
  staticAccounts: string[];
  lookups: AddressLookup[];
  allZeroSignatures: boolean;
  version: string;
  messageDigest: string;
  instructions: readonly {
    programIndex: number;
    accountIndices: readonly number[];
    data: Uint8Array;
  }[];
  referenced: ReadonlySet<number>;
  writable: ReadonlySet<number>;
}

// Structural checks only. The instruction data still needs program-specific decoding.
export function inspectUnsignedTransaction(base64: string): InspectedTransaction {
  try {
    if (typeof base64 !== "string" || base64.length > Math.ceil(MAX_PACKET_BYTES / 3) * 4) {
      throw new Error("invalid packet");
    }
    const bytes = Buffer.from(base64, "base64");
    const encoded = bytes.toString("base64");
    if (bytes.length > MAX_PACKET_BYTES || !bytes[0] || bytes[0] >= 128 ||
        (base64 !== encoded && base64 !== encoded.replace(/=+$/, ""))) throw new Error("invalid encoding");

    const tx = getTransactionDecoder().decode(bytes);
    const codec = getCompiledTransactionMessageCodec();
    const message = codec.decode(tx.messageBytes);
    if (message.version !== "legacy" && message.version !== 0) throw new Error("unsupported version");
    const messageBytes = Buffer.from(tx.messageBytes);
    if (!messageBytes.equals(Buffer.from(codec.encode(message)))) throw new Error("non-canonical message");

    const { numSignerAccounts: count, numReadonlySignerAccounts: roSigners,
      numReadonlyNonSignerAccounts: roOthers } = message.header;
    const keys = [...message.staticAccounts];
    const signers = keys.slice(0, count);
    if (count !== bytes[0] || count !== Object.keys(tx.signatures).length ||
        roSigners >= count || count + roOthers > keys.length || new Set(keys).size !== keys.length) {
      throw new Error("invalid header or keys");
    }

    const lookups: AddressLookup[] = [];
    const tables = new Set<string>();
    let total = keys.length;
    let loadedWritable = 0;
    for (const row of message.version === 0 ? message.addressTableLookups ?? [] : []) {
      const { lookupTableAddress, writableIndexes, readonlyIndexes } = row;
      const indices = [...writableIndexes, ...readonlyIndexes];
      if (!indices.length || tables.has(lookupTableAddress) || new Set(indices).size !== indices.length) {
        throw new Error("invalid address lookup");
      }
      tables.add(lookupTableAddress);
      total += indices.length;
      loadedWritable += writableIndexes.length;
      lookups.push({ lookupTableAddress, writableIndexes: [...writableIndexes], readonlyIndexes: [...readonlyIndexes] });
    }
    if (total > 256 || !message.instructions.length) throw new Error("invalid swap message");

    const referenced = new Set<number>();
    const writable = new Set<number>();
    for (let i = 0; i < count - roSigners; i++) writable.add(i);
    for (let i = count; i < keys.length - roOthers; i++) writable.add(i);
    for (let i = keys.length; i < keys.length + loadedWritable; i++) writable.add(i);
    for (const ix of message.instructions) {
      const program = ix.programAddressIndex;
      if (program < count || program >= keys.length) throw new Error("invalid program index");
      writable.delete(program);
      for (const index of ix.accountIndices ?? []) {
        if (index >= total) throw new Error("invalid account index");
        referenced.add(index);
      }
    }
    return {
      feePayer: keys[0], signers, staticAccounts: keys, lookups, referenced, writable,
      instructions: message.instructions.map(ix => ({
        programIndex: ix.programAddressIndex,
        accountIndices: [...(ix.accountIndices ?? [])],
        data: Uint8Array.from(ix.data ?? []),
      })),
      allZeroSignatures: signers.every(key => tx.signatures[key] === null),
      version: String(message.version),
      messageDigest: createHash("sha256").update(messageBytes).digest("hex"),
    };
  } catch {
    throw new GuardError("Invalid or unsupported Solana swap transaction structure");
  }
}

export function assertSwapSigners(
  tx: InspectedTransaction,
  expected: { taker: string; jupiterz: boolean; signatureFeePayer?: string | null },
): void {
  if (!tx.allZeroSignatures) {
    throw new GuardError(
      "swap transaction is not unsigned. Advan refuses to return a transaction that already carries a signature.",
    );
  }
  if (!tx.signers.includes(expected.taker)) {
    throw new GuardError(`taker ${expected.taker} is not a required signer (signers: ${tx.signers.join(", ") || "none"})`);
  }
  if (!tx.referenced.has(tx.signers.indexOf(expected.taker))) {
    throw new GuardError("No instruction references the taker");
  }
  if (expected.jupiterz) {
    const marketMakers = tx.signers.filter((signer) => signer !== expected.taker);
    if (marketMakers.length === 0) {
      throw new GuardError(
        "JupiterZ transaction must include the taker and the market maker as signers. This one only lists the taker, so it cannot be co-signed during /execute.",
      );
    }
  } else if (tx.signers.length !== 1 || tx.signers[0] !== expected.taker) {
    throw new GuardError(
      `expected the only signer to be the taker ${expected.taker}, got ${tx.signers.join(", ") || "none"}`,
    );
  }
  const expectedFeePayer = expected.signatureFeePayer || expected.taker;
  if (tx.feePayer !== expectedFeePayer) {
    throw new GuardError(`fee payer ${tx.feePayer} does not match expected fee payer ${expectedFeePayer}`);
  }
}

// Address indices follow the static keys, then writable keys from every table,
// then read-only keys from every table. Resolve even when the referral is static.
export async function resolveSwapAccounts(
  tx: InspectedTransaction, rpc: Pick<SolanaRpc, "getLookupTables">,
): Promise<string[]> {
  if (!tx.lookups.length) return tx.staticAccounts;
  const tables = await rpc.getLookupTables(tx.lookups.map(row => row.lookupTableAddress));
  const keys = [...tx.staticAccounts];
  const seen = new Set(keys);
  for (const group of ["writableIndexes", "readonlyIndexes"] as const) {
    for (const [i, row] of tx.lookups.entries()) {
      for (const index of row[group]) {
        const key = tables[i]?.[index];
        if (!key || seen.has(key)) throw new GuardError("Invalid or duplicate Solana lookup account");
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

export function referralAccountInTransaction(
  tx: InspectedTransaction, account: string, keys: string[],
): "present" | "absent" {
  const index = keys.indexOf(account);
  return tx.referenced.has(index) && tx.writable.has(index) ? "present" : "absent";
}
