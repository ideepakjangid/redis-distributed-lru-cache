import pino, { type Logger } from 'pino';
import type { LogConfig } from '../config/env.js';

export type AppLogger = Logger;

export function createLogger(config: LogConfig, instanceId: string): AppLogger {
  return pino({
    level: config.level,
    base: {
      service: 'shared-lru-cache',
      instanceId,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'password',
        'redis.password',
        '*.password',
        'REDIS_PASSWORD',
        'headers.authorization',
        'req.headers.authorization',
      ],
      censor: '[REDACTED]',
    },
    ...(config.pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname',
            },
          },
        }
      : {}),
  });
}

export function createSilentLogger(): AppLogger {
  return pino({ level: 'silent' });
}
