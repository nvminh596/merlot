import { RequestMethod, Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { ProblemDetailsFilter } from '../filters/problem-details.filter';

export const API_PREFIX = 'api/v1';

/** Same HTTP pipeline for every service: pino logger, helmet, RFC 7807 errors, /api/v1 prefix. */
export async function bootstrapService(appModule: Type<unknown>): Promise<void> {
  const app = await NestFactory.create(appModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.use(helmet());
  app.useGlobalFilters(new ProblemDetailsFilter());
  // Health and RFC 8615 well-known URIs (JWKS) live at the root by convention.
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: '.well-known/jwks.json', method: RequestMethod.GET },
    ],
  });
  // OpenAPI at /docs (outside the /api/v1 prefix); authorize with a token from auth-service.
  const openApi = new DocumentBuilder()
    .setTitle('Bank Reconciliation API')
    .setVersion('1')
    .addBearerAuth()
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, openApi));
  app.enableShutdownHooks();
  await app.listen(app.get(ConfigService).getOrThrow<number>('PORT'));
}
