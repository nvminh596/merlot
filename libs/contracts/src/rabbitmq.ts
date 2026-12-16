import { RabbitMQModule, RabbitMQQueueConfig } from '@golevelup/nestjs-rabbitmq';
import { ConfigService } from '@nestjs/config';
import * as Joi from 'joi';
import { DEAD_LETTER_EXCHANGE, EXCHANGE } from './messages';

/** Env keys for services on the bus; merge with `baseEnvSchema.keys(messagingEnvKeys)`. */
export const messagingEnvKeys = {
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .required(),
};

/**
 * `@RabbitSubscribe` options for a durable quorum queue bound to `routingKeys`. Quorum queues
 * count redeliveries (`x-delivery-count`); past `deliveryLimit` the broker dead-letters the
 * message to `<name>.dlq` instead of redelivering it forever (D11). The subscriber declares the
 * queue itself (idempotent with identical args), so startup works against a fresh broker.
 */
export const quorumSubscription = (name: string, routingKeys: string[], deliveryLimit: number) => ({
  exchange: EXCHANGE,
  routingKey: routingKeys,
  queue: name,
  queueOptions: {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': deliveryLimit,
      'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE,
      'x-dead-letter-routing-key': name,
    },
  },
});

/** The parking queue for messages a quorum queue gave up on; inspect/replay by hand. */
export const deadLetterQueue = (name: string): RabbitMQQueueConfig => ({
  name: `${name}.dlq`,
  exchange: DEAD_LETTER_EXCHANGE,
  routingKey: name,
  options: { durable: true, arguments: { 'x-queue-type': 'quorum' } },
});

/** Connection + exchanges for one service; `queues` declares queues nobody consumes (DLQs). */
export const createRabbitModule = (queues: RabbitMQQueueConfig[], prefetchCount = 10) =>
  RabbitMQModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (config: ConfigService) => ({
      uri: config.getOrThrow<string>('RABBITMQ_URL'),
      exchanges: [
        { name: EXCHANGE, type: 'topic', options: { durable: true } },
        { name: DEAD_LETTER_EXCHANGE, type: 'topic', options: { durable: true } },
      ],
      queues,
      prefetchCount,
      // Start (and serve HTTP/health) even if the broker is down; the manager reconnects.
      connectionInitOptions: { wait: false },
    }),
  });
