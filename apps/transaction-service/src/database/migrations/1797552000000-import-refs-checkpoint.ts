import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Last row number whose batch is fully stored. A redelivered import still parses from row 1 (to
 * recompute counts) but skips writing rows up to here instead of re-inserting them.
 */
export class ImportRefsCheckpoint1797552000000 implements MigrationInterface {
  name = 'ImportRefsCheckpoint1797552000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE transactions.import_refs ADD COLUMN checkpoint_row_no int NOT NULL DEFAULT 0`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE transactions.import_refs DROP COLUMN checkpoint_row_no`);
  }
}
