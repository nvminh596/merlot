import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CORRELATION_ID_HEADER } from '@app/common';
import { EXCHANGE, ImportRequestedEvent, RoutingKey } from '@app/contracts';
import { STORAGE, StoragePort } from '@app/storage';
import type { Options } from 'amqplib';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ImportJob, ImportJobsRepository } from './import-jobs.repository';
import { receiveUpload } from './receive-upload';

const CONTENT_TYPES = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

@Injectable()
export class ImportsService {
  private readonly logger = new Logger(ImportsService.name);

  constructor(
    private readonly jobs: ImportJobsRepository,
    @Inject(STORAGE) private readonly storage: StoragePort,
    private readonly amqp: AmqpConnection,
    private readonly config: ConfigService,
  ) {}

  /**
   * Streams the upload to object storage, records the job and asks for processing.
   * `created: false` means the client already uploaded this exact file (same SHA-256) and the
   * earlier job is returned instead; the just-stored copy is deleted.
   */
  async upload(
    req: IncomingMessage,
    clientId: string,
    correlationId?: string,
  ): Promise<{ job: ImportJob; created: boolean }> {
    const id = randomUUID();
    const storageKey = `imports/${id}`;

    let result: { job: ImportJob; created: boolean };
    try {
      const file = await receiveUpload(
        req,
        this.config.getOrThrow<number>('MAX_UPLOAD_BYTES'),
        (body, f) =>
          this.storage.upload(storageKey, body, { contentType: CONTENT_TYPES[f.fileType] }),
      );
      result = await this.jobs.insertOrGetExisting({
        id,
        clientId,
        storageKey,
        fileName: file.fileName.slice(0, 255),
        fileType: file.fileType,
        fileSize: file.size,
        sha256: file.sha256,
      });
    } catch (err) {
      await this.discard(storageKey); // rejected, aborted or not recorded: nothing should remain
      throw err;
    }

    if (!result.created) {
      await this.discard(storageKey);
      return result;
    }
    await this.requestProcessing(result.job, correlationId);
    return result;
  }

  findForClient(id: string, clientId: string): Promise<ImportJob | null> {
    return this.jobs.findForClient(id, clientId);
  }

  /**
   * Publishes `import.requested` (persistent, broker-confirmed). A failure is logged, not thrown:
   * the job stays PENDING and the sweeper republishes it (stand-in for a transactional outbox).
   */
  async requestProcessing(job: ImportJob, correlationId?: string): Promise<void> {
    const event: ImportRequestedEvent = {
      importId: job.id,
      clientId: job.clientId,
      storageKey: job.storageKey,
      fileType: job.fileType,
    };
    try {
      await this.amqp.publish(EXCHANGE, RoutingKey.ImportRequested, event, {
        persistent: true,
        messageId: job.id,
        contentType: 'application/json',
        headers: correlationId ? { [CORRELATION_ID_HEADER]: correlationId } : undefined,
        // Passed through to amqp-connection-manager (not in amqplib's type): fail fast if the broker is down.
        timeout: 5_000,
      } as Options.Publish);
    } catch (err) {
      this.logger.warn(
        { importId: job.id, err: (err as Error).message },
        'Publishing import.requested failed; the sweeper will retry',
      );
    }
  }

  private async discard(key: string): Promise<void> {
    await this.storage
      .delete(key)
      .catch((err: Error) =>
        this.logger.error({ key, err: err.message }, 'Could not delete orphaned upload'),
      );
  }
}
