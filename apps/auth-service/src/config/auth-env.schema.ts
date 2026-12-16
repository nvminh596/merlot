import { baseEnvSchema } from '@app/common';
import * as Joi from 'joi';

const scope = Joi.string().pattern(/^[a-z]+:[a-z]+$/);

const seedClients = Joi.array().items(
  Joi.object({
    clientId: Joi.string()
      .pattern(/^[a-z0-9-]{3,64}$/)
      .required(),
    name: Joi.string().max(128),
    secret: Joi.string().min(16).required(),
    scopes: Joi.array().items(scope).required(),
  }),
);

export const authEnvSchema = baseEnvSchema.keys({
  JWT_PRIVATE_KEY_FILE: Joi.string().required(),
  // Local/compose only: create the key file on first boot instead of mounting one.
  JWT_GENERATE_KEY: Joi.boolean().default(false),
  JWT_ISSUER: Joi.string().default('bank-recon-auth'),
  JWT_AUDIENCE: Joi.string().default('bank-recon-api'),
  JWT_TTL_SECONDS: Joi.number().integer().min(60).max(3600).default(900),
  TOKEN_RATE_LIMIT_PER_MINUTE: Joi.number().integer().min(1).default(20),
  // JSON array of {clientId, name?, secret, scopes}; upserted on boot (demo/dev clients).
  SEED_CLIENTS: Joi.string()
    .custom((raw: string, helpers) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return helpers.message({ custom: '"SEED_CLIENTS" must be valid JSON' });
      }
      const { error, value } = seedClients.validate(parsed);
      return error ? helpers.message({ custom: `"SEED_CLIENTS" ${error.message}` }) : value;
    })
    .default([]),
});
