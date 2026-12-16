import { BadRequestException, UnauthorizedException } from '@nestjs/common';

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

export interface TokenRequestBody {
  grant_type?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
}

/**
 * Reads client credentials per RFC 6749 §2.3.1: HTTP Basic (preferred) or form body, never both.
 * Basic values are form-urlencoded before base64, hence the decodeURIComponent.
 */
export function readClientCredentials(
  authorization: string | undefined,
  body: TokenRequestBody,
): ClientCredentials {
  if (body.grant_type !== 'client_credentials') {
    throw new BadRequestException('unsupported_grant_type: only client_credentials is supported');
  }
  const inBody = body.client_id !== undefined || body.client_secret !== undefined;

  if (authorization?.startsWith('Basic ')) {
    if (inBody)
      throw new BadRequestException('invalid_request: use one client authentication method');
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep > 0) {
      try {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      } catch {
        // malformed percent-encoding falls through to invalid_client
      }
    }
  } else if (typeof body.client_id === 'string' && typeof body.client_secret === 'string') {
    return { clientId: body.client_id, clientSecret: body.client_secret };
  }
  throw new UnauthorizedException('invalid_client');
}
