import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Keyset reads start from the caller's imports (import_refs) and walk each import in
 * (txn_at, id) order, so the global (txn_at, id) index is replaced: with it, a client with few
 * rows had to scan past every other client's rows (1.2 s at 4M rows).
 */
export class TransactionsImportKeysetIndex1797465600000 implements MigrationInterface {
  name = 'TransactionsImportKeysetIndex1797465600000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX ix_transactions_import_txn_at ON transactions.transactions (import_id, txn_at, id)`,
    );
    await q.query(`DROP INDEX transactions.ix_transactions_txn_at`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX ix_transactions_txn_at ON transactions.transactions (txn_at, id)`);
    await q.query(`DROP INDEX transactions.ix_transactions_import_txn_at`);
  }
}
