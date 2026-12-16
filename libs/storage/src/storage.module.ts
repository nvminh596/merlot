import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Joi from 'joi';
import { LocalFsStorageAdapter } from './local-fs-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { STORAGE, StoragePort } from './storage.port';

/** Env keys for StorageModule; merge with `baseEnvSchema.keys(storageEnvKeys)`. */
export const storageEnvKeys = {
  STORAGE_DRIVER: Joi.string().valid('s3', 'local').default('s3'),
  STORAGE_BUCKET: Joi.string().when('STORAGE_DRIVER', { is: 's3', then: Joi.required() }),
  STORAGE_REGION: Joi.string().default('us-east-1'),
  STORAGE_ENDPOINT: Joi.string().uri({ scheme: ['http', 'https'] }),
  STORAGE_FORCE_PATH_STYLE: Joi.boolean().default(false),
  STORAGE_ACCESS_KEY: Joi.string(),
  STORAGE_SECRET_KEY: Joi.string(),
  STORAGE_LOCAL_DIR: Joi.string().when('STORAGE_DRIVER', { is: 'local', then: Joi.required() }),
};

/** Picks the StoragePort adapter from validated env (STORAGE_DRIVER). */
export function createStorage(config: Pick<ConfigService, 'get' | 'getOrThrow'>): StoragePort {
  if (config.getOrThrow<string>('STORAGE_DRIVER') === 'local') {
    return new LocalFsStorageAdapter(config.getOrThrow('STORAGE_LOCAL_DIR'));
  }
  return new S3StorageAdapter({
    bucket: config.getOrThrow('STORAGE_BUCKET'),
    region: config.getOrThrow('STORAGE_REGION'),
    endpoint: config.get('STORAGE_ENDPOINT'),
    forcePathStyle: config.getOrThrow('STORAGE_FORCE_PATH_STYLE'),
    accessKeyId: config.get('STORAGE_ACCESS_KEY'),
    secretAccessKey: config.get('STORAGE_SECRET_KEY'),
  });
}

/** Provides the configured StoragePort under the `STORAGE` token. Needs a global ConfigModule. */
@Module({
  providers: [{ provide: STORAGE, inject: [ConfigService], useFactory: createStorage }],
  exports: [STORAGE],
})
export class StorageModule {}
