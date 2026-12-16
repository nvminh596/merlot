import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface TransactionView {
  id: string;
  importId: string;
  rowNo: number;
  txnAt: Date;
  content: string;
  /** Signed VND as a string: bigint does not fit a JSON number safely. */
  amount: string;
  type: 'DEPOSIT' | 'WITHDRAW';
}

export interface RowErrorView {
  rowNo: number;
  rawData: string;
  reason: string;
}

export interface TransactionFilter {
  clientId: string;
  importId?: string;
  from?: Date;
  to?: Date;
  includePending: boolean;
  /** Keyset position: rows strictly after (txnAt, id); txnAt in Postgres' own text form (µs exact). */
  after?: { txnAt: string; id: string };
  limit: number;
}

/** Read side. Every query is scoped to the caller's client_id through import_refs (D13). */
@Injectable()
export class QueryRepository {
  constructor(private readonly db: DataSource) {}

  async ownsImport(importId: string, clientId: string): Promise<boolean> {
    const rows = (await this.db.query(
      `SELECT 1 FROM transactions.import_refs WHERE import_id = $1 AND client_id = $2`,
      [importId, clientId],
    )) as unknown[];
    return rows.length > 0;
  }

  /**
   * Returns up to `limit + 1` rows (each with its keyset `key`) so the caller can tell whether a
   * next page exists. Starts from the client's own imports, takes the first `limit + 1` rows of
   * each through the (import_id, txn_at, id) index, then merges: the cost depends on this
   * client's imports, never on other clients' rows.
   * shortcut: O(imports × limit) for a client with thousands of imports; denormalise client_id
   * onto transactions with a (client_id, txn_at, id) index if that ever happens.
   */
  async findTransactions(f: TransactionFilter): Promise<(TransactionView & { key: string })[]> {
    const params: unknown[] = [f.clientId];
    const p = (value: unknown) => `$${params.push(value)}`;
    const refs = ['r.client_id = $1'];
    if (f.importId) refs.push(`r.import_id = ${p(f.importId)}`);
    if (!f.includePending) refs.push(`r.status IN ('COMPLETED', 'COMPLETED_WITH_ERRORS')`);
    const rows = ['t.import_id = r.import_id'];
    if (f.from) rows.push(`t.txn_at >= ${p(f.from)}`);
    if (f.to) rows.push(`t.txn_at < ${p(f.to)}`);
    if (f.after) {
      rows.push(`(t.txn_at, t.id) > (${p(f.after.txnAt)}::timestamptz, ${p(f.after.id)}::bigint)`);
    }
    const take = p(f.limit + 1);

    return (await this.db.query(
      `SELECT t.id::text AS id, t.import_id AS "importId", t.row_no AS "rowNo", t.txn_at AS "txnAt",
              t.content, t.amount::text AS amount, t.type, t.txn_at::text AS key
         FROM transactions.import_refs r
        CROSS JOIN LATERAL (
          SELECT * FROM transactions.transactions t
           WHERE ${rows.join(' AND ')}
           ORDER BY t.txn_at, t.id
           LIMIT ${take}) t
        WHERE ${refs.join(' AND ')}
        ORDER BY t.txn_at, t.id
        LIMIT ${take}`,
      params,
    )) as (TransactionView & { key: string })[];
  }

  /** Row errors of one import in file order: up to `limit + 1` rows after `afterRowNo`. */
  async findRowErrors(
    importId: string,
    afterRowNo: number,
    limit: number,
  ): Promise<RowErrorView[]> {
    return (await this.db.query(
      `SELECT row_no AS "rowNo", raw_data AS "rawData", reason
         FROM transactions.import_row_errors
        WHERE import_id = $1 AND row_no > $2
        ORDER BY row_no
        LIMIT $3`,
      [importId, afterRowNo, limit + 1],
    )) as RowErrorView[];
  }
}
