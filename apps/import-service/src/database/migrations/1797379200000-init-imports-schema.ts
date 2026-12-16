import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitImportsSchema1797379200000 implements MigrationInterface {
  name = 'InitImportsSchema1797379200000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE imports.import_jobs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id varchar(64) NOT NULL,
        file_name varchar(255) NOT NULL,
        file_type varchar(8) NOT NULL CHECK (file_type IN ('csv', 'xlsx')),
        file_size bigint NOT NULL,
        storage_key varchar(512) NOT NULL,
        sha256 char(64) NOT NULL,
        status varchar(32) NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED')),
        total_rows int NOT NULL DEFAULT 0,
        success_rows int NOT NULL DEFAULT 0,
        failed_rows int NOT NULL DEFAULT 0,
        error_message text,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        finished_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    // Dedupe only against non-failed jobs so a file whose import FAILED can be uploaded again.
    await q.query(`
      CREATE UNIQUE INDEX ux_import_jobs_client_sha
        ON imports.import_jobs (client_id, sha256) WHERE status <> 'FAILED'`);
    await q.query(`
      CREATE INDEX ix_import_jobs_client_created ON imports.import_jobs (client_id, created_at DESC)`);
    await q.query(`
      CREATE INDEX ix_import_jobs_pending ON imports.import_jobs (created_at) WHERE status = 'PENDING'`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE imports.import_jobs`);
  }
}
