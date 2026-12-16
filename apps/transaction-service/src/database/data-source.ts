// TypeORM CLI entry (npm run migration:run:transaction). The running app uses CoreModule instead.
import { config } from 'dotenv';
import { DataSource } from 'typeorm';
import { baseEnvSchema, buildDataSourceOptions, DbEnv, validateEnv } from '@app/common';
import { TRANSACTIONS_DB } from './db';

config({ path: 'apps/transaction-service/.env', quiet: true });

export default new DataSource(
  buildDataSourceOptions(validateEnv<DbEnv>(baseEnvSchema, process.env), TRANSACTIONS_DB),
);
