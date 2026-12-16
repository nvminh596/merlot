// TypeORM CLI entry (npm run migration:run:auth). The running app uses CoreModule instead.
import { config } from 'dotenv';
import { DataSource } from 'typeorm';
import { baseEnvSchema, buildDataSourceOptions, DbEnv, validateEnv } from '@app/common';
import { AUTH_DB } from './db';

config({ path: 'apps/auth-service/.env', quiet: true });

export default new DataSource(
  buildDataSourceOptions(validateEnv<DbEnv>(baseEnvSchema, process.env), AUTH_DB),
);
