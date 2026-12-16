import { baseEnvSchema, validateEnv } from './env.schema';

const valid = {
  PORT: '3001',
  DB_HOST: 'localhost',
  DB_NAME: 'bank_recon',
  DB_USER: 'auth_svc',
  DB_PASSWORD: 'pw',
};

describe('validateEnv', () => {
  it('coerces types and applies defaults', () => {
    const env = validateEnv<Record<string, unknown>>(baseEnvSchema, valid);
    expect(env).toMatchObject({
      PORT: 3001,
      DB_PORT: 5432,
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      DB_MIGRATIONS_RUN: false,
    });
  });

  it('lists every missing variable at once', () => {
    expect(() => validateEnv(baseEnvSchema, { PORT: '3001' })).toThrow(
      /DB_HOST.*required.*DB_NAME.*required/,
    );
  });

  it('rejects an invalid port', () => {
    expect(() => validateEnv(baseEnvSchema, { ...valid, PORT: '70000' })).toThrow(/PORT/);
  });
});
