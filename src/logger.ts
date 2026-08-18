import path from 'node:path';
import fse from 'fs-extra';
import winston from 'winston';
import type { AppConfig } from './config';

export type Logger = winston.Logger;

export function createLogger(config: AppConfig): Logger {
  fse.ensureDirSync(config.logsPath);

  const logger = winston.createLogger({
    level: config.logLevel,
    format: winston.format.combine(
      winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
      winston.format.errors({ stack: true }),
      winston.format.json(),
    ),
    defaultMeta: { service: 'ibpt-downloader' },
    transports: [
      new winston.transports.File({
        filename: path.join(config.logsPath, 'error.log'),
        level: 'error',
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
      }),
      new winston.transports.File({
        filename: path.join(config.logsPath, 'combined.log'),
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
      }),
    ],
  });

  logger.add(
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const extra = { ...meta };
          delete extra.service;
          const rest = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : '';
          return `[${timestamp}] ${level}: ${message}${rest}`;
        }),
      ),
    }),
  );

  return logger;
}
