import { getBase58Encoder } from "@solana/kit";

interface Fixture {
  signers: string[];
  writable?: string[];
  readonly?: string[];
  instructions?: { program: number; accounts: number[]; data?: number[] }[];
  tables?: { address: string; writable: number[]; readonly: number[] }[];
}

// Short vectors only. The synthetic instruction has no swap semantics.
export function encodeUnsignedTransaction(parts: Fixture): string {
  const raw = (address: string) => Buffer.from(getBase58Encoder().encode(address));
  const vector = (items: number[]) => Buffer.from([items.length, ...items]);
  const readonly = [...(parts.readonly ?? []), "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"];
  const keys = [...parts.signers, ...(parts.writable ?? []), ...readonly];
  const instructions = parts.instructions ?? [
    { program: keys.length - 1, accounts: keys.slice(0, -1).map((_, i) => i), data: [65] },
  ];
  return Buffer.concat([
    Buffer.from([parts.signers.length]), Buffer.alloc(parts.signers.length * 64),
    Buffer.from(parts.tables ? [128] : []),
    Buffer.from([parts.signers.length, 0, readonly.length, keys.length]),
    ...keys.map(raw), Buffer.alloc(32, 4), Buffer.from([instructions.length]),
    ...instructions.flatMap(ix => [Buffer.from([ix.program]), vector(ix.accounts), vector(ix.data ?? [])]),
    ...(parts.tables ? [
      Buffer.from([parts.tables.length]),
      ...parts.tables.flatMap(t => [raw(t.address), vector(t.writable), vector(t.readonly)]),
    ] : []),
  ]).toString("base64");
}
