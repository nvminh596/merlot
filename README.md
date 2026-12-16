# Bank Reconciliation System

Back-office clients upload bank statements (CSV or Excel, **1M+ rows**) over HTTP. Every row becomes one transaction record in PostgreSQL. Bad rows are kept with a reason instead of failing the whole file.

Three NestJS services talk to each other synchronously (JWT/JWKS over HTTP) and asynchronously (RabbitMQ events):

| Service | Port | Responsibility |
|---|---|---|
| `auth-service` | 3001 | OAuth2 client-credentials → JWT (RS256); publishes the JWKS. |
| `import-service` | 3002 | Streams the upload to object storage, de-duplicates by SHA-256, tracks job status, publishes `import.requested`. |
| `transaction-service` | 3003 | Worker: streams the file, parses and validates it, writes rows in batches, reports progress. Also the query API for transactions and row errors. |

```mermaid
flowchart LR
  C([Client]) -->|token| A[auth-service]
  C -->|upload / status| I[import-service]
  C -->|query| T[transaction-service]
  I & T -.->|JWKS| A
  I -->|import.requested| Q[[RabbitMQ]]
  Q --> T
  T -->|import.started / progress / completed / failed| Q
  Q --> I
  I & T --> S[(RustFS / S3)]
  A & I & T --> P[(PostgreSQL)]
```

Full diagrams (components, infrastructure, sequence, data model) and the failure-handling table are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. The design record (decisions D1–D16, task log, measurements) is in [docs/PLAN.md](docs/PLAN.md).

Measured locally in Docker, 1,000,000 rows with 1% invalid: **CSV ≈ 14 s, XLSX ≈ 27 s** from upload to `COMPLETED`, worker peak RSS **≈ 130 MB**.

---

## 1. Run it locally

### Prerequisites

- Docker with Compose v2 (tested with Docker Engine 29.4 / Compose 5.1).
- Free local ports: `3001-3003`, `5672`, `15672`, `9000`, `9001`, `55432`. All are bound to `127.0.0.1`.
- Only to run tests or services outside Docker: Node.js **24** (≥ 22.18 works) and npm.

### Start everything

```bash
git clone <this repository> bank-recon && cd bank-recon
docker compose -f deploy/docker-compose.yml up -d --build --wait
```

This starts Postgres, RabbitMQ, RustFS (an S3-compatible object store) and the three services. Each service runs its own database migrations on boot. The `imports` bucket is created automatically, and two demo API clients are seeded:

| client_id | client_secret | scopes |
|---|---|---|
| `backoffice` | `backoffice_dev_secret` | `imports:write imports:read transactions:read` |
| `partner-demo` | `partner_demo_dev_secret` | same (used to show that clients cannot see each other's data) |

Check that the services are up:

```bash
curl -s http://localhost:3001/health
curl -s http://localhost:3002/health
curl -s http://localhost:3003/health
```

Each returns `{"status":"ok",...}`. Other useful UIs:

- **API docs (OpenAPI/Swagger):** http://localhost:3002/docs and http://localhost:3003/docs.
- **RabbitMQ:** http://localhost:15672 (`recon` / `recon_dev_pw`).
- **RustFS console:** http://localhost:9001/rustfs/console/ (`recon` / `recon_dev_pw`).

Stop with `docker compose -f deploy/docker-compose.yml down`. Add `-v` to also delete the data volumes.

### Run the services on the host (development)

```bash
npm ci
docker compose -f deploy/docker-compose.yml up -d --wait postgres rabbitmq rustfs
for s in auth import transaction; do cp apps/$s-service/.env.example apps/$s-service/.env; done
npm run migration:run
```

Each service runs in watch mode and never returns, so start each one in **its own terminal**, from the repository root:

```bash
npm run start:auth
```

```bash
npm run start:import
```

```bash
npm run start:transaction
```

Wait until each prints `Nest application successfully started`, or until `curl -s localhost:3002/health` returns `{"status":"ok",...}`.

On the host, Postgres listens on port 55432. Stop the Docker copies of the three services first, since they use the same ports.

### Tests

```bash
npm test                                     # unit tests (no infrastructure needed)
DB_TESTS=1 npm test                          # + repository SQL tests against the compose Postgres
S3_CONTRACT_ENDPOINT=http://127.0.0.1:9000 npm test -- libs/storage   # StoragePort contract against RustFS
npm run lint && npm run build
```

### Generate a large file

```bash
npm run gen-data -- csv 1000000 ./tmp/1m.csv
npm run gen-data -- xlsx 1000000 ./tmp/1m.xlsx
```

Every 100th generated row is deliberately invalid. `tmp/` is git-ignored.

---

## 2. Verify the APIs with cURL

The commands below use only `curl` and `sed`. Shell variables only carry values between steps; each request shows its full URL, headers and payload. Small sample files are in [`samples/`](samples): the two rows from the assignment, a few more valid rows, and a few rows that are invalid on purpose.

### 2.1 Get an access token — `auth-service`

**Option A: client credentials in a Basic auth header.**

```bash
curl -s -X POST 'http://localhost:3001/api/v1/auth/token' \
  -H 'Authorization: Basic YmFja29mZmljZTpiYWNrb2ZmaWNlX2Rldl9zZWNyZXQ=' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=client_credentials'
```

`YmFja29m…` is `base64("backoffice:backoffice_dev_secret")`.

**Option B: client credentials in the form body.**

```bash
curl -s -X POST 'http://localhost:3001/api/v1/auth/token' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=client_credentials&client_id=backoffice&client_secret=backoffice_dev_secret'
```

Response (`200`, `Cache-Control: no-store`):

```json
{"access_token":"eyJhbGciOiJSUzI1NiIsImtpZCI6Ii4uLiIsInR5cCI6ImF0K2p3dCJ9...","token_type":"Bearer","expires_in":900,"scope":"imports:write imports:read transactions:read"}
```

Keep the token for the next steps (and one for the second client):

```bash
TOKEN=$(curl -s -X POST 'http://localhost:3001/api/v1/auth/token' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=client_credentials&client_id=backoffice&client_secret=backoffice_dev_secret' \
  | sed -E 's/.*"access_token":"([^"]+)".*/\1/')

PARTNER_TOKEN=$(curl -s -X POST 'http://localhost:3001/api/v1/auth/token' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=client_credentials&client_id=partner-demo&client_secret=partner_demo_dev_secret' \
  | sed -E 's/.*"access_token":"([^"]+)".*/\1/')
```

The public keys that the other services use to verify tokens:

```bash
curl -s 'http://localhost:3001/.well-known/jwks.json'
```

A wrong secret returns `401` as `application/problem+json`:

```bash
curl -s -X POST 'http://localhost:3001/api/v1/auth/token' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=client_credentials&client_id=backoffice&client_secret=wrong'
```

The token endpoint is rate-limited to 20 requests per minute per IP; going over returns `429`.

### 2.2 Upload a file — `import-service`

```bash
curl -s -i -X POST 'http://localhost:3002/api/v1/imports' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'x-correlation-id: readme-demo-1' \
  -F 'file=@samples/transactions.csv;type=text/csv'
```

Response `202 Accepted`, with header `Location: /api/v1/imports/<importId>`:

```json
{"importId":"8d4c…","status":"PENDING","fileName":"transactions.csv","fileType":"csv","fileSize":428,"totalRows":0,"successRows":0,"failedRows":0,"errorMessage":null,"createdAt":"…","startedAt":null,"finishedAt":null}
```

- Use multipart field `file`, with a `.csv` or `.xlsx` file of at most 200 MB.
- The file content must match its extension: an XLSX must be a zip; a CSV must be UTF-8 text.
- `x-correlation-id` is optional. It is propagated to every log line and every message for this import.

Keep the id:

```bash
IMPORT_ID=$(curl -s -X POST 'http://localhost:3002/api/v1/imports' \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@samples/transactions.xlsx' \
  | sed -E 's/.*"importId":"([^"]+)".*/\1/')
echo "$IMPORT_ID"
```

Uploading **the same file again** returns `200` with the existing job (same `importId`) instead of importing it twice:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST 'http://localhost:3002/api/v1/imports' \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@samples/transactions.xlsx'
```

Rejected uploads all return `application/problem+json`:

| Request | Status |
|---|---|
| No token | `401` |
| Token without the `imports:write` scope | `403` |
| Not multipart, or no `file` field | `415` / `400` |
| Extension other than `.csv`/`.xlsx`, or content that does not match the extension | `415` |
| Larger than `MAX_UPLOAD_BYTES` | `413` |
| Empty file | `400` |

For example:

```bash
curl -s -X POST 'http://localhost:3002/api/v1/imports' \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@samples/transactions.csv;filename=transactions.xlsx'
```

```json
{"type":"about:blank","title":"Unsupported Media Type","status":415,"instance":"/api/v1/imports","correlationId":"…","detail":"File content does not match .xlsx"}
```

### 2.3 Check the import status — `import-service`

```bash
curl -s "http://localhost:3002/api/v1/imports/$IMPORT_ID" \
  -H "Authorization: Bearer $TOKEN"
```

```json
{"importId":"…","status":"COMPLETED_WITH_ERRORS","fileName":"transactions.xlsx","fileType":"xlsx","fileSize":6718,"totalRows":4,"successRows":3,"failedRows":1,"errorMessage":null,"createdAt":"…","startedAt":"…","finishedAt":"…"}
```

The status goes `PENDING` → `PROCESSING` → `COMPLETED` | `COMPLETED_WITH_ERRORS` | `FAILED`. Counts are updated every 50,000 rows while a job is processing. Another client asking for this id gets `404`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' "http://localhost:3002/api/v1/imports/$IMPORT_ID" \
  -H "Authorization: Bearer $PARTNER_TOKEN"
```

### 2.4 List transactions — `transaction-service`

```bash
curl -s "http://localhost:3003/api/v1/transactions?importId=$IMPORT_ID&limit=2" \
  -H "Authorization: Bearer $TOKEN"
```

```json
{"data":[
  {"id":"…","importId":"…","rowNo":2,"txnAt":"2020-03-20T13:20:11.000Z","content":"Any text there","amount":"-50000","type":"WITHDRAW"},
  {"id":"…","importId":"…","rowNo":1,"txnAt":"2020-03-21T03:20:11.000Z","content":"Any text there","amount":"100000","type":"DEPOSIT"}],
 "nextCursor":"eyJ0Ijoi…"}
```

- `txnAt` is UTC. The file's `21/03/2020 10:20:11` is read in `SOURCE_TIMEZONE` (default `Asia/Ho_Chi_Minh`, +07:00).
- `amount` is signed VND as a **string**, because a bigint does not fit safely in a JSON number. Deposits are positive and withdrawals negative.

Query parameters (all optional):

| Parameter | Meaning |
|---|---|
| `importId` | Only this import. Another client's import returns `404`. |
| `from` / `to` | ISO 8601 range on `txnAt`; `from` inclusive, `to` exclusive (e.g. `2020-03-21T00:00:00%2B07:00`). |
| `limit` | 1–500, default 100. |
| `cursor` | The `nextCursor` of the previous page. |
| `includePending` | `true` to include imports that are still processing. By default only finished imports are returned. |

Results are ordered by `(txnAt, id)` with keyset pagination, so deep pages stay fast. Next page:

```bash
CURSOR=$(curl -s "http://localhost:3003/api/v1/transactions?importId=$IMPORT_ID&limit=2" \
  -H "Authorization: Bearer $TOKEN" | sed -E 's/.*"nextCursor":"([^"]+)".*/\1/')
curl -s "http://localhost:3003/api/v1/transactions?importId=$IMPORT_ID&limit=2&cursor=$CURSOR" \
  -H "Authorization: Bearer $TOKEN"
```

Filtered by time, across all of the caller's imports:

```bash
curl -s 'http://localhost:3003/api/v1/transactions?from=2020-03-21T00:00:00%2B07:00&to=2020-03-23T00:00:00%2B07:00' \
  -H "Authorization: Bearer $TOKEN"
```

### 2.5 List rejected rows — `transaction-service`

```bash
curl -s "http://localhost:3003/api/v1/imports/$IMPORT_ID/errors?limit=100" \
  -H "Authorization: Bearer $TOKEN"
```

```json
{"data":[{"rowNo":4,"rawData":"[\"23/03/2020 14:45:00\",\"Decimal amount is rejected\",\"100.000,50\",\"Deposit\"]","reason":"invalid amount '100.000,50': expected e.g. 50000, 50.000 or -50.000"}],"nextCursor":null}
```

- `rowNo` is the 1-based data row, excluding the header.
- `rawData` is the original line for a CSV, or the cell values for an XLSX.
- Another client gets `404`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' "http://localhost:3003/api/v1/imports/$IMPORT_ID/errors" \
  -H "Authorization: Bearer $PARTNER_TOKEN"
```

### 2.6 Import a million rows

```bash
npm run gen-data -- csv 1000000 ./tmp/1m.csv
BIG_ID=$(curl -s -X POST 'http://localhost:3002/api/v1/imports' \
  -H "Authorization: Bearer $TOKEN" -F 'file=@tmp/1m.csv' \
  | sed -E 's/.*"importId":"([^"]+)".*/\1/')
watch -n 2 "curl -s http://localhost:3002/api/v1/imports/$BIG_ID -H 'Authorization: Bearer $TOKEN'"
```

The token is valid for 15 minutes; request a new one when calls start returning `401`.

---

## 3. File format and validation rules

| Column | Rule |
|---|---|
| `date` | `dd/MM/yyyy HH:mm:ss`, a real calendar date and time. Read in `SOURCE_TIMEZONE`. In Excel, a date-formatted cell also works. |
| `content` | Free text, at most 1,000 characters. |
| `amount` | Whole VND, no decimals. `.` is only a thousands separator: `50000`, `50.000`, `+50.000` and `-50.000` are valid. `100.000,50`, `1.00.000` and `0` are rejected. The sign is optional and taken from `type`; a sign that contradicts `type` is rejected. In Excel, a numeric cell also works. |
| `type` | `Deposit` or `Withdraw` (case-insensitive). |

- Header names are matched case-insensitively and may come in any order.
- CSV files can be separated by `,` or `;`, and may have a UTF-8 BOM.
- XLSX files are read from every sheet that has a valid header.
- A row that breaks a rule goes to `import_row_errors`.
- A file that cannot be read at all fails the import: wrong header, broken zip, or text that is not UTF-8.

---

## 4. Principles, patterns and practices

**Architecture**

- **Microservices with database-per-service.** One Postgres instance, but each service has its own schema *and* its own login role, so another service's tables are physically inaccessible. There are no cross-schema foreign keys; cross-service references are logical only.
- **Event-driven processing.** The upload returns `202` immediately; the work happens asynchronously in the worker. The services share only message contracts (`libs/contracts`), never code paths or tables.
- **Ports and adapters.** Object storage sits behind `StoragePort`, with `S3StorageAdapter` (RustFS, AWS S3) and `LocalFsStorageAdapter`, chosen by configuration. One contract test suite runs against every adapter.
- **Strategy + factory.** `readRows(fileType, stream)` picks a CSV or XLSX reader. Both yield the same `SourceRow`, so validation is written once.
- **Local read model.** transaction-service keeps `import_refs` (who owns which import), built from events, so it can authorize queries without calling import-service.

**Streaming for large files.** Nothing ever holds a whole file in memory:

- The upload is piped from the socket to object storage while being hashed.
- The worker pipes from storage through the parser to the database in batches of 5,000 rows, with natural backpressure.
- The XLSX reader is a small SAX-based reader on `unzipper` + `saxes`, because exceljs' streaming reader breaks on workbooks whose parts are stored out of order.
- Result: about 130 MB peak RSS for 1M XLSX rows.

**Reliability and idempotency.** Every step is safe to repeat:

- **Duplicate uploads:** a partial unique index on `(client_id, sha256)` makes a re-upload return the existing job; its new object is deleted.
- **Redelivered work:** `UNIQUE(import_id, row_no)` with `ON CONFLICT DO NOTHING` means a redelivered message never duplicates rows. It parses the file again from row 1, so counts are recomputed, then reconciled against `count(*)` before the import completes. It only *writes* rows after a per-import checkpoint saved after each stored batch: a worker killed at row 900k of 1M finishes in about 7 s instead of 14 s.
- **Status events** carry absolute counts and never overwrite a final status, so duplicated or reordered events are harmless.
- **Message safety:** RabbitMQ quorum queues, persistent messages and publisher confirms. The worker acks only after the work is done.
- **Retries:** bounded, with backoff (D11). Exhausted messages go to a dead-letter queue, and the job is marked `FAILED` with the reason.
- **Lost publish:** a sweeper republishes jobs stuck in `PENDING`. This is a simple stand-in for a transactional outbox.

**Security**

- **Tokens:** OAuth2 client credentials with short-lived RS256 JWTs (`typ at+jwt`, `iss`/`aud`/`exp` checked, algorithm pinned).
- **Verification:** services verify tokens offline against the cached JWKS and enforce a scope per route (`@Scopes(...)`).
- **Secrets:**
  - Client secrets are stored as scrypt hashes, compared in constant time, and unknown clients take the same time as known ones.
  - The signing key is a mounted file, never stored in the database.
- **Tenant isolation:** every query is filtered by the caller's `client_id`. Another client's import is reported as `404`, so ids cannot be probed.
- **Input validation:**
  - Uploads have a size cap, an extension whitelist, a magic-byte check and a single-file/field limit.
  - Query parameters are validated with Joi.
  - Pagination cursors are opaque and validated; a tampered cursor gets `400`, never a `500`.
- **Hardening:** `helmet` headers, rate limiting on the token endpoint, and parameterized SQL everywhere.
- **Errors:** RFC 7807 problem+json with no stack traces. Services run as a non-root user and all ports are bound to localhost.

**Data correctness**

- **Money:** a signed `bigint` in VND, never a float. A DB `CHECK` enforces deposit > 0 and withdraw < 0.
- **Time:** timestamps are stored as `timestamptz`, parsed in a configurable source time zone (DST-aware).

**Observability.** Structured JSON logs (pino) carry a correlation id from the HTTP request through every message and log line of an import. `/health` exposes a database ping (Terminus).

**Practices**

- TypeScript strict mode, ESLint and Prettier.
- Fail-fast configuration validated with Joi at boot.
- Explicit SQL migrations, run on boot.
- Unit tests next to the code; table-driven parser tests.
- Real-dependency tests where mocks would lie: SQL against Postgres, and the S3 contract against RustFS.

---

## 5. Folder structure

```
apps/                         independently deployable NestJS services
  auth-service/src/
    clients/                  API clients: scrypt secrets, repository
    token/                    token endpoint, JWKS, signing key
  import-service/src/
    imports/                  upload streaming, job repository, status consumer, PENDING sweeper
  transaction-service/src/
    ingestion/                RabbitMQ worker + batch writer
      parser/                 CSV/XLSX row readers, row validator
    query/                    transactions / row-errors query API
  */src/database/             schema migrations + DataSource (one schema per service)
libs/                         shared code (imported as @app/*)
  common/                     CoreModule (config, logging, TypeORM, health), bootstrap, RFC 7807 filter
  auth/                       JWT guard (JWKS) + @Scopes decorator
  storage/                    StoragePort + S3 / local adapters + contract tests
  contracts/                  event payloads, routing keys, RabbitMQ topology helpers
deploy/                       Dockerfile, docker-compose.yml, Postgres roles, RustFS buckets
docs/                         ARCHITECTURE.md (diagrams), PLAN.md (design record)
samples/                      small CSV/XLSX files for the cURL walkthrough
scripts/gen-data.mts          large test-file generator
```

Conventions: kebab-case files with Nest suffixes (`*.service.ts`, `*.controller.ts`, `*.module.ts`); each spec sits next to its source as `*.spec.ts`.

## 6. Key libraries and frameworks

| Area | Library | Why |
|---|---|---|
| Framework | NestJS 12 (Express), TypeScript 6 | Modules + DI, monorepo mode (`apps/*`, `libs/*`). |
| Database | PostgreSQL 17, TypeORM (migrations + `DataSource.query`), `pg` | Explicit SQL for the hot paths (`unnest` batch insert, keyset queries). |
| Messaging | RabbitMQ 4, `@golevelup/nestjs-rabbitmq` (amqplib) | Topic exchange, quorum queues, DLX, publisher confirms. |
| Object storage | `@aws-sdk/client-s3` + `lib-storage`, RustFS locally | Multipart streaming upload; the same code works with AWS S3. |
| Upload | `busboy` | Streaming multipart parser (no in-memory buffering). |
| Parsing | `csv-parse`; `unzipper` + `saxes` | Streaming CSV; streaming XLSX (own reader). |
| Auth | `jose`, `node:crypto` scrypt, `@nestjs/throttler` | JWT/JWKS signing and verification, password hashing, rate limit. |
| Config / validation | `@nestjs/config`, `joi` | Validated environment, request query validation. |
| Logging / health | `nestjs-pino`, `@nestjs/terminus` | JSON logs with correlation id, health checks. |
| Security headers / docs | `helmet`, `@nestjs/swagger` | HTTP hardening, OpenAPI at `/docs`. |
| Tests | Jest, ts-jest, supertest; `exceljs`/`jszip` for fixtures | Unit + HTTP-level tests. |

---

## 7. Limitations and future work

- **Transactional outbox** instead of the `PENDING` sweeper, so publishing is atomic with the job insert.
- **Presigned direct-to-S3 upload** for very large files, keeping import-service off the data path. Large files already stream, so this is about bandwidth, not memory.
- **Parallel processing** of one large import, by splitting it into chunks (`worker_threads` or several workers per chunk). Today one import runs on one worker; throughput scales with the number of workers.
- **Partition `transactions`** by time or import once it reaches hundreds of millions of rows.
- **Stuck `PROCESSING`:** if a worker keeps crashing (for example OOM) on its last allowed delivery, the broker dead-letters the message without an `import.failed` event. A sweeper for jobs stuck in `PROCESSING` would close this gap.
- **Signing-key rotation:** the JWKS supports several keys, but only one active key is loaded today.
- **Query cost:** queries over all of a client's imports cost roughly `imports × limit`. With thousands of imports per client, add `client_id` to `transactions` with its own index.
- An **API gateway**, TLS, metrics/tracing (OpenTelemetry), and a CI pipeline would come with a real deployment.
