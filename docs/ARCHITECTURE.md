# Architecture

Diagrams are Mermaid (rendered by GitHub). Design decisions D1–D15 referenced below are in [PLAN.md](PLAN.md).

## 1. Components

```mermaid
flowchart LR
  client([Back-office client])

  subgraph auth["auth-service :3001"]
    token["POST /api/v1/auth/token<br/>client_credentials → JWT RS256"]
    jwks["GET /.well-known/jwks.json"]
  end

  subgraph imp["import-service :3002"]
    upload["POST /api/v1/imports<br/>busboy stream + SHA-256"]
    status["GET /api/v1/imports/:id"]
    statusConsumer["status consumer<br/>(import.*)"]
    sweeper["PENDING sweeper"]
  end

  subgraph txn["transaction-service :3003"]
    worker["import worker<br/>stream → parse → validate → batch 5k"]
    query["GET /api/v1/transactions<br/>GET /api/v1/imports/:id/errors"]
  end

  mq[["RabbitMQ<br/>topic exchange bank.recon<br/>quorum queues + DLX"]]
  s3[("Object storage<br/>RustFS / S3")]
  pg[("PostgreSQL<br/>schemas: auth · imports · transactions")]

  client -- "1. client id + secret" --> token
  client -- "2. Bearer JWT + multipart file" --> upload
  client -- "Bearer JWT" --> status
  client -- "Bearer JWT" --> query

  upload -- "JWKS (cached, sync HTTP)" --> jwks
  query -- "JWKS (cached, sync HTTP)" --> jwks

  upload -- "stream object" --> s3
  upload -- "import.requested" --> mq
  sweeper -- "republish stale PENDING" --> mq
  mq -- "import.requested" --> worker
  worker -- "stream object" --> s3
  worker -- "import.started / progress / completed / failed" --> mq
  mq -- "import.*" --> statusConsumer

  token --- pg
  upload --- pg
  statusConsumer --- pg
  worker --- pg
  query --- pg
```

**Inter-service communication**

| From → To | Style | What |
|---|---|---|
| import / transaction → auth | sync HTTP | Fetch the JWKS once, cache it (10 min), verify every JWT offline (`libs/auth`). |
| import → transaction | async, RabbitMQ | `import.requested` (work item). |
| transaction → import | async, RabbitMQ | `import.started`, `import.progress`, `import.completed`, `import.failed` (status projection). |

The only shared code between import and transaction services is `libs/contracts` (routing keys and payload types). The file itself never goes through the broker: the message carries a storage key and both services stream the object.

## 2. Infrastructure (local, `deploy/docker-compose.yml`)

```mermaid
flowchart TB
  subgraph host["Developer machine (ports bound to 127.0.0.1)"]
    direction TB
    subgraph net["compose network"]
      auth["auth-service<br/>node:24-alpine · :3001"]
      imp["import-service<br/>node:24-alpine · :3002"]
      txn["transaction-service<br/>node:24-alpine · :3003<br/>heap 192 MB · mem_limit 512 MB"]
      pg[("postgres:17-alpine<br/>:5432 → host 55432")]
      mq[["rabbitmq:4-management<br/>:5672 · UI :15672"]]
      s3[("rustfs/rustfs:1.0.7<br/>S3 :9000 · console :9001")]
    end
    vols[("volumes: pgdata · objectdata · authkeys")]
  end

  auth --> pg
  imp --> pg & mq & s3
  txn --> pg & mq & s3
  imp & txn -. JWKS .-> auth
  pg & s3 & auth -.-> vols
```

- One Postgres instance, **one schema and one login role per service** (`deploy/postgres/init/01-service-roles.sh`); a service cannot read another's schema (`permission denied`). No cross-schema foreign keys (D5).
- Each service runs its own migrations on boot (`DB_MIGRATIONS_RUN=true`).
- The JWT signing key is a PEM file on the `authkeys` volume, generated once on first boot locally (`JWT_GENERATE_KEY=true`); in production it would be a mounted secret. It is never stored in the database.
- Storage is selected by `STORAGE_DRIVER` (`s3` for RustFS/AWS S3, `local` for a directory).
- Production shape (not built here): the same containers behind a TLS-terminating load balancer, managed Postgres, managed RabbitMQ, S3; transaction-service scaled horizontally (one import per instance at a time, `prefetch 1`).

## 3. Import flow

```mermaid
sequenceDiagram
  autonumber
  actor C as Client
  participant A as auth-service
  participant I as import-service
  participant S as Object storage
  participant Q as RabbitMQ
  participant T as transaction-service
  participant DB as Postgres

  C->>A: POST /auth/token (client_credentials)
  A-->>C: access_token (JWT RS256, 15 min)
  C->>I: POST /imports (multipart file, Bearer)
  I->>I: verify JWT via cached JWKS, scope imports:write
  I->>S: stream upload (hash SHA-256, size cap, magic-byte check)
  I->>DB: INSERT import_jobs PENDING<br/>ON CONFLICT (client_id, sha256) → existing job
  alt same file already imported
    I->>S: delete the new object
    I-->>C: 200 existing job
  else new file
    I->>Q: publish import.requested (persistent, confirm)
    I-->>C: 202 Accepted + Location
  end

  Q->>T: deliver import.requested (prefetch 1)
  T->>DB: upsert import_refs (ownership) → PROCESSING
  T->>Q: import.started
  T->>S: stream download
  loop every 5,000 rows
    T->>DB: INSERT … SELECT unnest(…) ON CONFLICT (import_id,row_no) DO NOTHING
    T->>DB: import_refs.checkpoint_row_no = last row of the batch
    T-->>Q: import.progress (every 50k rows, absolute counts)
  end
  T->>DB: reconcile count(*) with parsed counts
  T->>Q: import.completed (absolute counts)
  T->>DB: import_refs → COMPLETED / COMPLETED_WITH_ERRORS
  T->>Q: ack

  Q->>I: import.* events
  I->>DB: UPDATE import_jobs: counts via GREATEST, final counts as-is,<br/>never leave a terminal status

  C->>I: GET /imports/:id → status + counts
  C->>T: GET /transactions?importId=… (keyset pages)
```

**Failure handling**

| Failure | What happens |
|---|---|
| Broker down while accepting the upload | Job stays `PENDING`; the sweeper republishes it after 5 min. |
| Worker crashes mid-file | Message is unacked → redelivered → file parsed again from row 1 (counts are recomputed, not accumulated) but only rows after `import_refs.checkpoint_row_no` are written; unique `(import_id, row_no)` keeps rows exactly-once if the checkpoint lags one batch. Killed at 900k of 1M rows: 6.6 s to finish instead of 13.8 s. |
| Transient error (DB, storage) | Backoff 1 s / 2 s / 4 s, republish with `x-retry-count`, ack the original. RabbitMQ 4 does not count `nack(requeue)` toward `x-delivery-limit`, so the worker counts itself. |
| Retries exhausted (crashes + retries ≥ 3) | `import.failed` → job `FAILED`; message dead-lettered to `transaction.import-requested.dlq`. |
| Unreadable file (bad header, not a zip, not UTF-8) | `import.failed` immediately, message acked (retrying cannot help). |
| Bad row | Stored in `import_row_errors` with the raw row and the reason; the import ends `COMPLETED_WITH_ERRORS`. |
| Duplicate / out-of-order status events | Absolute counts + terminal-status guard make updates idempotent. |

## 4. Data model

```mermaid
erDiagram
  API_CLIENTS {
    uuid id PK
    varchar client_id UK
    varchar secret_hash "scrypt"
    text_array scopes
    boolean is_active
  }
  IMPORT_JOBS {
    uuid id PK
    varchar client_id "JWT sub"
    varchar file_name
    varchar file_type "csv | xlsx"
    bigint file_size
    varchar storage_key
    char sha256 "unique per client unless FAILED"
    varchar status "PENDING → PROCESSING → COMPLETED[_WITH_ERRORS] | FAILED"
    int total_rows
    int success_rows
    int failed_rows
  }
  IMPORT_REFS {
    uuid import_id PK "= import_jobs.id (logical)"
    varchar client_id
    varchar status
    int checkpoint_row_no "last row of a fully stored batch"
  }
  TRANSACTIONS {
    bigint id PK
    uuid import_id "UNIQUE(import_id, row_no)"
    int row_no
    timestamptz txn_at
    text content
    bigint amount "signed VND: deposit > 0, withdraw < 0"
    varchar type "DEPOSIT | WITHDRAW"
  }
  IMPORT_ROW_ERRORS {
    bigint id PK
    uuid import_id "UNIQUE(import_id, row_no)"
    int row_no
    text raw_data
    varchar reason
  }

  IMPORT_JOBS ||..|| IMPORT_REFS : "projected via events"
  IMPORT_REFS ||--o{ TRANSACTIONS : "owns"
  IMPORT_REFS ||--o{ IMPORT_ROW_ERRORS : "owns"
```

Schemas: `auth.api_clients`, `imports.import_jobs`, `transactions.{import_refs, transactions, import_row_errors}`. Dotted lines are logical references across schemas (no foreign key). Indexes worth knowing:

- `imports.import_jobs`: partial unique `(client_id, sha256) WHERE status <> 'FAILED'` — re-uploading the same file returns the same job; a failed one can be retried.
- `transactions.transactions`: `(import_id, txn_at, id)` for keyset pagination per import.
