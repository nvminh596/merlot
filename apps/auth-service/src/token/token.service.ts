import { Injectable, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JSONWebKeySet, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { hashClientSecret, verifyClientSecret } from '../clients/client-secret';
import { ClientsRepository } from '../clients/clients.repository';
import { ClientCredentials } from './client-credentials';
import { loadSigningKey, SigningKey } from './signing-key';

/** RFC 6749 §5.1 successful response. */
export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
}

@Injectable()
export class TokenService implements OnModuleInit {
  private key: SigningKey;
  // Verified against when the client is unknown, so response time does not reveal valid client ids.
  private dummyHash: Promise<string>;

  constructor(
    private readonly clients: ClientsRepository,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.key = await loadSigningKey(
      this.config.getOrThrow('JWT_PRIVATE_KEY_FILE'),
      this.config.getOrThrow('JWT_GENERATE_KEY'),
    );
    this.dummyHash = hashClientSecret(randomUUID());
    await this.clients.upsert(this.config.getOrThrow('SEED_CLIENTS'));
  }

  jwks(): JSONWebKeySet {
    return { keys: [this.key.publicJwk] };
  }

  async issue({ clientId, clientSecret }: ClientCredentials): Promise<TokenResponse> {
    const client = await this.clients.findActive(clientId);
    const valid = await verifyClientSecret(
      clientSecret,
      client?.secretHash ?? (await this.dummyHash),
    );
    if (!client || !valid) throw new UnauthorizedException('invalid_client');

    const ttl = this.config.getOrThrow<number>('JWT_TTL_SECONDS');
    const scope = client.scopes.join(' ');
    const accessToken = await new SignJWT({ scope })
      .setProtectedHeader({ alg: 'RS256', kid: this.key.kid, typ: 'at+jwt' })
      .setIssuer(this.config.getOrThrow('JWT_ISSUER'))
      .setAudience(this.config.getOrThrow('JWT_AUDIENCE'))
      .setSubject(client.clientId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${ttl}s`)
      .sign(this.key.privateKey);

    return { access_token: accessToken, token_type: 'Bearer', expires_in: ttl, scope };
  }
}
