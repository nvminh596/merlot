import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { UnsupportedMediaTypeException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StoragePort } from '@app/storage';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { ImportJob, ImportJobsRepository, NewImportJob } from './import-jobs.repository';
import { ImportsService } from './imports.service';
import { fakeRequest } from './testing/multipart';

const CSV = 'date,content,amount,type\n21/03/2020 10:20:11,Any text,+100.000,Deposit\n';

function setup(opts: { existing?: ImportJob; publishFails?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const storage: StoragePort = {
    upload: jest.fn(
      async (key: string, body: Readable) => void objects.set(key, await buffer(body)),
    ),
    download: jest.fn(),
    delete: jest.fn(async (key: string) => void objects.delete(key)),
  };
  const inserted: NewImportJob[] = [];
  const jobs = {
    insertOrGetExisting: jest.fn(async (job: NewImportJob) => {
      inserted.push(job);
      return opts.existing
        ? { job: opts.existing, created: false }
        : { job: { ...job, status: 'PENDING' } as ImportJob, created: true };
    }),
  } as unknown as ImportJobsRepository;
  const amqp = {
    publish: jest.fn(async () => {
      if (opts.publishFails) throw new Error('broker down');
      return true;
    }),
  } as unknown as AmqpConnection;
  const config = { getOrThrow: () => 1024 * 1024 } as unknown as ConfigService;
  return {
    service: new ImportsService(jobs, storage, amqp, config),
    storage,
    objects,
    inserted,
    amqp,
  };
}

describe('ImportsService.upload', () => {
  it('stores the file, records the job with its SHA-256 and publishes import.requested', async () => {
    const { service, objects, inserted, amqp } = setup();

    const { job, created } = await service.upload(
      fakeRequest([{ field: 'file', filename: 'bank.csv', content: CSV }]),
      'backoffice',
      'corr-1',
    );

    expect(created).toBe(true);
    expect(inserted[0]).toMatchObject({
      clientId: 'backoffice',
      fileName: 'bank.csv',
      fileType: 'csv',
      fileSize: Buffer.byteLength(CSV),
      sha256: createHash('sha256').update(CSV).digest('hex'),
      storageKey: `imports/${job.id}`,
    });
    expect(objects.get(`imports/${job.id}`)?.toString()).toBe(CSV);
    expect(amqp.publish).toHaveBeenCalledWith(
      'bank.recon',
      'import.requested',
      {
        importId: job.id,
        clientId: 'backoffice',
        storageKey: `imports/${job.id}`,
        fileType: 'csv',
      },
      expect.objectContaining({
        persistent: true,
        messageId: job.id,
        headers: { 'x-correlation-id': 'corr-1' },
      }),
    );
  });

  it('on a duplicate file returns the existing job, deletes the new object and does not publish', async () => {
    const existing = { id: 'old-job', status: 'COMPLETED' } as ImportJob;
    const { service, storage, objects, amqp } = setup({ existing });

    const res = await service.upload(
      fakeRequest([{ field: 'file', filename: 'bank.csv', content: CSV }]),
      'backoffice',
    );

    expect(res).toEqual({ job: existing, created: false });
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(objects.size).toBe(0);
    expect(amqp.publish).not.toHaveBeenCalled();
  });

  it('removes the stored object when the upload is rejected', async () => {
    const { service, storage, objects } = setup();

    await expect(
      service.upload(
        fakeRequest([{ field: 'file', filename: 'bank.xlsx', content: CSV }]),
        'backoffice',
      ),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
    expect(storage.delete).toHaveBeenCalled();
    expect(objects.size).toBe(0);
  });

  it('still accepts the upload when publishing fails (the sweeper republishes)', async () => {
    const { service, objects } = setup({ publishFails: true });

    const { created } = await service.upload(
      fakeRequest([{ field: 'file', filename: 'bank.csv', content: CSV }]),
      'backoffice',
    );

    expect(created).toBe(true);
    expect(objects.size).toBe(1);
  });
});
