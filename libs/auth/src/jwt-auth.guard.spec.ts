import { Controller, Get, INestApplication, Req } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { exportJWK, generateKeyPair, JWK, SignJWT } from 'jose';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { AuthenticatedRequest, Scopes } from './jwt-auth.guard';

@Controller()
class ProbeController {
  @Get('read')
  @Scopes('imports:read')
  read(@Req() req: AuthenticatedRequest) {
    return req.client;
  }

  @Get('any')
  @Scopes()
  any() {
    return { ok: true };
  }
}

type Key = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

describe('JwtAuthGuard + @Scopes', () => {
  let app: INestApplication;
  let jwksServer: Server;
  let signingKey: Key;

  const sign = (
    claims: Record<string, unknown> = { scope: 'imports:read imports:write' },
    opts: { key?: Key; kid?: string; exp?: string | number; aud?: string; typ?: string } = {},
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k1', typ: opts.typ ?? 'at+jwt' })
      .setIssuer('bank-recon-auth')
      .setAudience(opts.aud ?? 'bank-recon-api')
      .setSubject('backoffice')
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(opts.key ?? signingKey);

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    signingKey = pair.privateKey;
    const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

    jwksServer = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));
    const { port } = jwksServer.address() as AddressInfo;

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          ignoreEnvFile: true,
          isGlobal: true,
          load: [
            () => ({
              AUTH_JWKS_URL: `http://127.0.0.1:${port}/.well-known/jwks.json`,
              AUTH_ISSUER: 'bank-recon-auth',
              AUTH_AUDIENCE: 'bank-recon-api',
            }),
          ],
        }),
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jwksServer.close();
  });

  const get = (path: string, token?: string) => {
    const r = request(app.getHttpServer()).get(path);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };

  it('200 with a valid token holding the scope, exposing the client', async () => {
    const res = await get('/read', await sign()).expect(200);
    expect(res.body).toEqual({ clientId: 'backoffice', scopes: ['imports:read', 'imports:write'] });
  });

  it('200 on an auth-only route regardless of scopes', async () => {
    await get('/any', await sign({})).expect(200);
  });

  it('403 when the scope is missing', async () => {
    await get('/read', await sign({ scope: 'transactions:read' })).expect(403);
  });

  it.each<[string, () => Promise<string | undefined>]>([
    ['no token', async () => undefined],
    ['garbage token', async () => 'not.a.jwt'],
    ['expired token', () => sign(undefined, { exp: Math.floor(Date.now() / 1000) - 60 })],
    [
      'signed by another key',
      async () => sign(undefined, { key: (await generateKeyPair('RS256')).privateKey }),
    ],
    ['unknown kid', () => sign(undefined, { kid: 'other' })],
    ['wrong audience', () => sign(undefined, { aud: 'someone-else' })],
    ['non access-token typ', () => sign(undefined, { typ: 'JWT' })],
  ])('401 for %s', async (_case, token) => {
    await get('/read', await token()).expect(401);
  });

  it('401 for an unsigned (alg=none) token', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 300;
    const claims = {
      sub: 'x',
      scope: 'imports:read',
      iss: 'bank-recon-auth',
      aud: 'bank-recon-api',
      exp,
    };
    await get('/read', `${b64({ alg: 'none', typ: 'at+jwt' })}.${b64(claims)}.`).expect(401);
  });
});
