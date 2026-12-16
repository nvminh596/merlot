import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitTransactionsSchema1797379200000 implements MigrationInterface {
  name = 'InitTransactionsSchema1797379200000';

  async up(q: QueryRunner): Promise<void> {
    // Local projection of import ownership/status, fed by events (no cross-schema FK).
    await q.query(`
      CREATE TABLE transactions.import_refs (
        import_id uuid PRIMARY KEY,
        client_id varchar(64) NOT NULL,
        status varchar(32) NOT NULL
          CHECK (status IN ('PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED')),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX ix_import_refs_client ON transactions.import_refs (client_id)`);

    await q.query(`
      CREATE TABLE transactions.transactions (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        import_id uuid NOT NULL,
        row_no int NOT NULL,
        txn_at timestamptz NOT NULL,
        content text NOT NULL CHECK (length(content) <= 1000),
        amount bigint NOT NULL,
        type varchar(16) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ux_transactions_import_row UNIQUE (import_id, row_no),
        CONSTRAINT ck_transactions_type_sign CHECK (
          (type = 'DEPOSIT' AND amount > 0) OR (type = 'WITHDRAW' AND amount < 0)
        )
      )`);
    await q.query(`CREATE INDEX ix_transactions_txn_at ON transactions.transactions (txn_at, id)`);

    await q.query(`
      CREATE TABLE transactions.import_row_errors (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        import_id uuid NOT NULL,
        row_no int NOT NULL,
        raw_data text NOT NULL,
        reason varchar(255) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ux_import_row_errors_import_row UNIQUE (import_id, row_no)
      )`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE transactions.import_row_errors`);
    await q.query(`DROP TABLE transactions.transactions`);
    await q.query(`DROP TABLE transactions.import_refs`);
  }
}
