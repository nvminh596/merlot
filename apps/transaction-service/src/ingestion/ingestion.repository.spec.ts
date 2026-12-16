import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { IngestionRepository } from './ingestion.repository';
import { ParsedTransaction } from './parser/row-validator';

// SQL against the real schema (needs the compose Postgres with migrations applied):
//   DB_TESTS=1 npm test -- apps/transaction-service/src/ingestion/ingestion.repository
const enabled = process.env.DB_TESTS === '1';

(enabled ? describe : describe.skip)('IngestionRepository (Postgres)', () => {
  let db: DataSource;
  let repo: IngestionRepository;
  const ids: string[] = [];
  const newId = () => {
    const id = randomUUID();
    ids.push(id);
    return id;
  };
  const txn = (rowNo: number, amount: bigint): ParsedTransaction => ({
    rowNo,
    txnAt: new Date('2020-03-21T03:20:11Z'),
    content: `row ${rowNo} 'quoted' "x"`,
    amount,
    type: amount > 0n ? 'DEPOSIT' : 'WITHDRAW',
  });

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 55432),
      database: process.env.DB_NAME ?? 'bank_recon',
      username: process.env.TRANSACTION_DB_USER ?? 'transaction_svc',
      password: process.env.TRANSACTION_DB_PASSWORD ?? 'transaction_svc_dev_pw',
    }).initialize();
    repo = new IngestionRepository(db);
  });

  afterAll(async () => {
    for (const t of ['transactions', 'import_row_errors', 'import_refs']) {
      await db.query(`DELETE FROM transactions.${t} WHERE import_id = ANY($1::uuid[])`, [ids]);
    }
    await db.destroy();
  });

  it('inserts a batch idempotently and keeps bigint amounts exact', async () => {
    const id = newId();
    const big = 999_999_999_999_999_999n; // above Number.MAX_SAFE_INTEGER
    const batch = [txn(1, 100_000n), txn(2, -50_000n), txn(3, big)];
    const errors = [{ rowNo: 4, raw: 'a,b', reason: 'Invalid amount' }];

    await repo.insertBatch(id, batch, errors);
    await repo.insertBatch(id, batch, errors); // redelivery

    expect(await repo.countStored(id)).toEqual({ success: 3, failed: 1 });
    const rows = (await db.query(
      `SELECT row_no, amount::text, type, content, txn_at FROM transactions.transactions
        WHERE import_id = $1 ORDER BY row_no`,
      [id],
    )) as { row_no: number; amount: string; type: string; content: string; txn_at: Date }[];
    expect(rows.map((r) => [r.row_no, r.amount, r.type])).toEqual([
      [1, '100000', 'DEPOSIT'],
      [2, '-50000', 'WITHDRAW'],
      [3, big.toString(), 'DEPOSIT'],
    ]);
    expect(rows[0].content).toBe(`row 1 'quoted' "x"`);
    expect(rows[0].txn_at.toISOString()).toBe('2020-03-21T03:20:11.000Z');
  });

  it('begin() reports status and checkpoint; finish never overwrites a terminal status', async () => {
    const id = newId();
    expect(await repo.begin(id, 'backoffice')).toEqual({
      status: 'PROCESSING',
      checkpointRowNo: 0,
    });
    await repo.saveCheckpoint(id, 5000);
    await repo.saveCheckpoint(id, 10); // never moves backwards
    expect(await repo.begin(id, 'backoffice')).toEqual({
      status: 'PROCESSING',
      checkpointRowNo: 5000,
    });

    await repo.finish(id, 'COMPLETED');
    await repo.finish(id, 'FAILED');

    expect((await repo.begin(id, 'backoffice')).status).toBe('COMPLETED');
  });
});
