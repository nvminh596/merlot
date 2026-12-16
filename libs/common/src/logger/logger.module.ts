import { IncomingMessage, ServerResponse } from 'node:http';
import { ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { CORRELATION_ID_HEADER, resolveCorrelationId } from './correlation-id';

export function createLoggerModule(serviceName: string) {
  return LoggerModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (config: ConfigService) => ({
      pinoHttp: {
        level: config.get<string>('LOG_LEVEL'),
        base: { service: serviceName },
        genReqId: (req: IncomingMessage, res: ServerResponse) => {
          const id = resolveCorrelationId(req.headers[CORRELATION_ID_HEADER]);
          res.setHeader(CORRELATION_ID_HEADER, id);
          return id;
        },
        customAttributeKeys: { reqId: 'correlationId' },
        redact: ['req.headers.authorization', 'req.headers.cookie'],
        autoLogging: { ignore: (req: IncomingMessage) => req.url === '/health' },
        transport:
          config.get('NODE_ENV') === 'development'
            ? { target: 'pino-pretty', options: { singleLine: true } }
            : undefined,
      },
    }),
  });
}
