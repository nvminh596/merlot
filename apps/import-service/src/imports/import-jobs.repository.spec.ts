import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { ImportJobsRepository, NewImportJob } from './import-jobs.repository';

// Integration test of the SQL (partial unique index, GREATEST, terminal guard, sweeper claim)
// against the real schema. Needs the compose Postgres with migrations applied:
//   DB_TESTS=1 npm test -- apps/import-service/src/imports/import-jobs.repository
const enabled = process.env.DB_TESTS === '1';

(enabled ? describe : describe.skip)('ImportJobsRepository (Postgres)', () => {
  let db: DataSource;
  let repo: ImportJobsRepository;
  const clientId = `test-${randomUUID().slice(0, 8)}`;

  const newJob = (sha = 'a'.repeat(64)): NewImportJob => {
    const id = randomUUID();
    return {
      id,
      clientId,
      fileName: 'f.csv',
      fileType: 'csv',
      fileSize: 10,
      storageKey: `imports/${id}`,
      sha256: sha,
    };
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 55432),
      database: process.env.DB_NAME ?? 'bank_recon',
      username: process.env.IMPORT_DB_USER ?? 'import_svc',
      password: process.env.IMPORT_DB_PASSWORD ?? 'import_svc_dev_pw',
    }).initialize();
    repo = new ImportJobsRepository(db);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM imports.import_jobs WHERE client_id = $1`, [clientId]);
    await db.destroy();
  });

  it('dedupes the same file per client, returning the existing job', async () => {
    const first = await repo.insertOrGetExisting(newJob('b'.repeat(64)));
    const second = await repo.insertOrGetExisting(newJob('b'.repeat(64)));

    expect(first.created).toBe(true);
    expect(second).toEqual({ created: false, job: first.job });
    expect(first.job).toMatchObject({ status: 'PENDING', fileSize: 10, totalRows: 0 });
  });

  it('allows re-uploading a file whose previous import FAILED', async () => {
    const first = await repo.insertOrGetExisting(newJob('c'.repeat(64)));
    await repo.applyStatus({ importId: first.job.id, status: 'FAILED', errorMessage: 'boom' });

    const again = await repo.insertOrGetExisting(newJob('c'.repeat(64)));

    expect(again.created).toBe(true);
    expect(again.job.id).not.toBe(first.job.id);
  });

  it('applies counts with GREATEST and never leaves a terminal status', async () => {
    const { job } = await repo.insertOrGetExisting(newJob('d'.repeat(64)));
    const id = job.id;

    expect(await repo.applyStatus({ importId: id, status: 'PROCESSING' })).toBe(true);
    await repo.applyStatus({
      importId: id,
      status: 'PROCESSING',
      totalRows: 100,
      successRows: 90,
      failedRows: 10,
    });
    // A late/duplicated progress with smaller counts does not move counts backwards.
    await repo.applyStatus({
      importId: id,
      status: 'PROCESSING',
      totalRows: 50,
      successRows: 45,
      failedRows: 5,
    });
    await repo.applyStatus({
      importId: id,
      status: 'COMPLETED_WITH_ERRORS',
      totalRows: 120,
      successRows: 108,
      failedRows: 12,
    });
    // Progress (or a failure) arriving after completion is ignored.
    expect(await repo.applyStatus({ importId: id, status: 'PROCESSING', totalRows: 130 })).toBe(
      false,
    );
    expect(await repo.applyStatus({ importId: id, status: 'FAILED', errorMessage: 'late' })).toBe(
      false,
    );

    expect(await repo.findForClient(id, clientId)).toMatchObject({
      status: 'COMPLETED_WITH_ERRORS',
      totalRows: 120,
      successRows: 108,
      failedRows: 12,
      errorMessage: null,
      startedAt: expect.any(Date),
      finishedAt: expect.any(Date),
    });
  });

  it('takes the reconciled terminal counts as-is, even if lower than progress', async () => {
    const { job } = await repo.insertOrGetExisting(newJob('1'.repeat(64)));
    await repo.applyStatus({
      importId: job.id,
      status: 'PROCESSING',
      totalRows: 2,
      successRows: 1,
      failedRows: 1,
    });
    await repo.applyStatus({
      importId: job.id,
      status: 'COMPLETED',
      totalRows: 2,
      successRows: 2,
      failedRows: 0,
    });

    expect(await repo.findForClient(job.id, clientId)).toMatchObject({
      status: 'COMPLETED',
      totalRows: 2,
      successRows: 2,
      failedRows: 0,
    });
  });

  it('hides jobs of other clients', async () => {
    const { job } = await repo.insertOrGetExisting(newJob('e'.repeat(64)));
    expect(await repo.findForClient(job.id, 'someone-else')).toBeNull();
  });

  it('claims only stale PENDING jobs, once per interval', async () => {
    const { job } = await repo.insertOrGetExisting(newJob('f'.repeat(64)));
    await db.query(
      `UPDATE imports.import_jobs SET updated_at = now() - interval '10 minutes' WHERE id = $1`,
      [job.id],
    );

    const claimed = await repo.claimStalePending(300, 1000);
    const again = await repo.claimStalePending(300, 1000);

    expect(claimed.map((j) => j.id)).toContain(job.id);
    expect(again.map((j) => j.id)).not.toContain(job.id);
  });
});
