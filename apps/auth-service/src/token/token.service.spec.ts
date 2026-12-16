import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashClientSecret } from '../clients/client-secret';
import { ApiClient, ClientsRepository } from '../clients/clients.repository';
import { readClientCredentials } from './client-credentials';
import { TokenService } from './token.service';

describe('readClientCredentials', () => {
  const basic = (v: string) => `Basic ${Buffer.from(v).toString('base64')}`;
  const grant = { grant_type: 'client_credentials' };

  it.each([
    ['Basic header', basic('backoffice:pw'), grant, 'backoffice', 'pw'],
    ['Basic with url-encoded secret', basic('backoffice:p%3Aw'), grant, 'backoffice', 'p:w'],
    [
      'form body',
      undefined,
      { ...grant, client_id: 'backoffice', client_secret: 'pw' },
      'backoffice',
      'pw',
    ],
  ])('accepts %s', (_c, auth, body, clientId, clientSecret) => {
    expect(readClientCredentials(auth, body)).toEqual({ clientId, clientSecret });
  });

  it.each([
    ['missing grant_type', undefined, { client_id: 'a', client_secret: 'b' }, BadRequestException],
    ['password grant', undefined, { grant_type: 'password' }, BadRequestException],
    ['both methods', basic('a:b'), { ...grant, client_id: 'a' }, BadRequestException],
    ['no credentials', undefined, grant, UnauthorizedException],
    ['Basic without colon', basic('backoffice'), grant, UnauthorizedException],
    ['Basic bad encoding', basic('a:%E0%A4%A'), grant, UnauthorizedException],
    [
      'non-string body values',
      undefined,
      { ...grant, client_id: ['a'], client_secret: 'b' },
      UnauthorizedException,
    ],
  ])('rejects %s', (_c, auth, body, error) => {
    expect(() => readClientCredentials(auth, body)).toThrow(error);
  });
});

describe('TokenService', () => {
  let dir: string;
  let service: TokenService;
  const clients = new Map<string, ApiClient>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'auth-key-'));
    clients.set('backoffice', {
      clientId: 'backoffice',
      secretHash: await hashClientSecret('backoffice-secret-123'),
      scopes: ['imports:write', 'imports:read'],
    });
    const env: Record<string, unknown> = {
      JWT_PRIVATE_KEY_FILE: join(dir, 'keys', 'jwt.pem'),
      JWT_GENERATE_KEY: true,
      JWT_ISSUER: 'bank-recon-auth',
      JWT_AUDIENCE: 'bank-recon-api',
      JWT_TTL_SECONDS: 900,
      SEED_CLIENTS: [],
    };
    const repo = {
      findActive: async (id: string) => clients.get(id) ?? null,
      upsert: async () => undefined,
    } as unknown as ClientsRepository;
    service = new TokenService(repo, { getOrThrow: (k: string) => env[k] } as ConfigService);
    await service.onModuleInit();
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('generates the key file once with owner-only permissions', async () => {
    expect((await stat(join(dir, 'keys', 'jwt.pem'))).mode & 0o777).toBe(0o600);
  });

  it('issues an RS256 access token verifiable with the published JWKS', async () => {
    const res = await service.issue({
      clientId: 'backoffice',
      clientSecret: 'backoffice-secret-123',
    });

    expect(res).toMatchObject({
      token_type: 'Bearer',
      expires_in: 900,
      scope: 'imports:write imports:read',
    });
    const { payload, protectedHeader } = await jwtVerify(
      res.access_token,
      createLocalJWKSet(service.jwks()),
      {
        issuer: 'bank-recon-auth',
        audience: 'bank-recon-api',
        typ: 'at+jwt',
      },
    );
    expect(payload).toMatchObject({ sub: 'backoffice', scope: 'imports:write imports:read' });
    expect(payload.exp! - payload.iat!).toBe(900);
    expect(protectedHeader.kid).toBe(service.jwks().keys[0].kid);
    expect(service.jwks().keys[0]).not.toHaveProperty('d'); // never publish the private part
  });

  it.each([
    ['wrong secret', 'backoffice', 'wrong-secret'],
    ['unknown client', 'nobody', 'backoffice-secret-123'],
  ])('401 invalid_client for %s', async (_c, clientId, clientSecret) => {
    await expect(service.issue({ clientId, clientSecret })).rejects.toThrow(UnauthorizedException);
  });

  it('reuses the existing key file on restart', async () => {
    const kid = decodeProtectedHeader(
      (await service.issue({ clientId: 'backoffice', clientSecret: 'backoffice-secret-123' }))
        .access_token,
    ).kid;
    await service.onModuleInit();
    expect(service.jwks().keys[0].kid).toBe(kid);
  });
});
