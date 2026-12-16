import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { IngestionRepository } from '../ingestion/ingestion.repository';
import { ParsedTransaction } from '../ingestion/parser/row-validator';
import { QueryRepository, TransactionFilter } from './query.repository';

// SQL against the real schema (compose Postgres with migrations applied):
//   DB_TESTS=1 npm test -- apps/transaction-service/src/query
const enabled = process.env.DB_TESTS === '1';

(enabled ? describe : describe.skip)('QueryRepository (Postgres)', () => {
  let db: DataSource;
  let repo: QueryRepository;
  const tag = randomUUID().slice(0, 8);
  const clientA = `a-${tag}`;
  const clientB = `b-${tag}`;
  const done = randomUUID();
  const pending = randomUUID();
  const others = randomUUID();
  const at = (s: number) => new Date(Date.UTC(2020, 2, 21, 3, 0, s));
  const txn = (rowNo: number, txnAt: Date): ParsedTransaction => ({
    rowNo,
    txnAt,
    content: `r${rowNo}`,
    amount: 1000n,
    type: 'DEPOSIT',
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
    repo = new QueryRepository(db);
    const ingest = new IngestionRepository(db);
    await ingest.begin(done, clientA);
    await ingest.begin(pending, clientA);
    await ingest.begin(others, clientB);
    // Five rows sharing one timestamp: the keyset must still page through them exactly once.
    await ingest.insertBatch(
      done,
      [1, 2, 3, 4, 5].map((n) => txn(n, at(0))).concat(txn(6, at(9))),
      [
        { rowNo: 7, raw: 'x', reason: 'bad' },
        { rowNo: 9, raw: 'y', reason: 'bad' },
      ],
    );
    await ingest.insertBatch(pending, [txn(1, at(1))], []);
    await ingest.insertBatch(others, [txn(1, at(2))], []);
    await ingest.finish(done, 'COMPLETED_WITH_ERRORS');
    await ingest.finish(others, 'COMPLETED');
  });

  afterAll(async () => {
    const ids = [done, pending, others];
    for (const t of ['transactions', 'import_row_errors', 'import_refs']) {
      await db.query(`DELETE FROM transactions.${t} WHERE import_id = ANY($1::uuid[])`, [ids]);
    }
    await db.destroy();
  });

  async function all(f: Omit<TransactionFilter, 'limit' | 'after'>, limit = 2) {
    const seen: string[] = [];
    let after: TransactionFilter['after'];
    for (;;) {
      const rows = await repo.findTransactions({ ...f, limit, after });
      const page = rows.slice(0, limit);
      seen.push(
        ...page.map(
          (r) =>
            `${r.importId === done ? 'done' : r.importId === pending ? 'pending' : 'others'}:${r.rowNo}`,
        ),
      );
      if (rows.length <= limit) return seen;
      after = { txnAt: page.at(-1)!.key, id: page.at(-1)!.id };
    }
  }

  it('pages every row exactly once in (txnAt, id) order, scoped to the client and finished imports', async () => {
    expect(await all({ clientId: clientA, includePending: false })).toEqual([
      'done:1',
      'done:2',
      'done:3',
      'done:4',
      'done:5',
      'done:6',
    ]);
  });

  it('includePending adds imports still processing', async () => {
    expect(await all({ clientId: clientA, includePending: true }, 3)).toEqual([
      'done:1',
      'done:2',
      'done:3',
      'done:4',
      'done:5',
      'pending:1',
      'done:6',
    ]);
  });

  it("never returns another client's rows, even when filtering by their import id", async () => {
    expect(await all({ clientId: clientA, includePending: true, importId: others })).toEqual([]);
    expect(await repo.ownsImport(others, clientA)).toBe(false);
    expect(await repo.ownsImport(others, clientB)).toBe(true);
  });

  it('filters by time range [from, to) and maps columns', async () => {
    const [row, ...rest] = await repo.findTransactions({
      clientId: clientA,
      includePending: false,
      from: at(1),
      to: at(10),
      limit: 10,
    });
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      importId: done,
      rowNo: 6,
      amount: '1000',
      type: 'DEPOSIT',
      content: 'r6',
    });
    expect(row.txnAt.toISOString()).toBe(at(9).toISOString());
  });

  it('pages row errors after a row number', async () => {
    expect((await repo.findRowErrors(done, 0, 1)).map((e) => e.rowNo)).toEqual([7, 9]);
    expect(await repo.findRowErrors(done, 7, 10)).toEqual([
      { rowNo: 9, rawData: 'y', reason: 'bad' },
    ]);
  });
});
