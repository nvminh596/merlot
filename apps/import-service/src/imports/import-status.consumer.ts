import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue, quorumSubscription, RoutingKey } from '@app/contracts';
import * as Joi from 'joi';
import type { ConsumeMessage } from 'amqplib';
import { ImportJobsRepository, StatusUpdate } from './import-jobs.repository';

export const STATUS_SUBSCRIPTION = quorumSubscription(
  Queue.StatusUpdates,
  [
    RoutingKey.ImportStarted,
    RoutingKey.ImportProgress,
    RoutingKey.ImportCompleted,
    RoutingKey.ImportFailed,
  ],
  10,
);

const count = Joi.number().integer().min(0);
const eventSchema = Joi.object({
  importId: Joi.string().uuid().required(),
  totalRows: count,
  successRows: count,
  failedRows: count,
  status: Joi.string().valid('COMPLETED', 'COMPLETED_WITH_ERRORS'),
  reason: Joi.string(),
}).unknown(true);

/** Maps a status event (by routing key) onto the job update it implies. */
export function toStatusUpdate(routingKey: string, payload: unknown): StatusUpdate | null {
  const { error, value } = eventSchema.validate(payload);
  if (error) return null;
  const counts = {
    totalRows: value.totalRows,
    successRows: value.successRows,
    failedRows: value.failedRows,
  };
  switch (routingKey) {
    case RoutingKey.ImportStarted:
      return { importId: value.importId, status: 'PROCESSING' };
    case RoutingKey.ImportProgress:
      return { importId: value.importId, status: 'PROCESSING', ...counts };
    case RoutingKey.ImportCompleted:
      return value.status ? { importId: value.importId, status: value.status, ...counts } : null;
    case RoutingKey.ImportFailed:
      return {
        importId: value.importId,
        status: 'FAILED',
        ...counts,
        errorMessage: value.reason ?? 'Import failed',
      };
    default:
      return null;
  }
}

/** Keeps `import_jobs` in step with the worker's `import.*` status events. */
@Injectable()
export class ImportStatusConsumer {
  private readonly logger = new Logger(ImportStatusConsumer.name);

  constructor(private readonly jobs: ImportJobsRepository) {}

  @RabbitSubscribe(STATUS_SUBSCRIPTION)
  async handle(payload: unknown, msg: ConsumeMessage): Promise<void> {
    const update = toStatusUpdate(msg.fields.routingKey, payload);
    if (!update) {
      // Malformed events can never succeed; acking (dropping) them avoids a redelivery loop.
      this.logger.error(
        { routingKey: msg.fields.routingKey, payload },
        'Dropping invalid status event',
      );
      return;
    }
    // DB errors throw → the message is requeued (quorum delivery limit, then DLQ).
    const applied = await this.jobs.applyStatus(update);
    this.logger.log(
      { importId: update.importId, status: update.status, applied },
      applied ? 'Import status updated' : 'Status event ignored (job terminal or unknown)',
    );
  }
}
