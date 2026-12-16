import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitAuthSchema1797379200000 implements MigrationInterface {
  name = 'InitAuthSchema1797379200000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE auth.api_clients (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id varchar(64) NOT NULL UNIQUE,
        secret_hash varchar(255) NOT NULL,
        name varchar(128) NOT NULL,
        scopes text[] NOT NULL DEFAULT '{}',
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE auth.api_clients`);
  }
}
