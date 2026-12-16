import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LocalFsStorageAdapter } from './local-fs-storage.adapter';
import { InvalidStorageKeyError } from './storage.port';
import { describeStoragePortContract } from './testing/storage-port.contract';

describeStoragePortContract('LocalFsStorageAdapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-contract-'));
  return {
    storage: new LocalFsStorageAdapter(dir),
    teardown: () => rm(dir, { recursive: true, force: true }),
  };
});

describe('LocalFsStorageAdapter – key safety', () => {
  let dir: string;
  let storage: LocalFsStorageAdapter;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'storage-keys-'));
    storage = new LocalFsStorageAdapter(dir);
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  it.each(['../escape.csv', 'imports/../../escape.csv', '/etc/passwd', 'a//b', './a', 'a\\b', ''])(
    'rejects unsafe key %p',
    async (key) => {
      await expect(storage.upload(key, Readable.from([Buffer.from('x')]))).rejects.toBeInstanceOf(
        InvalidStorageKeyError,
      );
      await expect(storage.download(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.delete(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    },
  );

  it('leaves no temp files behind after a failed upload', async () => {
    async function* failing() {
      yield Buffer.from('x');
      throw new Error('boom');
    }
    await expect(storage.upload('imports/fail.csv', Readable.from(failing()))).rejects.toThrow();
    expect(await readdir(join(dir, 'imports'))).toEqual([]);
  });
});
