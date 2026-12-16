import { Readable } from 'node:stream';

/** DI token for the configured StoragePort implementation. */
export const STORAGE = Symbol('STORAGE');

export interface ObjectMeta {
  contentType?: string;
}

/**
 * Object storage used for uploaded import files. Every method streams; implementations must never
 * buffer a whole object in memory (files can hold 1M+ rows).
 */
export interface StoragePort {
  /** Stores `body` under `key`, replacing any existing object. On failure no object is left behind. */
  upload(key: string, body: Readable, meta?: ObjectMeta): Promise<void>;
  /** @throws StorageObjectNotFoundError when `key` does not exist. */
  download(key: string): Promise<Readable>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>;
}

export class StorageObjectNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`Storage object not found: ${key}`);
    this.name = 'StorageObjectNotFoundError';
  }
}

export class InvalidStorageKeyError extends Error {
  constructor(readonly key: string) {
    super(`Invalid storage key: ${key}`);
    this.name = 'InvalidStorageKeyError';
  }
}
