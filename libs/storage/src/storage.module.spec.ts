import { baseEnvSchema, validateEnv } from '@app/common';
import { LocalFsStorageAdapter } from './local-fs-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { createStorage, storageEnvKeys } from './storage.module';

const schema = baseEnvSchema.keys(storageEnvKeys);
const base = { PORT: 3002, DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p' };

function configFrom(raw: Record<string, unknown>) {
  const env = validateEnv<Record<string, unknown>>(schema, { ...base, ...raw });
  const get = <T>(k: string) => env[k] as T;
  return { get, getOrThrow: get } as Parameters<typeof createStorage>[0];
}

describe('storage env + createStorage', () => {
  it('defaults to the S3 adapter', () => {
    const storage = createStorage(configFrom({ STORAGE_BUCKET: 'imports' }));
    expect(storage).toBeInstanceOf(S3StorageAdapter);
    (storage as S3StorageAdapter).onModuleDestroy();
  });

  it('selects the local adapter when STORAGE_DRIVER=local', () => {
    const storage = createStorage(
      configFrom({ STORAGE_DRIVER: 'local', STORAGE_LOCAL_DIR: '/tmp/x' }),
    );
    expect(storage).toBeInstanceOf(LocalFsStorageAdapter);
  });

  it.each([
    [{}, '"STORAGE_BUCKET" is required'],
    [{ STORAGE_DRIVER: 'local' }, '"STORAGE_LOCAL_DIR" is required'],
    [{ STORAGE_DRIVER: 'gcs' }, '"STORAGE_DRIVER" must be one of'],
    [
      { STORAGE_BUCKET: 'b', STORAGE_ENDPOINT: 'ftp://x' },
      '"STORAGE_ENDPOINT" must be a valid uri',
    ],
  ])('rejects invalid config %p', (raw, message) => {
    expect(() => configFrom(raw)).toThrow(message);
  });
});
