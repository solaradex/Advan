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

Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` and `node scripts/check-pack-bin.mjs`. CI provisions PostgreSQL 17. For the database suite locally, set TREASURY_TEST_DATABASE_URL to the /postgres database on a disposable loopback PostgreSQL cluster. The suite creates missing test roles and a unique test database, runs all migrations and drops that database afterwards. It bridges mocked Auth and PostgREST requests to real PostgreSQL functions. Without this setting, the database tests are skipped.

## Remaining execution work

HTTP and MCP check every Jupiter order, including the second order after a referral retry.
Both quotes and swaps require ExactIn, matching mints and input quantity, positive output
and a positive minimum consistent with the returned slippage. Minimum output is rounded
down to whole base units. Returned slippage must fit the server cap and any lower request
cap. Swap orders must also identify the requested taker. Missing or inconsistent fields
can cause a route to be refused even if Jupiter provides transaction bytes.

These checks cover response metadata. A matching response cannot prove that the encoded
instructions spend the quoted amount or deliver the output to the intended recipient.
The public builder still returns unsigned transactions without a treasury reservation.

The evaluator still accepts caller-supplied risk and exposure estimates. Never use those as evidence for an executable approval. Require server-derived inputs, decoded instruction validation and a transaction-bound one-time release for both HTTP and MCP. Production execution also needs scheduled expiration, reconciliation and monitoring. The SQL expiration function handles pending and approved unused transaction bindings. No scheduler is installed by this migration.

## Unsigned swap message checks

The HTTP and MCP swap builder accepts canonical legacy and v0 packets up to 1,232
bytes. It checks the header, signature slots, unique keys, instruction indices
and taker participation. It rejects co-signed RFQ routes for self-broadcast.
A referral account counts as present only when an instruction references it
as a writable account. The existing fee warning mode still applies to missing fees.

For v0 lookups the configured Solana RPC must support getMultipleAccounts on
the swap cluster. Each build with lookups makes one confirmed batch read.
Missing, deactivating, inconsistent or unresolved tables stop the build even
in fee warning mode. Only entries active at the snapshot slot are eligible.
Quotes and transactions without lookups need no extra account reads.

The digest covers the original message bytes. The standalone digest helper
checks wire structure only and does not fetch tables. Structural checks cannot
verify program intent, decoded amounts, actual fee transfers, destination ownership
or treasury authorization. Keep signing and broadcast outside this flow.

## Stored spending limits for the server reservation API

The migration `20261224221813_treasury_policy_reservation.sql` changes the internal reservation contract. Check for consumers of the legacy RPC and outstanding reservations before rollout. The migration revokes direct reservation and bound approval writes from the service role and revokes its access to the caller-limit RPC. Existing rows still count toward totals. Unversioned reservations cannot be approved or consumed after cutover. Reconcile them first.

Use `TreasuryPgAdapter.reserveExposure` only from a trusted server with a validated wallet, session, policy ID and version, stable intent ID and retry key, and independently priced USD amount (positive with up to six fractional digits). Under READ COMMITTED the database serializes reservations per wallet and reads the stored policy under a row lock. Reserved and committed amounts count across policies on that wallet in the current UTC day. The optional session cap is scoped to that wallet, session and UTC day. Each request checks the selected policy's caps. The server must determine which policy applies. A client must never select a more permissive policy.

Retry the same request with the same key while reserved. A changed policy version or UTC day blocks reuse and invalidates pending or approved bindings. Rejection and expiry can still release them. If binding fails, reconcile any ambiguous result and release unbound reservations. Reservation and binding currently use separate transactions.

This migration leaves the simulation API and swap tools unchanged. It neither validates the origin of the amount and session nor enables execution. Before deployment test against a disposable database with the same private schema availability, grants and role ownership as the target. Do not skip the PostgreSQL suite.

## Internal direct route preview

Use `previewDirectRoute` for offline comparison against independently supplied
expectations. It accepts one unsigned Jupiter V6 `route_v2` instruction, one
Raydium step (variant 7, 10,000 bps, indices 0 to 1), classic SPL Token mints,
the wallet's derived associated token addresses and no alternate destination.
It compares integer input and quote amounts, slippage, the rounded-down output
floor and platform fee. Positive-slippage fees must be zero. Setup, cleanup,
compute budget, shared accounts, split routes and other layouts are out of scope.

The result always sets `authorized` to false. This preview has no public route
and leaves HTTP and MCP behavior unchanged. The tests use synthetic packets.
Before relying on a route, independently verify live token account state and
ownership, remaining exchange accounts, actual fees, inner program calls and
balance changes. A matching address or digest alone cannot establish execution
safety. The preview never reserves funds, consumes approval or releases bytes.

Layout references: [RouteV2](https://carbon.sevenlabs.org/decoders/jupiter-swap)
and [route step fields](https://www.nolimitnodes.com/products/program-streams/jupiter_swap/route_v2).

## Live account checks for the direct preview

After building, run `node scripts/check-raydium.mjs` for a read-only mainnet
SOL/USDC pool diagnostic. Optionally append a public wallet address to check
both existing classic wrapped SOL and USDC associated accounts. This sends
account addresses to SOLANA_RPC_URL (default public mainnet RPC). Never pass
a private key. This diagnostic does not inspect a transaction or fee transfer.

`previewDirectRouteWithAccounts` requires independent terms and a recent
minimum slot from a trusted server. It checks the direct preview, then accepts
only the pinned Raydium AMM v4 SOL/USDC pool in either direction. The only
candidate tail is the AMM program followed by eight compact SwapBaseInV2
accounts with exact privileges. Fee-bearing routes, extra accounts, temporary
account setup and cleanup, and legacy market account layouts are unsupported.
One confirmed getMultipleAccounts response covers program, pool, mints, vaults
and both trader token accounts. Address table resolution is a separate read.
Missing accounts, delegated or frozen accounts, explicit close authorities and
insufficient input balance stop the live preview. The RPC must be trusted.

The result is an observation at a slot. Recheck before handoff. This cannot
prove inner calls, program code identity, fees or settlement. Neither preview
authorizes execution or changes the public builder. No signing or broadcast.

References: [Raydium pool accounts](https://docs.raydium.io/products/amm-v4/accounts),
[compact swap](https://docs.raydium.io/products/amm-v4/instructions),
[pool pins](https://github.com/raydium-io/raydium-ui/blob/master/src/utils/pools.ts),
[Solana RPC](https://solana.com/docs/rpc/http/getmultipleaccounts).
