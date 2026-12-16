import { Body, Controller, Get, Header, Headers, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { JSONWebKeySet } from 'jose';
import { readClientCredentials, TokenRequestBody } from './client-credentials';
import { TokenResponse, TokenService } from './token.service';

@Controller()
export class TokenController {
  constructor(private readonly tokens: TokenService) {}

  /** OAuth2 client_credentials grant; accepts form-urlencoded or JSON bodies. */
  @Post('auth/token')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(ThrottlerGuard)
  issue(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: TokenRequestBody = {},
  ): Promise<TokenResponse> {
    return this.tokens.issue(readClientCredentials(authorization, body));
  }

  /** Served outside /api/v1 (see bootstrapService); resource servers cache it. */
  @Get('.well-known/jwks.json')
  @Header('Cache-Control', 'public, max-age=300')
  jwks(): JSONWebKeySet {
    return this.tokens.jwks();
  }
}
