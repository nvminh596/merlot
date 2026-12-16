import * as Joi from 'joi';

/** Env every service needs. Services extend it with `baseEnvSchema.keys({...})`. */
export const baseEnvSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().required(),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  DB_HOST: Joi.string().required(),
  DB_PORT: Joi.number().port().default(5432),
  DB_NAME: Joi.string().required(),
  DB_USER: Joi.string().required(),
  DB_PASSWORD: Joi.string().required(),
  DB_MIGRATIONS_RUN: Joi.boolean().default(false),
});

export interface DbEnv {
  DB_HOST: string;
  DB_PORT: number;
  DB_NAME: string;
  DB_USER: string;
  DB_PASSWORD: string;
  DB_MIGRATIONS_RUN: boolean;
}

/** Validates and coerces env at startup; throws with every problem listed so misconfig fails fast. */
export function validateEnv<T>(schema: Joi.ObjectSchema, raw: Record<string, unknown>): T {
  const { error, value } = schema.validate(raw, { allowUnknown: true, abortEarly: false });
  if (error) {
    throw new Error(`Invalid environment: ${error.details.map((d) => d.message).join('; ')}`);
  }
  return value as T;
}
