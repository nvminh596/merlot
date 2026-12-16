import { S3StorageAdapter } from './s3-storage.adapter';
import { describeStoragePortContract } from './testing/storage-port.contract';

// Integration test against a real S3 API. Runs only when an endpoint is given, e.g. RustFS from
// deploy/docker-compose.yml:
//   S3_CONTRACT_ENDPOINT=http://127.0.0.1:9000 npm test -- libs/storage
const endpoint = process.env.S3_CONTRACT_ENDPOINT;

if (endpoint) {
  describeStoragePortContract('S3StorageAdapter', async () => {
    const storage = new S3StorageAdapter({
      endpoint,
      bucket: process.env.S3_CONTRACT_BUCKET ?? 'imports',
      region: 'us-east-1',
      forcePathStyle: true,
      accessKeyId: process.env.S3_CONTRACT_ACCESS_KEY ?? 'recon',
      secretAccessKey: process.env.S3_CONTRACT_SECRET_KEY ?? 'recon_dev_pw',
    });
    return { storage, teardown: async () => storage.onModuleDestroy() };
  });
} else {
  describe.skip('S3StorageAdapter – StoragePort contract (set S3_CONTRACT_ENDPOINT)', () => {
    it('skipped', () => undefined);
  });
}
