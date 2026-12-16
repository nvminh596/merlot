import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  InvalidStorageKeyError,
  ObjectMeta,
  StorageObjectNotFoundError,
  StoragePort,
} from './storage.port';

const SAFE_KEY = /^[A-Za-z0-9._/-]{1,512}$/;

/** Filesystem-backed storage for local dev and tests. Keys map to paths under `rootDir`. */
export class LocalFsStorageAdapter implements StoragePort {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  async upload(key: string, body: Readable, _meta?: ObjectMeta): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(dirname(target), { recursive: true });
    // Write to a temp file and rename, so a failed or partial stream never becomes a visible object.
    const temp = `${target}.${randomUUID()}.part`;
    try {
      await pipeline(body, createWriteStream(temp));
      await rename(temp, target);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  async download(key: string): Promise<Readable> {
    try {
      const handle = await open(this.pathFor(key), 'r');
      return handle.createReadStream();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT')
        throw new StorageObjectNotFoundError(key);
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  /** Keys are relative paths; reject anything that could escape rootDir. */
  private pathFor(key: string): string {
    const segments = key.split('/');
    if (!SAFE_KEY.test(key) || segments.some((s) => s === '' || s === '.' || s === '..')) {
      throw new InvalidStorageKeyError(key);
    }
    const path = resolve(this.rootDir, key);
    if (!path.startsWith(this.rootDir + sep)) throw new InvalidStorageKeyError(key);
    return path;
  }
}
