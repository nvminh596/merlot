import { Injectable } from '@nestjs/common';
import type { FileType } from '@app/contracts';
import { DataSource } from 'typeorm';

export type ImportStatus =
  'PENDING' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED';

export const TERMINAL_STATUSES: ImportStatus[] = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'];

export interface ImportJob {
  id: string;
  clientId: string;
  fileName: string;
  fileType: FileType;
  fileSize: number;
  storageKey: string;
  sha256: string;
  status: ImportStatus;
  totalRows: number;
  successRows: number;
  failedRows: number;
  errorMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export type NewImportJob = Pick<
  ImportJob,
  'id' | 'clientId' | 'fileName' | 'fileType' | 'fileSize' | 'storageKey' | 'sha256'
>;

/** A status event folded into the job; counts are absolute and only ever move up. */
export interface StatusUpdate {
  importId: string;
  status: Exclude<ImportStatus, 'PENDING'>;
  totalRows?: number;
  successRows?: number;
  failedRows?: number;
  errorMessage?: string;
}

const COLUMNS = `
  id, client_id AS "clientId", file_name AS "fileName", file_type AS "fileType",
  file_size::float8 AS "fileSize", storage_key AS "storageKey", sha256, status,
  total_rows AS "totalRows", success_rows AS "successRows", failed_rows AS "failedRows",
  error_message AS "errorMessage", created_at AS "createdAt", started_at AS "startedAt",
  finished_at AS "finishedAt"`;

@Injectable()
export class ImportJobsRepository {
  constructor(private readonly db: DataSource) {}

  /**
   * Inserts the job unless this client already has a non-FAILED job for the same file (D8).
   * Returns the existing job in that case, so re-uploads are idempotent.
   */
  async insertOrGetExisting(job: NewImportJob): Promise<{ job: ImportJob; created: boolean }> {
    // Two attempts: the existing job may turn FAILED between our insert and select.
    for (let attempt = 0; attempt < 2; attempt++) {
      const inserted: ImportJob[] = await this.db.query(
        `INSERT INTO imports.import_jobs
           (id, client_id, file_name, file_type, file_size, storage_key, sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (client_id, sha256) WHERE status <> 'FAILED' DO NOTHING
         RETURNING ${COLUMNS}`,
        [
          job.id,
          job.clientId,
          job.fileName,
          job.fileType,
          job.fileSize,
          job.storageKey,
          job.sha256,
        ],
      );
      if (inserted.length) return { job: inserted[0], created: true };

      const existing: ImportJob[] = await this.db.query(
        `SELECT ${COLUMNS} FROM imports.import_jobs
          WHERE client_id = $1 AND sha256 = $2 AND status <> 'FAILED'`,
        [job.clientId, job.sha256],
      );
      if (existing.length) return { job: existing[0], created: false };
    }
    throw new Error(`Could not insert import job ${job.id}`);
  }

  async findForClient(id: string, clientId: string): Promise<ImportJob | null> {
    const rows: ImportJob[] = await this.db.query(
      `SELECT ${COLUMNS} FROM imports.import_jobs WHERE id = $1 AND client_id = $2`,
      [id, clientId],
    );
    return rows[0] ?? null;
  }

  /**
   * Applies a status event idempotently: never leaves a terminal status; progress counts use
   * GREATEST, while the terminal event's counts (reconciled by the worker, D14) are taken as-is,
   * so duplicated or out-of-order events cannot move a job backwards (D9).
   * @returns false when the event was ignored (unknown job or already terminal).
   */
  async applyStatus(u: StatusUpdate): Promise<boolean> {
    const [, affected] = (await this.db.query(
      `UPDATE imports.import_jobs SET
         status = $2::text,
         total_rows = CASE WHEN $2::text = ANY($7::text[]) THEN COALESCE($3, total_rows)
                           ELSE GREATEST(total_rows, COALESCE($3, 0)) END,
         success_rows = CASE WHEN $2::text = ANY($7::text[]) THEN COALESCE($4, success_rows)
                             ELSE GREATEST(success_rows, COALESCE($4, 0)) END,
         failed_rows = CASE WHEN $2::text = ANY($7::text[]) THEN COALESCE($5, failed_rows)
                            ELSE GREATEST(failed_rows, COALESCE($5, 0)) END,
         error_message = COALESCE($6, error_message),
         started_at = COALESCE(started_at, now()),
         finished_at = CASE WHEN $2::text = ANY($7::text[]) THEN now() ELSE finished_at END,
         updated_at = now()
       WHERE id = $1 AND status <> ALL($7::text[])`,
      [
        u.importId,
        u.status,
        u.totalRows ?? null,
        u.successRows ?? null,
        u.failedRows ?? null,
        u.errorMessage?.slice(0, 2000) ?? null,
        TERMINAL_STATUSES,
      ],
    )) as [unknown, number];
    return affected > 0;
  }

  /**
   * Claims jobs stuck in PENDING (publish lost, broker down) for republishing. Touching
   * `updated_at` spaces retries out and keeps two replicas from claiming the same job at once.
   */
  async claimStalePending(olderThanSeconds: number, limit = 100): Promise<ImportJob[]> {
    // TypeORM returns [rows, affectedCount] for UPDATE … RETURNING.
    const [rows] = (await this.db.query(
      `UPDATE imports.import_jobs SET updated_at = now()
        WHERE id IN (
          SELECT id FROM imports.import_jobs
           WHERE status = 'PENDING' AND updated_at < now() - make_interval(secs => $1)
           ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)
        RETURNING ${COLUMNS}`,
      [olderThanSeconds, limit],
    )) as [ImportJob[], number];
    return rows;
  }
}
