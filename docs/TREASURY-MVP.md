# Treasury storage and cutover

The HTTP service uses Supabase Auth and PostgreSQL through PostgREST. It has no file fallback. General swap construction and MCP tools are unchanged. A successful policy evaluation or manual review cannot authorize a trade. The exposure and quote-bound approval functions remain separate, server-only operations.

## Server configuration

Apply the migrations in order to a fresh project. For an existing database compare migration contents with the project's history before applying changes. Some earlier versions on Advan were recorded under Supabase-generated timestamps. The storage migration is `20261224081327_treasury_postgres_store.sql`.

Supply these values through the server's secret manager.

| Setting | Purpose |
| --- | --- |
| SUPABASE_URL | HTTPS project origin |
| SUPABASE_ANON_KEY | Publishable or anon key for verifying user sessions |
| SUPABASE_SECRET_KEY | Server-only Supabase secret key for the database. A legacy service JWT can instead be provided as SUPABASE_SERVICE_ROLE_KEY. |

Keep the database key private. Do not put it in a client, an operator session, logs or a repository. Operators send their own Supabase access token as a bearer token. The server checks the current user via Auth and reads only trusted `app_metadata.treasury_role`. Only the service role can call the database functions. Row-level security is enabled and ordinary clients have no table grants.

## HTTP contract

| Method and path | Minimum role | Behavior |
| --- | --- | --- |
| PUT /v1/treasury/policies/:id | treasury_admin | Save a policy whose ID matches the URL. Identical retries preserve its version. |
| GET /v1/treasury/policies/:id | treasury_admin | Read the stored policy. |
| POST /v1/treasury/evaluate | treasury_admin | Submit `{"policyId":"ops","intent":{...}}`. Use a stable `intent.id` to retry safely. |
| GET /v1/treasury/approvals | treasury_approver | Read reviews newest first. Default limit is 100, maximum 500. Use offset for additional pages. |
| POST /v1/treasury/approvals/:id/decision | treasury_approver | Submit `{"status":"approved","reason":"reviewed"}` or reject with `rejected`. Identity comes from the verified session. |

Administrators can also review. The evaluator returns allow, deny, or approval_required. A pending review returns 202. Store a unique intent ID per policy for retry protection. Without one, each call generates a new ID. Reusing an ID with a different payload, actor or policy version returns 409. A policy change also prevents approving a stale request. Reject the old request and submit a new ID. Inputs are defined in `src/treasury/governance.ts`.

A missing or invalid session returns 401 and insufficient permissions return 403. A missing policy returns 404. A duplicate decision returns 409. On storage failures the service returns 503 without writing files. After a timeout, read the current state before attempting another write.

## Existing files

1. Before replacing a machine, pause treasury writes and securely export any existing store, audit and ledger files. Check the previous TREASURY_STORE_PATH or the old default `./data/treasury.json` relative to the old process. The audit file used the suffix `.audit.jsonl`. Keep original backups outside the repository. A Fly volume mounted at /data is separate from /app/data.
2. Run `npm ci` and `npm run build` on the trusted host with the server environment loaded. Run the import without the final flag first and compare its counts to the originals.

```bash
node scripts/import-treasury.mjs /backup/treasury.json /backup/treasury.json.audit.jsonl /backup/ledger.json
node scripts/import-treasury.mjs /backup/treasury.json /backup/treasury.json.audit.jsonl /backup/ledger.json --apply
```

3. Omit optional trailing files that do not exist. Use a dash for a missing audit file when supplying a ledger. The importer refuses unreconciled reservations. Review any active or committed reservations before cutover. Historical approvals and audit entries are preserved as an archive. Submit new requests for any outstanding reviews. Existing conflicting policies abort the entire import. Repeating an identical archive is safe.
4. Deploy and check `GET /health` for `checks.treasuryDatabase` equal to `connected`. This is a cached zero-row database read. The separate `/healthz` probe only checks process liveness. Check anonymous rejection and a valid operator session. Keep writes paused if rolling back to a build that uses files, and reconcile database changes before accepting new writes.

## Verification

Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` and `node scripts/check-pack-bin.mjs`. CI provisions PostgreSQL 17. For the database suite locally, set TREASURY_TEST_DATABASE_URL to the /postgres database on a disposable loopback PostgreSQL cluster. The suite creates missing test roles and a unique test database, runs all migrations and drops that database afterwards. It bridges mocked Auth and PostgREST requests to real PostgreSQL functions. Without this setting, the ten database tests are skipped.

## Remaining execution work

The evaluator still accepts caller-supplied risk and exposure estimates. Never use those as evidence for an executable approval. Require server-derived inputs, decoded instruction validation and a transaction-bound one-time release for both HTTP and MCP. Production execution also needs scheduled expiration, reconciliation and monitoring. The SQL expiration function handles pending and approved unused transaction bindings. No scheduler is installed by this migration.
