# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Take-home assignment (`docs/Assignment - BE.pdf`): a **Bank Reconciliation System** that lets a back office import bank transactions from CSV/XLSX files (>1M rows) over HTTP. **Tasks 1–8 of `docs/PLAN.md` are implemented.** `docs/PLAN.md` is the design record (decisions D1–D16, schema, API table, task log with measurements); `docs/ARCHITECTURE.md` holds the Mermaid diagrams; `README.md` is the reviewer-facing doc whose cURL walkthrough was run verbatim against a clean copy. Keep all three in sync when behaviour changes (README examples are real responses).

Deliverables required by the assignment: ≥2 backend services with inter-service communication, solution diagrams, unit tests, and a README covering principles/patterns, folder structure + key libraries, local run steps, and full cURL commands (endpoint, headers, payload).

## Commands

```bash
docker compose -f deploy/docker-compose.yml up -d --wait postgres rabbitmq rustfs   # infra only
docker compose -f deploy/docker-compose.yml up -d --build --wait             # infra + services
cp apps/auth-service/.env.example apps/auth-service/.env   # per service, for host runs
npm run migration:run            # all 3 schemas; or migration:run:{auth,import,transaction}
npm run build                    # all services → dist/apps/<svc>/apps/<svc>/src/main.js
npm run start:auth               # watch mode; also start:import, start:transaction
npm run lint && npm run format
npm test                         # Jest (wraps --experimental-vm-modules, see below)
npm test -- libs/common/src/filters          # single file / folder
npm test -- -t "resolveCorrelationId"        # single test by name
S3_CONTRACT_ENDPOINT=http://127.0.0.1:9000 npm test -- libs/storage   # StoragePort contract also against RustFS (skipped without the var)
DB_TESTS=1 npm test             # include repository SQL tests against the compose Postgres (skipped without the var)
npm run gen-data -- xlsx 1000000 ./tmp/1m.xlsx   # load-test file (csv|xlsx), 1% invalid rows; tmp/ is gitignored
```

Postgres is published on host port **55432** (5432 is commonly taken). Services listen on 3001 (auth), 3002 (import), 3003 (transaction); `/health` is unprefixed, everything else is under `/api/v1`. OpenAPI UI at `/docs` on every service (set up in `bootstrapService`).

## Toolchain quirks (verified)

- **TypeScript is pinned to `~6.0`**: TS 7 breaks ts-jest/Nest CLI, and `@nestjs/schematics` requires `^6`. TS 6 deprecates `baseUrl`/`node10`, so tsconfig uses `nodenext` + relative `paths`, explicit `rootDir`, and explicit `types: ["node","jest"]`.
- **NestJS 12 is ESM-only** while this repo compiles to CommonJS; runtime relies on Node's native `require(esm)` (Node ≥ 22.12) and Jest needs `--experimental-vm-modules` (already in `npm test`). Don't add `"type": "module"` piecemeal.
- Nest CLI builds with `tsc` (`webpack: false`) and rewrites `@app/common` imports to relative paths; `entryFile` in `nest-cli.json` must stay `apps/<svc>/src/main`.
- Object storage is **RustFS** (`rustfs/rustfs:1.0.7`, S3 API on :9000, console on :9001, dev creds `recon`/`recon_dev_pw`) because MinIO no longer publishes images. Buckets come from `deploy/rustfs/buckets.json` via RustFS's own entrypoint bootstrap; there is no init container. Smoke-test S3 without an SDK: `curl --aws-sigv4 "aws:amz:us-east-1:s3" --user recon:recon_dev_pw http://127.0.0.1:9000/` (anonymous access returns 403).

## Architecture

NestJS monorepo (Nest CLI monorepo mode, not Nx): `apps/*` are independently deployable services, `libs/*` are shared code.

- **auth-service** — OAuth2 client-credentials → JWT **RS256**; publishes `/.well-known/jwks.json`. Other services verify tokens offline via cached JWKS (`libs/auth`: `@Scopes(...)` applies `JwtAuthGuard`, built on `jose` — no passport; the verified caller is `req.client = {clientId, scopes}`). This is the *sync* inter-service path. Token endpoint `POST /api/v1/auth/token` (Basic or form body), client secrets hashed with `node:crypto` scrypt. Demo clients `backoffice` / `partner-demo` (secrets `backoffice_dev_secret` / `partner_demo_dev_secret`) are upserted on boot from `SEED_CLIENTS` JSON.
- **import-service** — `POST /api/v1/imports` streams the multipart body (busboy, never Multer memoryStorage) into object storage while computing SHA-256, inserts `import_jobs(PENDING)`, publishes `import.requested`, returns **202**. Consumes `import.started|progress|completed|failed` to update job status.
  Code: `src/imports/` — `receive-upload.ts` (busboy → Transform hash/size/magic-byte check → sink; empty/oversize → error after object exists so the service deletes it), `import-jobs.repository.ts` (raw SQL; TypeORM `query()` returns `[rows, affected]` for UPDATE … RETURNING), `import-status.consumer.ts`, `pending-sweeper.ts` (`SWEEP_INTERVAL_SECONDS`, `PENDING_REPUBLISH_AFTER_SECONDS`). Repository SQL tests run only with `DB_TESTS=1` against the compose Postgres.
- **transaction-service** — RabbitMQ worker: stream file from storage → `RowReader` (CSV/XLSX strategy) → validate → batches of 5k → `INSERT … SELECT FROM unnest(arrays) ON CONFLICT DO NOTHING` (`src/ingestion/import-worker.ts`, `ingestion.repository.ts`). Bad rows go to `import_row_errors`. Acks only after completion. **RabbitMQ 4 does not count `nack(requeue)` toward `x-delivery-limit`** (only consumer crashes), so transient failures back off and republish a copy with `x-retry-count`; last attempt = delivery count + retry count ≥ 3 → `import.failed` + `nack(false)` → DLQ. Bad/missing file → `import.failed` + ack. Container runs with `NODE_OPTIONS=--max-old-space-size=192`. Also serves the query APIs (`src/query/`): `GET /transactions` and `GET /imports/:id/errors`, keyset-paginated with an opaque base64url cursor (validated → 400). Reads start from the caller's `import_refs` and use `CROSS JOIN LATERAL` over the `(import_id, txn_at, id)` index — a plain join over a global `(txn_at, id)` index made small clients scan everyone else's rows. Another client's import → 404. Parser lives in `apps/transaction-service/src/ingestion/parser/`: `readRows(fileType, stream)` yields `SourceRow`s (rowNo = 1-based data-row index, deterministic for redelivery), `validateRow()` maps them to signed-bigint transactions or a row error; `InvalidFileError` means the whole import fails. XLSX is read by our own `unzipper`+`saxes` reader (exceljs streaming reader is broken for parts written out of order), spooled to a temp file first.
- **libs/storage** — `StoragePort` with `S3StorageAdapter` (works for RustFS and AWS S3 via endpoint/forcePathStyle) and `LocalFsStorageAdapter`, selected by `STORAGE_DRIVER`. Storage is deliberately a library, not a service (avoids an extra hop for large file streams).
- **libs/contracts** — event payloads and routing keys; the only coupling between import and transaction services. RabbitMQ topic exchange `bank.recon` with DLX `bank.recon.dlx`. Consumed queues are declared by the subscriber itself (`@RabbitSubscribe(quorumSubscription(...))`); `createRabbitModule([deadLetterQueue(...)])` only declares DLQs — declaring the consumed queue only in `forRoot` races the consumer on a fresh broker.

Single Postgres instance, one schema per service (`auth`, `imports`, `transactions`). **No foreign keys across schemas** — cross-service references are logical only. `deploy/postgres/init/01-service-roles.sh` (runs only on a fresh volume) creates one login role per service owning only its schema, so cross-schema access fails with `permission denied` — schemas must exist before TypeORM creates its `migrations` table.

`libs/common` `CoreModule.forRoot({ serviceName, envSchema, db })` wires validated config (Joi, reads `apps/<svc>/.env` when present), pino logging with `x-correlation-id`, TypeORM and `/health`; `bootstrapService()` applies helmet, the RFC 7807 `ProblemDetailsFilter` and the `/api/v1` prefix. Each app's `src/database/db.ts` lists its schema and migration classes explicitly (no globs) and is shared by the app and the CLI `data-source.ts`. Containers run migrations on boot (`DB_MIGRATIONS_RUN=true`).

## Invariants that must not be broken

- Never load a whole upload/file into memory; every layer streams (1M+ rows).
- `amount` is signed `bigint` VND — no decimals, never float. `.` is only a thousands separator: `50000`, `50.000`, `+50.000` all mean 50000; a comma/decimal part is a row error. Sign is optional and derived from `type`; an explicit sign contradicting `type` is a row error. Stored Deposit > 0, Withdraw < 0 (DB CHECK).
- Dates are `dd/MM/yyyy HH:mm:ss` with no zone in the file; parse in `SOURCE_TIMEZONE` (default `Asia/Ho_Chi_Minh`), store `timestamptz`.
- Idempotency: partial unique `(client_id, sha256) WHERE status <> 'FAILED'` on `import_jobs` (re-upload returns existing job and deletes the just-uploaded object); `UNIQUE(import_id, row_no)` on `transactions` and `import_row_errors` so redelivered messages can be reprocessed from row 0.
- Checkpoint: `import_refs.checkpoint_row_no` is saved only *after* a batch is stored; a rerun still parses and counts from row 1 but skips writing rows ≤ checkpoint. Never save it before the insert.
- `success_rows` counts valid parsed rows, not inserted rows (inserts are 0 on reprocessing); reconcile with `count(*)` before `import.completed`.
- Status events carry **absolute** counts applied with `GREATEST`, and never overwrite a terminal status — events can arrive duplicated or out of order.
- Retries: quorum queues with `x-delivery-limit: 3`; on the last delivery the worker publishes `import.failed`. A sweeper republishes jobs stuck in `PENDING` > 5 min (stand-in for an outbox).
- Ownership: transaction-service keeps a local `import_refs(import_id, client_id, status, checkpoint_row_no)` projection from events; every query filters by `client_id` from the JWT `sub`.
- JWT private keys are mounted files/secrets, never stored in DB. Locally `JWT_GENERATE_KEY=true` creates the PEM once (compose: `authkeys` volume; host: `apps/auth-service/.keys/`, gitignored).

## Conventions

- kebab-case files with Nest suffixes (`*.service.ts`, `*.controller.ts`, `*.module.ts`); specs live next to source as `*.spec.ts`.
- Errors: domain error classes → global exception filter → RFC 7807 problem+json, no stack traces in responses.
- Logging: `nestjs-pino` JSON; propagate `x-correlation-id` over HTTP and as an AMQP message header.
- Parser tests are table-driven; `StoragePort` has one contract test suite run against every adapter.

## Intentionally out of scope

API gateway, separate storage-service, transactional outbox, parallel chunked processing, table partitioning, frontend — mention as future work in README rather than implementing.
