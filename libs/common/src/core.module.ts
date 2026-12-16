import { DynamicModule, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TerminusModule } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as Joi from 'joi';
import { DbEnv, validateEnv } from './config/env.schema';
import { buildDataSourceOptions, ServiceDbOptions } from './database/data-source-options';
import { HealthController } from './health/health.controller';
import { createLoggerModule } from './logger/logger.module';

export interface CoreModuleOptions {
  /** Folder name under apps/, also used as the log `service` field. */
  serviceName: string;
  envSchema: Joi.ObjectSchema;
  db: ServiceDbOptions;
}

function readDbEnv(config: ConfigService): DbEnv {
  return {
    DB_HOST: config.getOrThrow('DB_HOST'),
    DB_PORT: config.getOrThrow('DB_PORT'),
    DB_NAME: config.getOrThrow('DB_NAME'),
    DB_USER: config.getOrThrow('DB_USER'),
    DB_PASSWORD: config.getOrThrow('DB_PASSWORD'),
    DB_MIGRATIONS_RUN: config.getOrThrow('DB_MIGRATIONS_RUN'),
  };
}

/** Cross-cutting wiring every service needs: validated config, structured logging, DB, /health. */
@Module({})
export class CoreModule {
  static forRoot(options: CoreModuleOptions): DynamicModule {
    return {
      module: CoreModule,
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          cache: true,
          // Local runs read apps/<svc>/.env; in containers the file is absent and real env is used.
          envFilePath: `apps/${options.serviceName}/.env`,
          validate: (raw) => validateEnv(options.envSchema, raw),
        }),
        createLoggerModule(options.serviceName),
        TypeOrmModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: ConfigService) =>
            buildDataSourceOptions(readDbEnv(config), options.db),
        }),
        TerminusModule,
      ],
      controllers: [HealthController],
    };
  }
}
