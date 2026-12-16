import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { StorageObjectNotFoundError, StoragePort } from '../storage.port';

/**
 * Behaviour every StoragePort adapter must share, so adapters are interchangeable (D3/D15).
 * Each adapter spec calls this with a factory for a fresh, isolated adapter.
 */
export function describeStoragePortContract(
  name: string,
  setup: () => Promise<{ storage: StoragePort; teardown?: () => Promise<void> }>,
): void {
  describe(`${name} – StoragePort contract`, () => {
    let storage: StoragePort;
    let teardown: (() => Promise<void>) | undefined;
    // Unique prefix per run so a shared bucket never sees collisions between runs.
    const prefix = `contract-test/${randomUUID()}`;
    const key = (k: string) => `${prefix}/${k}`;

    beforeAll(async () => {
      ({ storage, teardown } = await setup());
    });

    afterAll(async () => {
      await teardown?.();
    });

    it('round-trips bytes through upload and download', async () => {
      const data = Buffer.from(
        'date,content,amount,type\n21/03/2020 10:20:11,x,+100.000,Deposit\n',
      );
      await storage.upload(key('small.csv'), Readable.from([data]), { contentType: 'text/csv' });

      expect(await buffer(await storage.download(key('small.csv')))).toEqual(data);
    });

    it('streams a multi-part sized object (12 MiB) intact', async () => {
      const chunks = Array.from({ length: 12 }, () => randomBytes(1024 * 1024));
      await storage.upload(key('large.bin'), Readable.from(chunks));

      const downloaded = await buffer(await storage.download(key('large.bin')));
      expect(downloaded.equals(Buffer.concat(chunks))).toBe(true);
    }, 60_000);

    it('replaces an existing object on re-upload', async () => {
      await storage.upload(key('replace.txt'), Readable.from([Buffer.from('v1')]));
      await storage.upload(key('replace.txt'), Readable.from([Buffer.from('v2')]));

      expect((await buffer(await storage.download(key('replace.txt')))).toString()).toBe('v2');
    });

    it('throws StorageObjectNotFoundError for a missing key', async () => {
      await expect(storage.download(key('missing.csv'))).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
    });

    it('deletes an object, and deleting again is a no-op', async () => {
      await storage.upload(key('delete-me.txt'), Readable.from([Buffer.from('x')]));
      await storage.delete(key('delete-me.txt'));
      await storage.delete(key('delete-me.txt'));

      await expect(storage.download(key('delete-me.txt'))).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
    });

    it('rejects and leaves no object when the source stream fails', async () => {
      async function* failing() {
        yield Buffer.from('partial-row,');
        throw new Error('client disconnected');
      }

      await expect(storage.upload(key('broken.csv'), Readable.from(failing()))).rejects.toThrow(
        'client disconnected',
      );
      await expect(storage.download(key('broken.csv'))).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
    });
  });
}
