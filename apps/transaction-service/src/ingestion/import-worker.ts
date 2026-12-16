import { AmqpConnection, Nack, RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CORRELATION_ID_HEADER } from '@app/common';
import {
  EXCHANGE,
  ImportCounts,
  ImportRequestedEvent,
  Queue,
  quorumSubscription,
  RoutingKey,
} from '@app/contracts';
import { STORAGE, StorageObjectNotFoundError, StoragePort } from '@app/storage';
import type { ConsumeMessage, Options } from 'amqplib';
import { setTimeout as sleep } from 'node:timers/promises';
import * as Joi from 'joi';
import { IngestionRepository, RowError, TERMINAL_REF_STATUSES } from './ingestion.repository';
import { readRows } from './parser/row-reader';
import { ParsedTransaction, validateRow } from './parser/row-validator';
import { InvalidFileError } from './parser/source-row';

/** Failed deliveries the broker allows before dead-lettering (D11). */
export const DELIVERY_LIMIT = 3;
/** Our own retry counter: RabbitMQ 4 does not count `nack(requeue)` towards the delivery limit. */
export const RETRY_HEADER = 'x-retry-count';
export const BATCH_SIZE = 5_000;
const PROGRESS_EVERY_ROWS = 50_000;

export const IMPORT_SUBSCRIPTION = quorumSubscription(
  Queue.ImportRequested,
  [RoutingKey.ImportRequested],
  DELIVERY_LIMIT,
);

const eventSchema = Joi.object<ImportRequestedEvent>({
  importId: Joi.string().uuid().required(),
  clientId: Joi.string().max(64).required(),
  storageKey: Joi.string().max(1024).required(),
  fileType: Joi.string().valid('csv', 'xlsx').required(),
}).unknown(true);

/** The file itself is unusable: retrying cannot help. */
const isPermanent = (err: unknown) =>
  err instanceof InvalidFileError || err instanceof StorageObjectNotFoundError;

/**
 * Consumes `import.requested`: streams the file from storage through the parser, writes rows in
 * batches and reports progress. The message is acked only after the import is complete, so a
 * crash means redelivery: the rerun parses from row 1 (counts are recomputed) but writes only rows
 * after the stored checkpoint; the unique (import_id, row_no) keys cover a checkpoint that lags.
 */
@Injectable()
export class ImportWorker {
  private readonly logger = new Logger(ImportWorker.name);
  /** Backoff before retry n is base * 2^n (1s, 2s, 4s). */
  retryBaseDelayMs = 1_000;

  constructor(
    private readonly repo: IngestionRepository,
    @Inject(STORAGE) private readonly storage: StoragePort,
    private readonly amqp: AmqpConnection,
    private readonly config: ConfigService,
  ) {}

  @RabbitSubscribe(IMPORT_SUBSCRIPTION)
  async handle(payload: unknown, msg: ConsumeMessage): Promise<Nack | undefined> {
    const { error, value: event } = eventSchema.validate(payload);
    if (error) {
      this.logger.error(
        { payload, err: error.message },
        'Invalid import.requested; dead-lettering',
      );
      return new Nack(false);
    }
    const headers = msg.properties.headers ?? {};
    const correlationId = headers[CORRELATION_ID_HEADER] as string | undefined;
    // Attempts = returns after a crash (counted by the quorum queue, which dead-letters past the
    // limit) + our own retries (republished copies, see below).
    const retries = Number(headers[RETRY_HEADER] ?? 0);
    const lastAttempt = Number(headers['x-delivery-count'] ?? 0) + retries >= DELIVERY_LIMIT;
    const log = { importId: event.importId, correlationId };

    try {
      await this.process(event, correlationId);
      return undefined;
    } catch (err) {
      const reason = (err as Error).message;
      if (!isPermanent(err) && !lastAttempt) {
        this.logger.warn({ ...log, err: reason, retries }, 'Import attempt failed; retrying');
        // shortcut: in-consumer backoff then republish (not a delayed-retry queue); fine with
        // prefetch 1 and three retries. The original is acked only once the copy is published.
        await sleep(this.retryBaseDelayMs * 2 ** retries);
        await this.publish(RoutingKey.ImportRequested, event, correlationId, {
          [RETRY_HEADER]: retries + 1,
        });
        return undefined;
      }
      this.logger.error({ ...log, err: reason }, 'Import failed');
      await this.publish(
        RoutingKey.ImportFailed,
        { importId: event.importId, reason },
        correlationId,
      );
      await this.repo.finish(event.importId, 'FAILED');
      // A bad file is a final answer (ack); exhausted retries are parked in the DLQ for a human.
      return isPermanent(err) ? undefined : new Nack(false);
    }
  }

  private async process(event: ImportRequestedEvent, correlationId?: string): Promise<void> {
    const { importId } = event;
    const { status, checkpointRowNo } = await this.repo.begin(importId, event.clientId);
    if (TERMINAL_REF_STATUSES.includes(status)) {
      this.logger.log({ importId, status }, 'Import already finished; skipping duplicate request');
      return;
    }
    if (checkpointRowNo) {
      this.logger.log({ importId, checkpointRowNo }, 'Import resuming after checkpoint');
    }
    await this.publish(RoutingKey.ImportStarted, { importId }, correlationId);

    const timeZone = this.config.getOrThrow<string>('SOURCE_TIMEZONE');
    const counts: ImportCounts = { totalRows: 0, successRows: 0, failedRows: 0 };
    let txns: ParsedTransaction[] = [];
    let errors: RowError[] = [];
    let lastRowNo = 0;
    let nextProgressAt = PROGRESS_EVERY_ROWS;

    const flush = async () => {
      if (!txns.length && !errors.length) return;
      await this.repo.insertBatch(importId, txns, errors);
      await this.repo.saveCheckpoint(importId, lastRowNo);
      txns = [];
      errors = [];
      if (counts.totalRows >= nextProgressAt) {
        nextProgressAt =
          (Math.floor(counts.totalRows / PROGRESS_EVERY_ROWS) + 1) * PROGRESS_EVERY_ROWS;
        // Progress is informative only: a lost one is superseded by the next or by completed.
        await this.publish(RoutingKey.ImportProgress, { importId, ...counts }, correlationId).catch(
          (err: Error) =>
            this.logger.warn({ importId, err: err.message }, 'Progress not published'),
        );
      }
    };

    const body = await this.storage.download(event.storageKey);
    try {
      for await (const row of readRows(event.fileType, body)) {
        const result = validateRow(row, timeZone);
        counts.totalRows++;
        if (result.ok) counts.successRows++;
        else counts.failedRows++;
        // Stored by an earlier attempt: counted again (D14), not written again.
        if (row.rowNo <= checkpointRowNo) continue;
        lastRowNo = row.rowNo;
        if (result.ok) txns.push(result.txn);
        else errors.push({ rowNo: result.rowNo, raw: result.raw, reason: result.reason });
        if (txns.length + errors.length >= BATCH_SIZE) await flush();
      }
      await flush();
    } finally {
      body.destroy();
    }

    // D14: counts are rows parsed in this run; the table must hold exactly those rows.
    const stored = await this.repo.countStored(importId);
    if (stored.success !== counts.successRows || stored.failed !== counts.failedRows) {
      throw new Error(
        `Reconciliation mismatch: parsed ${counts.successRows}/${counts.failedRows}, stored ${stored.success}/${stored.failed}`,
      );
    }
    const final = counts.failedRows ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
    // Publish before marking the ref terminal: if publishing fails, the redelivery must not skip.
    await this.publish(
      RoutingKey.ImportCompleted,
      { importId, status: final, ...counts },
      correlationId,
    );
    await this.repo.finish(importId, final);
    this.logger.log({ importId, status: final, ...counts }, 'Import completed');
  }

  private async publish(
    routingKey: string,
    event: object,
    correlationId?: string,
    extraHeaders: Record<string, unknown> = {},
  ): Promise<void> {
    await this.amqp.publish(EXCHANGE, routingKey, event, {
      persistent: true,
      contentType: 'application/json',
      headers: {
        ...(correlationId && { [CORRELATION_ID_HEADER]: correlationId }),
        ...extraHeaders,
      },
      // Passed through to amqp-connection-manager (not in amqplib's type): fail fast if the broker is down.
      timeout: 5_000,
    } as Options.Publish);
  }
}
