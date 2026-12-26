// Run after npm run build. File I/O exists only in this opt-in offline importer.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { TreasuryPgAdapter } from "../dist/treasury/postgres.js";
import { policySchema } from "../dist/treasury/governance.js";

function object(value) {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Invalid legacy file");
  return value;
}
async function main() {
  const args = process.argv.slice(2);
  const apply = args.at(-1) === "--apply";
  if (apply) args.pop();
  if (!args.length || args.length > 3 || args.some(a => a.startsWith("--"))) {
    throw new Error("Expected store.json [audit.jsonl|-] [ledger.json] [--apply]");
  }
  const [path, auditPath, ledgerPath] = args;
  const store = object(JSON.parse(readFileSync(path, "utf8")));
  for (const [id, policy] of Object.entries(object(store.policies))) {
    if (policySchema.parse(policy).id !== id) throw new Error("Policy ID mismatch");
  }
  const reviews = Object.keys(object(store.approvals)).length;
  const audit = auditPath && auditPath !== "-" ? readFileSync(auditPath, "utf8").split(/\r?\n/)
    .filter(s => s.trim()).map(line => object(JSON.parse(line))) : [];
  const ledger = ledgerPath ? object(JSON.parse(readFileSync(ledgerPath, "utf8"))) : null;
  if (ledger && Object.values(object(ledger.reservations)).some(r => r.status !== "released")) {
    throw new Error("Reconcile active or committed legacy reservations before importing");
  }
  const archive = { store, audit, ledger };
  const digest = createHash("sha256").update(JSON.stringify(archive)).digest("hex");
  console.log({ policies: Object.keys(store.policies).length, reviews, auditEvents: audit.length, digest });
  if (!apply) return console.log("Dry run only. Review the counts, then use --apply to import.");
  console.log(await TreasuryPgAdapter.fromEnv().importArchive(digest, archive));
}
main().catch(error => {
  console.error(error.name === "ZodError" || error instanceof SyntaxError ? "Malformed file or policy" : error.message);
  process.exitCode = 1;
});
