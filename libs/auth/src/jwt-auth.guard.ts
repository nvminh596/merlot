import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import * as Joi from 'joi';

/** Env keys for services that verify tokens; merge with `baseEnvSchema.keys(authEnvKeys)`. */
export const authEnvKeys = {
  AUTH_JWKS_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .required(),
  AUTH_ISSUER: Joi.string().default('bank-recon-auth'),
  AUTH_AUDIENCE: Joi.string().default('bank-recon-api'),
};

/** The caller, taken from a verified token; `clientId` is the JWT `sub`. */
export interface AuthenticatedClient {
  clientId: string;
  scopes: string[];
}

export type AuthenticatedRequest = { client: AuthenticatedClient };

const SCOPES_KEY = 'auth:required-scopes';

/**
 * Verifies the Bearer JWT offline against auth-service's JWKS (fetched once, cached, re-fetched
 * on an unknown `kid`), then checks the scopes from `@Scopes()`.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly issuer: string;
  private readonly audience: string;

  constructor(
    config: ConfigService,
    private readonly reflector: Reflector,
  ) {
    this.jwks = createRemoteJWKSet(new URL(config.getOrThrow<string>('AUTH_JWKS_URL')), {
      cacheMaxAge: 10 * 60_000,
      cooldownDuration: 30_000,
    });
    this.issuer = config.getOrThrow('AUTH_ISSUER');
    this.audience = config.getOrThrow('AUTH_AUDIENCE');
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme !== 'Bearer' || !token) throw new UnauthorizedException('Missing bearer token');

    let claims: { sub?: string; scope?: unknown };
    try {
      ({ payload: claims } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ['RS256'],
        typ: 'at+jwt',
        requiredClaims: ['sub', 'exp'],
      }));
    } catch (err) {
      // Bad tokens are the caller's fault; an unreachable JWKS is ours and must not look like 401.
      if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)) {
        throw new UnauthorizedException('Invalid or expired token');
      }
      throw new ServiceUnavailableException('Token verification unavailable');
    }

    const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
    Object.assign(req, { client: { clientId: claims.sub!, scopes } satisfies AuthenticatedClient });

    const required =
      this.reflector.getAllAndOverride<string[]>(SCOPES_KEY, [ctx.getHandler(), ctx.getClass()]) ??
      [];
    if (!required.every((s) => scopes.includes(s))) {
      throw new ForbiddenException(`insufficient_scope: requires ${required.join(' ')}`);
    }
    return true;
  }
}

/** Requires a valid token carrying every listed scope. `@Scopes()` alone = authenticated only. */
export const Scopes = (...scopes: string[]) =>
  applyDecorators(SetMetadata(SCOPES_KEY, scopes), UseGuards(JwtAuthGuard));
