import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { CoreModule } from '@app/common';
import { ClientsRepository } from './clients/clients.repository';
import { authEnvSchema } from './config/auth-env.schema';
import { AUTH_DB } from './database/db';
import { TokenController } from './token/token.controller';
import { TokenService } from './token/token.service';

@Module({
  imports: [
    CoreModule.forRoot({ serviceName: 'auth-service', envSchema: authEnvSchema, db: AUTH_DB }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        { ttl: 60_000, limit: config.getOrThrow<number>('TOKEN_RATE_LIMIT_PER_MINUTE') },
      ],
    }),
  ],
  controllers: [TokenController],
  providers: [ClientsRepository, TokenService],
})
export class AppModule {}
