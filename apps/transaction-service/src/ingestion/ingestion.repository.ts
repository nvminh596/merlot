import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ParsedTransaction } from './parser/row-validator';

export type RefStatus = 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED';
export const TERMINAL_REF_STATUSES: RefStatus[] = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'];

export interface RowError {
  rowNo: number;
  raw: string;
  reason: string;
}

/** Writes for the ingestion worker; every write is idempotent so a redelivered import can rerun from row 1. */
@Injectable()
export class IngestionRepository {
  constructor(private readonly db: DataSource) {}

  /**
   * Records ownership (D13) and marks the import PROCESSING, unless it already finished.
   * @returns the status after the call (a terminal one means "already done, skip") and the
   * checkpoint left by an earlier attempt (0 on the first one).
   */
  async begin(
    importId: string,
    clientId: string,
  ): Promise<{ status: RefStatus; checkpointRowNo: number }> {
    const [row] = (await this.db.query(
      `INSERT INTO transactions.import_refs (import_id, client_id, status)
       VALUES ($1, $2, 'PROCESSING')
       ON CONFLICT (import_id) DO UPDATE SET updated_at = now()
       RETURNING status, checkpoint_row_no AS "checkpointRowNo"`,
      [importId, clientId],
    )) as { status: RefStatus; checkpointRowNo: number }[];
    return row;
  }

  /** Call only after the batch ending at `rowNo` is stored; never moves backwards. */
  async saveCheckpoint(importId: string, rowNo: number): Promise<void> {
    await this.db.query(
      `UPDATE transactions.import_refs SET checkpoint_row_no = GREATEST(checkpoint_row_no, $2)
        WHERE import_id = $1`,
      [importId, rowNo],
    );
  }

  async finish(importId: string, status: RefStatus): Promise<void> {
    await this.db.query(
      `UPDATE transactions.import_refs SET status = $2, updated_at = now()
        WHERE import_id = $1 AND status <> ALL($3::text[])`,
      [importId, status, TERMINAL_REF_STATUSES],
    );
  }

  /**
   * One round trip per table per batch: arrays + unnest instead of COPY (no extra driver
   * dependency, no temp table) — fast enough for 5k-row batches. Rows already present from
   * an earlier delivery are skipped by the (import_id, row_no) unique keys (D8).
   */
  async insertBatch(
    importId: string,
    txns: ParsedTransaction[],
    errors: RowError[],
  ): Promise<void> {
    if (txns.length) {
      await this.db.query(
        `INSERT INTO transactions.transactions (import_id, row_no, txn_at, content, amount, type)
         SELECT $1, * FROM unnest($2::int[], $3::timestamptz[], $4::text[], $5::bigint[], $6::text[])
         ON CONFLICT (import_id, row_no) DO NOTHING`,
        [
          importId,
          txns.map((t) => t.rowNo),
          txns.map((t) => t.txnAt.toISOString()),
          txns.map((t) => t.content),
          txns.map((t) => t.amount.toString()),
          txns.map((t) => t.type),
        ],
      );
    }
    if (errors.length) {
      await this.db.query(
        `INSERT INTO transactions.import_row_errors (import_id, row_no, raw_data, reason)
         SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[])
         ON CONFLICT (import_id, row_no) DO NOTHING`,
        [
          importId,
          errors.map((e) => e.rowNo),
          errors.map((e) => e.raw),
          errors.map((e) => e.reason),
        ],
      );
    }
  }

  /** Stored rows for the import, to reconcile with the parsed counts before completing (D14). */
  async countStored(importId: string): Promise<{ success: number; failed: number }> {
    const [row] = (await this.db.query(
      `SELECT (SELECT count(*) FROM transactions.transactions WHERE import_id = $1)::int AS success,
              (SELECT count(*) FROM transactions.import_row_errors WHERE import_id = $1)::int AS failed`,
      [importId],
    )) as { success: number; failed: number }[];
    return row;
  }
}
