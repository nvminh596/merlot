import { Module } from '@nestjs/common';
import { baseEnvSchema, CoreModule } from '@app/common';
import { authEnvKeys } from '@app/auth';
import { createRabbitModule, deadLetterQueue, messagingEnvKeys, Queue } from '@app/contracts';
import { StorageModule, storageEnvKeys } from '@app/storage';
import * as Joi from 'joi';
import { IMPORTS_DB } from './database/db';
import { ImportJobsRepository } from './imports/import-jobs.repository';
import { ImportStatusConsumer } from './imports/import-status.consumer';
import { ImportsController } from './imports/imports.controller';
import { ImportsService } from './imports/imports.service';
import { PendingSweeper } from './imports/pending-sweeper';

const envSchema = baseEnvSchema.keys({
  ...storageEnvKeys,
  ...authEnvKeys,
  ...messagingEnvKeys,
  MAX_UPLOAD_BYTES: Joi.number()
    .integer()
    .min(1024)
    .default(200 * 1024 * 1024),
  PENDING_REPUBLISH_AFTER_SECONDS: Joi.number().integer().min(30).default(300),
  SWEEP_INTERVAL_SECONDS: Joi.number().integer().min(5).default(60),
});

@Module({
  imports: [
    CoreModule.forRoot({ serviceName: 'import-service', envSchema, db: IMPORTS_DB }),
    StorageModule,
    createRabbitModule([deadLetterQueue(Queue.StatusUpdates)]),
  ],
  controllers: [ImportsController],
  providers: [ImportJobsRepository, ImportsService, ImportStatusConsumer, PendingSweeper],
})
export class AppModule {}
