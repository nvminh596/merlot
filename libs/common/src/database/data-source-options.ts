import { DataSourceOptions } from 'typeorm';
import { DbEnv } from '../config/env.schema';

export interface ServiceDbOptions {
  /** Postgres schema owned by the service (database-per-service). */
  schema: string;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  migrations: Function[];
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  entities?: Function[];
}

/** Shared by the Nest app (TypeOrmModule) and the TypeORM CLI data source, so both hit the same DB. */
export function buildDataSourceOptions(env: DbEnv, db: ServiceDbOptions): DataSourceOptions {
  return {
    type: 'postgres',
    host: env.DB_HOST,
    port: env.DB_PORT,
    database: env.DB_NAME,
    username: env.DB_USER,
    password: env.DB_PASSWORD,
    schema: db.schema,
    entities: db.entities ?? [],
    migrations: db.migrations,
    migrationsTableName: 'migrations',
    migrationsRun: env.DB_MIGRATIONS_RUN,
    synchronize: false,
  };
}
