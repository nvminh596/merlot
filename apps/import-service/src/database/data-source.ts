// TypeORM CLI entry (npm run migration:run:import). The running app uses CoreModule instead.
import { config } from 'dotenv';
import { DataSource } from 'typeorm';
import { baseEnvSchema, buildDataSourceOptions, DbEnv, validateEnv } from '@app/common';
import { IMPORTS_DB } from './db';

config({ path: 'apps/import-service/.env', quiet: true });

export default new DataSource(
  buildDataSourceOptions(validateEnv<DbEnv>(baseEnvSchema, process.env), IMPORTS_DB),
);
