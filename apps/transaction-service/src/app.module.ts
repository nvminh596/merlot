import { Module } from '@nestjs/common';
import { baseEnvSchema, CoreModule } from '@app/common';
import { authEnvKeys } from '@app/auth';
import { createRabbitModule, deadLetterQueue, messagingEnvKeys, Queue } from '@app/contracts';
import { StorageModule, storageEnvKeys } from '@app/storage';
import * as Joi from 'joi';
import { TRANSACTIONS_DB } from './database/db';
import { ImportWorker } from './ingestion/import-worker';
import { IngestionRepository } from './ingestion/ingestion.repository';
import { QueryController } from './query/query.controller';
import { QueryRepository } from './query/query.repository';

const envSchema = baseEnvSchema.keys({
  ...storageEnvKeys,
  ...authEnvKeys,
  ...messagingEnvKeys,
  SOURCE_TIMEZONE: Joi.string()
    .default('Asia/Ho_Chi_Minh')
    .custom((tz: string) => {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws RangeError on an unknown zone
      return tz;
    }),
});

@Module({
  imports: [
    CoreModule.forRoot({ serviceName: 'transaction-service', envSchema, db: TRANSACTIONS_DB }),
    StorageModule,
    // prefetch 1: one import at a time per instance; scale out with more instances.
    createRabbitModule([deadLetterQueue(Queue.ImportRequested)], 1),
  ],
  controllers: [QueryController],
  providers: [IngestionRepository, ImportWorker, QueryRepository],
})
export class AppModule {}
