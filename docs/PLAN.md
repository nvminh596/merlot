# Plan: Bank Reconciliation System – Import giao dịch

**Source**: `Assignment - BE.pdf`
**Stack**: NestJS (TypeScript), PostgreSQL, RabbitMQ, RustFS (S3-compatible) / AWS S3
**Complexity**: Large (~25–32h)
**Status**: Đã chốt system design + DB schema, đã áp review v1 (C1–C4, H1–H7) — chưa implement

## Summary

Hệ thống cho back office import file CSV/XLSX (>1 triệu dòng) qua HTTP. Gồm 3 service NestJS: `auth-service` cấp JWT RS256 + JWKS, `import-service` nhận upload stream lên object storage và tạo job, `transaction-service` là worker parse stream + bulk insert theo batch (`unnest`) vào Postgres và có API truy vấn. Giao tiếp: **sync HTTP** (JWKS, có cache) và **async RabbitMQ** (lệnh + event trạng thái). Object storage đi qua `StoragePort` (lib) để thay RustFS ↔ AWS S3 (hay bất kỳ S3-compatible nào) bằng config.

## Quyết định đã chốt

| # | Quyết định | Lý do |
|---|---|---|
| D1 | NestJS monorepo (`apps/*`, `libs/*`) — Nest CLI, không Nx | Shared code, deploy độc lập |
| D2 | 3 service: auth, import, transaction | Tách trách nhiệm; đủ 2 kiểu inter-service |
| D3 | Storage là **lib port/adapter**, không phải service | Không thêm hop stream file lớn; RustFS S3-compatible → 1 `S3StorageAdapter` + `LocalFsStorageAdapter` |
| D4 | Xử lý async: upload trả `202`, worker xử lý | 1M dòng không thể chạy trong HTTP request |
| D5 | Database-per-service: 1 Postgres, 3 schema, **không FK xuyên schema** | Có thể tách DB sau |
| D6 | `amount bigint` có dấu (VND, **không phần thập phân**). Input: `50000`, `50.000`, `+50.000`, `-50.000` đều hợp lệ (`.` chỉ là phân cách nghìn). **Dấu suy ra từ `type`** nếu không có; có dấu mà ngược `type` → dòng lỗi. Lưu Deposit dương, Withdraw âm | Không float; bigint chính xác + nhanh hơn numeric; CHECK khớp type ↔ dấu |
| D7 | `txn_at timestamptz`, parse theo `SOURCE_TIMEZONE` (mặc định `Asia/Ho_Chi_Minh`) | File không có TZ |
| D8 | Idempotency: partial unique `(client_id, sha256) WHERE status <> 'FAILED'` cho job; `UNIQUE(import_id,row_no)` + `ON CONFLICT DO NOTHING` cho transaction | Upload trùng / redeliver an toàn; file từng FAILED được upload lại |
| D9 | Status event ghi **số tuyệt đối**; progress update bằng `GREATEST(...)`, event cuối (`completed`/`failed`) lấy số đã đối soát nguyên văn; **không ghi đè trạng thái cuối** (`COMPLETED*`/`FAILED`) | An toàn với event trùng **và** sai thứ tự |
| D10 | JWT RS256, private key mount file/secret, JWKS public với `kid` | Service khác verify offline; xoay vòng key |
| D11 | Queue dùng **quorum queue** với `x-delivery-limit: 3`. RabbitMQ 4 chỉ đếm `x-delivery-count` khi consumer chết (đã verify: `nack(requeue)` **không** được đếm → lặp vô hạn), nên lỗi tạm thời được retry bằng cách chờ backoff 1s/2s/4s, publish lại bản sao có header `x-retry-count` rồi mới ack bản gốc. Lần thử cuối = `x-delivery-count + x-retry-count >= 3` → publish `import.failed` + `nack(false)` vào DLQ. File hỏng/không tồn tại → `import.failed` + ack ngay | Classic queue không đếm retry |
| D12 | **Sweeper** trong import-service (`@nestjs/schedule`): republish job `PENDING` > 5 phút | Thay outbox bằng cách rẻ; worker idempotent nên republish an toàn |
| D13 | **Ownership**: transaction-service giữ `transactions.import_refs(import_id, client_id, status)` từ event; mọi query lọc theo `client_id` = JWT `sub` | Chặn IDOR giữa các client |
| D14 | `success_rows` = số dòng **hợp lệ đã parse**, không phải số dòng inserted; trước `completed` đối soát `count(*)` | Đúng khi xử lý lại sau redeliver |
| D15 | Object storage local dùng **RustFS** (`rustfs/rustfs:1.0.7`) thay MinIO — MinIO đã ngừng phát hành image (repo Docker Hub 404, `bitnami/minio` 0 tag). Bucket tạo bằng bootstrap có sẵn của RustFS (`deploy/rustfs/buckets.json`), public access bị chặn mặc định | Chỉ đổi compose, không đổi code nhờ `StoragePort` (D3) |
| D16 | **Checkpoint**: sau mỗi batch ghi xong lưu `import_refs.checkpoint_row_no`; khi giao lại vẫn parse + đếm từ dòng 1 nhưng chỉ ghi các dòng sau checkpoint. Không nhảy byte offset (XLSX là zip, CSV có ô nhiều dòng) | Kill ở 900k/1M: 13,8s → 6,6s; checkpoint chậm 1 batch vẫn an toàn nhờ `ON CONFLICT` |

## Kiến trúc

```mermaid
flowchart LR
  C[Back office client] -->|POST /auth/token| AS[auth-service]
  C -->|POST /imports| IS[import-service]
  C -->|GET /transactions| TS[transaction-service]
  IS -.->|JWKS cached| AS
  TS -.->|JWKS cached| AS
  IS -->|StoragePort| OBJ[(RustFS / S3)]
  IS -->|import.requested| MQ[[RabbitMQ bank.recon]]
  MQ --> TS
  TS -->|import.started/progress/completed/failed| MQ
  MQ --> IS
  TS -->|StoragePort stream| OBJ
  AS & IS & TS --> PG[(PostgreSQL: auth / imports / transactions)]
```

### Luồng import
1. `POST /api/v1/auth/token` (client_credentials) → JWT (`scope`, `kid`, TTL 15').
2. `POST /api/v1/imports` multipart + Bearer → verify JWKS → `importId = uuid`, `storage_key = imports/{importId}` → busboy stream → `StoragePort.upload()` + SHA-256 on-the-fly → insert `import_jobs(PENDING)`. Nếu vi phạm unique `(client_id, sha256)` (job cũ chưa FAILED) → **xóa object vừa upload**, trả job cũ. Ngược lại publish `import.requested { importId, clientId, storageKey, fileType }` (persistent, publisher confirm) → **202** `{importId, status}`.
3. transaction-service consume (`prefetch=1`): upsert `import_refs(PROCESSING)` → `import.started` → stream file → parse → validate → batch 5k (`INSERT … SELECT FROM unnest($arrays) ON CONFLICT DO NOTHING` — 1 round trip/bảng/batch, thay cho temp table + `COPY` để khỏi thêm driver `pg-copy-streams`; 1M dòng CSV ghi xong ~13s); lỗi dòng → `import_row_errors`; mỗi 50k → `import.progress`; xong → đối soát `count(*)` → `import.completed` → `import_refs` = trạng thái cuối (publish trước, để nếu publish lỗi thì lần giao lại không bị bỏ qua) → **ack**.
4. import-service consume `import.*` → update `import_jobs` (GREATEST + không ghi đè trạng thái cuối). Client poll `GET /imports/:id`.
5. Lỗi: retry có đếm (D11); ở lần thử cuối worker publish `import.failed` → job `FAILED` → message vào DLQ.
6. Sweeper (mỗi phút): job `PENDING` > 5 phút → republish `import.requested`.

### RabbitMQ topology
- Exchange `bank.recon` (topic) + DLX `bank.recon.dlx`.
- Quorum queue `transaction.import-requested` ← `import.requested`, `x-delivery-limit: 3`, DLQ `transaction.import-requested.dlq`.
- Quorum queue `import.status-updates` ← `import.started|import.progress|import.completed|import.failed`, `x-delivery-limit: 10`, DLQ `import.status-updates.dlq`.
- Queue consume được khai báo bởi chính subscriber (`@RabbitSubscribe` + `quorumSubscription()`), DLQ khai báo trong `forRoot` — nếu chỉ khai báo trong `forRoot` thì consumer có thể đăng ký trước khi queue tồn tại (404 trên broker mới).

## DB schema

```sql
-- schema auth (auth-service)
CREATE TABLE auth.api_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id varchar(64) NOT NULL UNIQUE,
  secret_hash varchar(255) NOT NULL,           -- scrypt$N$r$p$salt$hash (node:crypto)
  name varchar(128) NOT NULL,
  scopes text[] NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- schema imports (import-service)
CREATE TABLE imports.import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id varchar(64) NOT NULL,              -- logical ref auth.api_clients.client_id
  file_name varchar(255) NOT NULL,
  file_type varchar(8) NOT NULL CHECK (file_type IN ('csv','xlsx')),
  file_size bigint NOT NULL,
  storage_key varchar(512) NOT NULL,
  sha256 char(64) NOT NULL,
  status varchar(32) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','FAILED')),
  total_rows int NOT NULL DEFAULT 0,
  success_rows int NOT NULL DEFAULT 0,
  failed_rows int NOT NULL DEFAULT 0,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- dedupe chỉ với job chưa FAILED → file lỗi được upload lại
CREATE UNIQUE INDEX ux_import_jobs_client_sha ON imports.import_jobs (client_id, sha256)
  WHERE status <> 'FAILED';
CREATE INDEX ON imports.import_jobs (client_id, created_at DESC);
CREATE INDEX ON imports.import_jobs (status, created_at) WHERE status = 'PENDING';  -- sweeper

-- schema transactions (transaction-service)
-- projection cục bộ từ event: ownership + trạng thái, không FK xuyên schema
CREATE TABLE transactions.import_refs (
  import_id uuid PRIMARY KEY,
  client_id varchar(64) NOT NULL,
  status varchar(32) NOT NULL,                 -- PROCESSING | COMPLETED | COMPLETED_WITH_ERRORS | FAILED
  checkpoint_row_no int NOT NULL DEFAULT 0,    -- dòng cuối của batch đã ghi xong (D16)
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON transactions.import_refs (client_id);

CREATE TABLE transactions.transactions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id uuid NOT NULL,                     -- logical ref imports.import_jobs.id
  row_no int NOT NULL,
  txn_at timestamptz NOT NULL,
  content text NOT NULL,
  amount bigint NOT NULL,                      -- VND, có dấu: Deposit > 0, Withdraw < 0
  type varchar(16) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (import_id, row_no),
  CHECK ((type = 'DEPOSIT' AND amount > 0) OR (type = 'WITHDRAW' AND amount < 0)),
  CHECK (length(content) <= 1000)
);
CREATE INDEX ON transactions.transactions (import_id, txn_at, id);  -- keyset theo từng import (thay (txn_at, id), xem Task 7)

CREATE TABLE transactions.import_row_errors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id uuid NOT NULL,
  row_no int NOT NULL,
  raw_data text NOT NULL,
  reason varchar(255) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (import_id, row_no)
);
```

## API

| Method | Endpoint | Service | Scope | Ghi chú |
|---|---|---|---|---|
| POST | `/api/v1/auth/token` | auth | — | `grant_type=client_credentials`, form-urlencoded hoặc Basic; rate-limit; response RFC 6749 `{access_token, token_type, expires_in, scope}` |
| GET | `/.well-known/jwks.json` | auth | — | Public keys |
| POST | `/api/v1/imports` | import | `imports:write` | multipart `file`; ≤ 200MB (config); → 202 |
| GET | `/api/v1/imports/:id` | import | `imports:read` | Trạng thái + số đếm; chỉ job của chính client |
| GET | `/api/v1/imports/:id/errors?cursor=&limit=` | transaction | `transactions:read` | Dòng lỗi; 404 nếu import không thuộc client (hoặc worker chưa bắt đầu); keyset theo `row_no` |
| GET | `/api/v1/transactions?importId=&from=&to=&cursor=&limit=&includePending=` | transaction | `transactions:read` | Keyset `(txn_at,id)`; luôn lọc theo `client_id` qua `import_refs`; mặc định chỉ import đã xong; `importId` của client khác → 404; response `{data, nextCursor}`, `amount` là string (bigint), `limit` 1–500 mặc định 100 |
| GET | `/health` | cả 3 | — | terminus: db, mq, storage |
| GET | `/docs` | cả 3 | — | Swagger |

Seed client: `backoffice` với scopes `imports:write imports:read transactions:read`.

## Key libraries

| Mục đích | Thư viện |
|---|---|
| Messaging | `@golevelup/nestjs-rabbitmq` |
| DB | TypeORM (migrations) + raw SQL qua `DataSource.query`; bulk insert bằng `unnest(arrays)` (không cần `pg-copy-streams`) |
| Upload | `busboy` (custom interceptor — **không** Multer memoryStorage) |
| Storage | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` |
| Parse | `csv-parse` (stream, UTF-8 strict qua `TextDecoder`); XLSX: reader tự viết trên `unzipper` (random access sau khi spool ra file tạm) + `saxes` (SAX). `exceljs` chỉ là devDependency để sinh fixture — `WorkbookReader` streaming của nó đọc sai khi sheet nằm trước sharedStrings/styles trong zip và chỉ trả sheet đầu |
| Auth | `jose` (ký RS256, JWKS, verify remote JWKS có cache — thay `@nestjs/jwt` + `passport-jwt` + `jwks-rsa`), `node:crypto` scrypt cho client secret (thay `argon2`, không cần native build), `@nestjs/throttler` |
| Config/validate | `@nestjs/config` + `joi`, `class-validator` |
| Ops | `nestjs-pino`, `@nestjs/terminus`, `@nestjs/throttler`, `helmet`, `@nestjs/swagger` |
| Test | Jest, `@nestjs/testing`, `supertest` |

## Cấu trúc thư mục

```
merlot/
├── apps/
│   ├── auth-service/src/{clients,token,jwks,main.ts}
│   ├── import-service/src/{imports,upload,events,main.ts}
│   └── transaction-service/src/{ingestion/{consumer,parser,batch-writer},transactions,errors,main.ts}
├── libs/
│   ├── storage/     # StoragePort, S3StorageAdapter, LocalFsStorageAdapter, StorageModule
│   ├── auth/        # JwtStrategy (JWKS), ScopesGuard, @Scopes()
│   ├── contracts/   # event payloads + routing keys
│   └── common/      # logger, correlation-id, exception filter, config schema
│   (migrations nằm trong apps/<svc>/src/database/migrations — service sở hữu schema của mình)
├── deploy/docker-compose.yml   # postgres, rabbitmq, rustfs (tự tạo bucket), 3 services
├── docs/diagrams/              # component, infra, sequence, ERD (mermaid)
├── scripts/gen-data.mts        # sinh CSV/XLSX 1M dòng (1% dòng lỗi)
├── samples/
└── README.md
```

## Patterns to Mirror

Greenfield — không có code sẵn. Convention đặt ra cho dự án:

| Category | Pattern |
|---|---|
| Naming | kebab-case file (`import-job.entity.ts`), Nest suffix (`*.service.ts`, `*.controller.ts`, `*.module.ts`) |
| Errors | Domain error class → global `HttpExceptionFilter` → RFC 7807 problem+json; không lộ stack |
| Logging | pino JSON, `correlationId` truyền qua header `x-correlation-id` và message header AMQP |
| Data access | Repository raw SQL; batch 5k qua `INSERT … SELECT FROM unnest(…) ON CONFLICT DO NOTHING` |
| Tests | `*.spec.ts` cạnh file nguồn; table-driven cho parser; contract test cho StoragePort |

## Tasks

Thứ tự phụ thuộc: **1 → (2 ∥ 3 ∥ 4) → 5 → 6 → 7 → 8**.

### Task 1: Khung dự án (S) — ✅ xong (object storage: RustFS, xem D15)
- **Action**: Nest monorepo, `libs/common`, docker-compose (Postgres, RabbitMQ management, RustFS + bucket bootstrap), env validation joi, migrations 3 schema (mỗi service 1 data-source; script `migration:run` chạy cả 3).
- **Validate**: `docker compose up -d` → tất cả healthy; `npm run migration:run` thành công.

### Task 2: `libs/storage` (S, TDD) — ✅ xong
- **Action**: `StoragePort`, `S3StorageAdapter` (endpoint/forcePathStyle config), `LocalFsStorageAdapter`, `StorageModule.forRootAsync` chọn theo `STORAGE_DRIVER=s3|local`.
- **Validate**: contract test chạy cho cả 2 adapter (S3 chạy với RustFS local).

### Task 3: auth-service + `libs/auth` (M) — ✅ xong
- **Action**: seed client `backoffice` (+ client thứ 2 chỉ cho e2e ownership test), `POST /auth/token`, `GET /.well-known/jwks.json`, throttler; lib `JwtStrategy` (jwks-rsa cache), `ScopesGuard`, `@Scopes()`.
- **Validate**: test 401 (sai secret / token hết hạn / sai chữ ký), 403 (thiếu scope), 200.

### Task 4: Parser & validator (M, TDD) — ✅ xong (1M dòng, heap cap 96MB: CSV 2.7s / RSS 191MB, XLSX 12s / RSS 158MB)
- **Action**:
  - `parseAmount(raw, type)`: regex `^[+-]?(\d{1,3}(\.\d{3})+|\d+)$` → bỏ `.` → bigint; **từ chối** `,`/phần thập phân, nhóm nghìn sai (`1.00.000`), rỗng, 0. Không dấu → suy dấu từ `type`; có dấu ngược `type` → lỗi.
  - `parseDate` (`dd/MM/yyyy HH:mm:ss` + `SOURCE_TIMEZONE`); `type` normalize không phân biệt hoa thường → `DEPOSIT|WITHDRAW`; `content` ≤ 1000 ký tự.
  - `RowReader` Strategy + factory (extension + magic bytes):
    - `CsvRowReader`: bắt buộc UTF-8 (chấp nhận BOM), tự nhận delimiter `,`/`;` từ header, bỏ dòng trống.
    - `XlsxRowReader`: chuẩn hóa theo kiểu ô (`Date`/serial number cho ngày, `number` cho amount), xử lý **mọi sheet có header hợp lệ**, `row_no` liên tục qua các sheet.
  - Header kiểm tra theo tên cột (`date, content, amount, type`, không phân biệt hoa thường), không theo vị trí.
- **Validate**: `npx jest libs apps/transaction-service/src/ingestion/parser` — table-driven, coverage ≥ 80%, có case: `50000`, `50.000`, `+100.000`, `-50.000` với Deposit (lỗi), `100.000,50` (lỗi), XLSX ô Date/number, CSV `;`.

### Task 5: import-service (M) — ✅ xong (upload 202 + `Location`, upload lại 200 cùng `importId`, 413/415/400 problem+json, sweeper đã verify trong Docker)
- **Action**: busboy interceptor stream → StoragePort (key `imports/{uuid}`, size limit, whitelist), SHA-256 on-the-fly; `ImportJobsService`: insert, bắt unique violation → xóa object + trả job cũ; publish `import.requested` có `clientId`; consumer `import.*` (GREATEST + guard trạng thái cuối); sweeper republish `PENDING` > 5'; `GET /imports/:id` (chỉ owner).
- **Validate**: unit test service (mock storage/publisher) gồm: trùng file → object bị xóa; job FAILED → upload lại tạo job mới; progress đến sau completed → không đổi status. cURL upload → 202, upload lại → cùng `importId`.

### Task 6: transaction-service worker (L) — ✅ xong (Docker, 1M dòng: CSV ~13s, XLSX ~27s, RSS đỉnh worker 131MB với `--max-old-space-size=192`; kill giữa chừng ở 396k dòng → giao lại → 990.002 dòng, không trùng; retry 1s/2s/4s → FAILED + DLQ đã verify)
- **Action**: consumer quorum queue (prefetch 1, manual ack, đọc `x-delivery-count`, lần cuối publish `import.failed`); upsert `import_refs`; pipeline stream → parse → batch 5k (temp table `ON COMMIT DROP` → `COPY` → `INSERT … ON CONFLICT DO NOTHING`); đếm theo dòng hợp lệ đã parse, đối soát `count(*)` trước `completed`; ghi errors; event progress/completed/failed.
- **Validate**: unit test batcher/handler/delivery-count; chạy `scripts/gen-data.ts` 1M dòng CSV + XLSX, đo thời gian + RSS worker (mục tiêu < 300MB với XLSX); kill worker giữa chừng → redeliver → không trùng dữ liệu **và** `success_rows` đúng.

### Task 7: Query API (S) — ✅ xong (cursor opaque base64url `{t: txn_at text, i: id}` được validate → 400; truy vấn xuất phát từ `import_refs` của client + `LATERAL` trên index `(import_id, txn_at, id)` — bản join thẳng mất 1,2s cho client ít dữ liệu khi DB có 4M dòng của client khác, nay < 1ms; Swagger `/docs` ở cả 3 service)
- **Action**: `GET /transactions`, `GET /imports/:id/errors` keyset pagination, join `import_refs` lọc `client_id` = JWT `sub`, `includePending`, Swagger.
- **Validate**: e2e supertest gồm case **client B không đọc được import của client A** (404).

### Task 8: Docs & bàn giao (M) — ✅ xong trừ bước push GitHub (chờ người dùng). README (tiếng Anh) + `docs/ARCHITECTURE.md` (5 sơ đồ Mermaid, đã render thử) + `samples/`. Đã chạy lại nguyên văn từ bản sao sạch (không `.env`/`node_modules`, volume riêng): compose up 32s, toàn bộ cURL mục 2, `npm ci` → test/lint/build, migration, chạy service trên host từ `.env.example`, 1M dòng CSV 15s
- **Action**: diagrams (component, infra, sequence, ERD), README (principles/patterns, folder structure, libraries, chạy local, full cURL: token → upload → status → errors → transactions, hướng mở rộng: outbox, presigned upload, partition, worker_threads), samples, push GitHub public.
- **Validate**: clone sạch → làm theo README → toàn bộ cURL chạy được.

## Validation

```bash
docker compose -f deploy/docker-compose.yml up -d
npm ci
npm run migration:run
npm run lint
npm test
npm run test:e2e
npm run gen-data -- csv 1000000 ./tmp/1m.csv
```

## Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Parse 1M dòng block event loop → consumer/health treo | Medium | Stream + back-pressure; đo; nếu cần chuyển parse sang `worker_threads` |
| XLSX lớn: sharedStrings giữ trong RAM, file spool ra đĩa tạm | Medium | Đã đo 1M dòng; chặn sharedStrings > 256M ký tự; README khuyến nghị CSV cho file rất lớn |
| Worker chết giữa chừng → dữ liệu dở / trùng / đếm sai | Medium | Ack sau khi xong; `UNIQUE + ON CONFLICT`; đếm theo dòng parse + đối soát `count(*)` (D14) |
| DB commit nhưng publish lỗi → job kẹt PENDING | Low | Publisher confirm; sweeper republish (D12); outbox ghi README hướng mở rộng |
| Event sai thứ tự ghi đè trạng thái cuối | Medium | GREATEST + guard trạng thái cuối (D9) |
| Message lỗi lặp vô hạn | Medium | Quorum queue `x-delivery-limit` + `import.failed` ở lần cuối (D11) |
| Client đọc dữ liệu client khác (IDOR) | Medium | `import_refs` + lọc `client_id` (D13); e2e test |
| CSV từ Excel VN dùng `;`, encoding không phải UTF-8; XLSX trả kiểu ô | High | Tự nhận delimiter; bắt buộc UTF-8 + báo lỗi rõ; chuẩn hóa theo kiểu ô (Task 4) |
| Object rác trên storage khi upload trùng / insert lỗi | Low | Xóa object khi unique violation hoặc insert lỗi |
| auth-service down | Low | JWKS cache TTL ở client |
| File độc hại / giả định dạng | Low | Whitelist + magic bytes + size limit; không thực thi nội dung |
| Khác biệt RustFS vs AWS S3 | Low | Contract test; `forcePathStyle` config |

## Out of scope (cố ý bỏ)
API gateway, storage-service riêng, transactional outbox, chia nhỏ file xử lý song song, partition bảng, frontend.

## Acceptance
- [ ] 3 service chạy local bằng docker compose
- [ ] Import 1M dòng CSV thành công, RAM worker ổn định
- [ ] Upload trùng / redeliver không tạo dữ liệu trùng, `success_rows` vẫn đúng
- [ ] Client B không đọc được import / transaction / errors của client A
- [ ] Event sai thứ tự không làm lùi trạng thái job; job lỗi dừng sau 3 lần và ở trạng thái `FAILED`
- [ ] Amount `50000`, `50.000`, `+50.000` đều = 50000; Withdraw lưu âm; phần thập phân bị từ chối
- [ ] Unit test pass, parser coverage ≥ 80%
- [ ] README đủ 4 mục đề bài + full cURL
- [ ] Diagrams trong `docs/diagrams/`

### Sau Task 8: checkpoint khi giao lại (D16) — ✅
Migration `ImportRefsCheckpoint1797552000000`, `IngestionRepository.saveCheckpoint`, worker đếm lúc đọc và bỏ qua ghi các dòng ≤ checkpoint. Đo trong Docker, kill worker ở 900k/1M dòng CSV: khởi động lại → `COMPLETED` 13,8s → 6,6–6,9s (log `Import resuming after checkpoint`, checkpoint 920000); số đếm và đối soát `count(*)` đúng. Import bình thường 1M dòng: 16,7s (trước ~14–15s, thêm 200 `UPDATE`).
