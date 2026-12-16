import { AmqpConnection, Nack } from '@golevelup/nestjs-rabbitmq';
import { ConfigService } from '@nestjs/config';
import { StorageObjectNotFoundError, StoragePort } from '@app/storage';
import type { ConsumeMessage, Options } from 'amqplib';
import { Readable } from 'node:stream';
import { BATCH_SIZE, ImportWorker, RETRY_HEADER } from './import-worker';
import { IngestionRepository, RefStatus, RowError } from './ingestion.repository';
import { ParsedTransaction } from './parser/row-validator';

const IMPORT_ID = '0b8f2a54-9c1e-4c55-9d3e-0b6a7b0e2f11';
const event = {
  importId: IMPORT_ID,
  clientId: 'backoffice',
  storageKey: `imports/${IMPORT_ID}`,
  fileType: 'csv',
};
const HEADER = 'date,content,amount,type\n';
const GOOD = '21/03/2020 10:20:11,Any text,+100.000,Deposit\n';
const BAD = '21/03/2020 10:20:11,Any text,+100.000,Withdraw\n'; // sign contradicts type

/** In-memory stand-in with the same idempotent semantics as the SQL. */
class FakeRepo {
  status = new Map<string, RefStatus>();
  checkpoint = 0;
  txns = new Map<number, ParsedTransaction>();
  errors = new Map<number, RowError>();
  batches: number[] = [];
  failInsertTimes = 0;

  async begin(id: string) {
    if (!this.status.has(id)) this.status.set(id, 'PROCESSING');
    return { status: this.status.get(id)!, checkpointRowNo: this.checkpoint };
  }
  async saveCheckpoint(_id: string, rowNo: number) {
    this.checkpoint = Math.max(this.checkpoint, rowNo);
  }
  async finish(id: string, s: RefStatus) {
    if (this.status.get(id) === 'PROCESSING') this.status.set(id, s);
  }
  async insertBatch(_id: string, txns: ParsedTransaction[], errors: RowError[]) {
    if (this.failInsertTimes-- > 0) throw new Error('db down');
    this.batches.push(txns.length + errors.length);
    for (const t of txns) if (!this.txns.has(t.rowNo)) this.txns.set(t.rowNo, t);
    for (const e of errors) if (!this.errors.has(e.rowNo)) this.errors.set(e.rowNo, e);
  }
  async countStored() {
    return { success: this.txns.size, failed: this.errors.size };
  }
}

function setup(file: string | Error = HEADER + GOOD + BAD) {
  const repo = new FakeRepo();
  const storage = {
    download: jest.fn(async () => {
      if (file instanceof Error) throw file;
      return Readable.from([Buffer.from(file)]);
    }),
  } as unknown as StoragePort;
  type Published = { key: string; body: Record<string, unknown>; headers: Record<string, unknown> };
  const published: Published[] = [];
  const amqp = {
    publish: jest.fn(async (_ex: string, key: string, body: object, opts: Options.Publish) => {
      published.push({ key, body: body as Record<string, unknown>, headers: opts.headers ?? {} });
      return true;
    }),
  } as unknown as AmqpConnection;
  const config = { getOrThrow: () => 'Asia/Ho_Chi_Minh' } as unknown as ConfigService;
  const worker = new ImportWorker(repo as unknown as IngestionRepository, storage, amqp, config);
  worker.retryBaseDelayMs = 0;
  /** Delivers `payload` as the broker would; `headers` carry x-delivery-count / x-retry-count. */
  const deliver = (headers: Record<string, unknown> = {}, payload: unknown = event) =>
    worker.handle(payload, {
      properties: { headers: { 'x-correlation-id': 'corr-1', ...headers } },
    } as unknown as ConsumeMessage);
  return { repo, published, deliver, amqp };
}

describe('ImportWorker', () => {
  it('stores valid rows and row errors, then reports completion with absolute counts', async () => {
    const { repo, published, deliver, amqp } = setup();

    expect(await deliver()).toBeUndefined(); // ack

    expect([...repo.txns.values()]).toEqual([
      expect.objectContaining({
        rowNo: 1,
        amount: 100000n,
        type: 'DEPOSIT',
        txnAt: new Date('2020-03-21T03:20:11Z'),
      }),
    ]);
    expect(repo.errors.get(2)?.reason).toMatch(/sign/i);
    expect(published.map((p) => p.key)).toEqual(['import.started', 'import.completed']);
    expect(published[1].body).toEqual({
      importId: IMPORT_ID,
      status: 'COMPLETED_WITH_ERRORS',
      totalRows: 2,
      successRows: 1,
      failedRows: 1,
    });
    expect(repo.status.get(IMPORT_ID)).toBe('COMPLETED_WITH_ERRORS');
    expect(amqp.publish).toHaveBeenCalledWith(
      'bank.recon',
      'import.started',
      expect.anything(),
      expect.objectContaining({ persistent: true, headers: { 'x-correlation-id': 'corr-1' } }),
    );
  });

  it(`writes in batches of ${BATCH_SIZE}`, async () => {
    const rows = BATCH_SIZE * 2 + 7;
    const { repo, published, deliver } = setup(HEADER + GOOD.repeat(rows));

    await deliver();

    expect(repo.batches).toEqual([BATCH_SIZE, BATCH_SIZE, 7]);
    expect(published.at(-1)?.body).toMatchObject({
      status: 'COMPLETED',
      successRows: rows,
      failedRows: 0,
    });
  });

  it('a redelivery after a crash before the checkpoint was saved rewrites that batch without duplicates', async () => {
    const rows = BATCH_SIZE + 10;
    const { repo, published, deliver } = setup(HEADER + GOOD.repeat(rows));
    // First delivery dies right after the first batch was written (process killed: no ack).
    const insert = repo.insertBatch.bind(repo);
    repo.insertBatch = async (...args) => {
      await insert(...args);
      throw new Error('worker crashed');
    };
    await deliver();
    expect(repo.txns.size).toBe(BATCH_SIZE);

    repo.insertBatch = insert;
    expect(await deliver({ 'x-delivery-count': 1 })).toBeUndefined();

    expect(repo.txns.size).toBe(rows);
    expect(published.at(-1)?.body).toMatchObject({ status: 'COMPLETED', successRows: rows });
  });

  it('a redelivery after a stored checkpoint writes only the rows after it, with full counts', async () => {
    const rows = BATCH_SIZE * 2 + 10;
    const { repo, published, deliver } = setup(HEADER + GOOD.repeat(rows - 1) + BAD);
    // First delivery stores batch 1 + its checkpoint, then dies while writing batch 2.
    const insert = repo.insertBatch.bind(repo);
    repo.insertBatch = async (...args) => {
      if (repo.batches.length === 1) throw new Error('worker crashed');
      await insert(...args);
    };
    await deliver();
    expect(repo.checkpoint).toBe(BATCH_SIZE);

    repo.insertBatch = insert;
    expect(await deliver({ 'x-delivery-count': 1 })).toBeUndefined();

    expect(repo.batches).toEqual([BATCH_SIZE, BATCH_SIZE, 10]); // batch 1 not rewritten
    expect(repo.checkpoint).toBe(rows);
    expect(repo.txns.size + repo.errors.size).toBe(rows);
    expect(published.at(-1)?.body).toMatchObject({
      status: 'COMPLETED_WITH_ERRORS',
      totalRows: rows,
      successRows: rows - 1,
      failedRows: 1,
    });
  });

  it('skips an import that already finished (duplicate request)', async () => {
    const { repo, published, deliver } = setup();
    repo.status.set(IMPORT_ID, 'COMPLETED');

    expect(await deliver()).toBeUndefined();
    expect(published).toEqual([]);
  });

  it.each([
    ['an unreadable file', HEADER.replace('amount', 'price') + GOOD],
    ['a missing object', new StorageObjectNotFoundError('imports/x')],
  ])('fails the import without retrying on %s', async (_case, file) => {
    const { repo, published, deliver } = setup(file);

    expect(await deliver()).toBeUndefined(); // ack: retrying cannot help
    expect(published.at(-1)).toMatchObject({ key: 'import.failed', body: { importId: IMPORT_ID } });
    expect(repo.status.get(IMPORT_ID)).toBe('FAILED');
  });

  it('retries a transient failure by republishing a counted copy, then acking the original', async () => {
    const { repo, published, deliver } = setup();
    repo.failInsertTimes = 1;

    expect(await deliver({ [RETRY_HEADER]: 1 })).toBeUndefined();
    expect(published.map((p) => p.key)).toEqual(['import.started', 'import.requested']);
    expect(published[1]).toMatchObject({
      body: event,
      headers: { [RETRY_HEADER]: 2, 'x-correlation-id': 'corr-1' },
    });
    expect(repo.status.get(IMPORT_ID)).toBe('PROCESSING');
  });

  it.each([
    ['broker-counted crash returns', { 'x-delivery-count': 3 }],
    ['own retries', { [RETRY_HEADER]: 3 }],
    ['both combined', { 'x-delivery-count': 1, [RETRY_HEADER]: 2 }],
  ])(
    'on the last attempt (%s) publishes import.failed and dead-letters the message',
    async (_case, headers) => {
      const { repo, published, deliver } = setup();
      repo.failInsertTimes = 1;

      expect(await deliver(headers)).toEqual(new Nack(false));
      expect(published.at(-1)).toMatchObject({
        key: 'import.failed',
        body: { reason: 'db down' },
      });
      expect(published.map((p) => p.key)).not.toContain('import.requested');
      expect(repo.status.get(IMPORT_ID)).toBe('FAILED');
    },
  );

  it('dead-letters an invalid message', async () => {
    const { published, deliver } = setup();
    expect(await deliver({}, { importId: 'x' })).toEqual(new Nack(false));
    expect(published).toEqual([]);
  });

  it('does not complete when stored rows do not match the parsed counts', async () => {
    const { repo, published, deliver } = setup();
    repo.countStored = async () => ({ success: 0, failed: 1 });

    await deliver();
    expect(published.map((p) => p.key)).toEqual(['import.started', 'import.requested']); // retried
  });
});
