import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { OnModuleDestroy } from '@nestjs/common';
import { Readable } from 'node:stream';
import { ObjectMeta, StorageObjectNotFoundError, StoragePort } from './storage.port';

export interface S3StorageOptions {
  bucket: string;
  region: string;
  /** Set for S3-compatible stores (RustFS); omit for AWS S3. */
  endpoint?: string;
  /** Required by most S3-compatible stores; AWS uses virtual-hosted style. */
  forcePathStyle: boolean;
  /** Omit both to use the SDK default credential chain (env, IAM role, ...). */
  accessKeyId?: string;
  secretAccessKey?: string;
}

/** S3 API adapter: works with AWS S3 and any S3-compatible store (RustFS locally). */
export class S3StorageAdapter implements StoragePort, OnModuleDestroy {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: S3StorageOptions) {
    this.bucket = options.bucket;
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle,
      credentials:
        options.accessKeyId && options.secretAccessKey
          ? { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }
          : undefined,
    });
  }

  async upload(key: string, body: Readable, meta?: ObjectMeta): Promise<void> {
    // Multipart upload streams in 8 MiB parts (≤ 4 in flight), so memory stays bounded for any
    // file size; on a stream error the SDK aborts the multipart upload and nothing is stored.
    await new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: key, Body: body, ContentType: meta?.contentType },
      partSize: 8 * 1024 * 1024,
      queueSize: 4,
    }).done();
  }

  async download(key: string): Promise<Readable> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return res.Body as Readable;
    } catch (err) {
      if (err instanceof NoSuchKey) throw new StorageObjectNotFoundError(key);
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }
}
