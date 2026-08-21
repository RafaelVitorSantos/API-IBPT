import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/config';
import type { Logger } from '../src/logger';
import { AlertService } from '../src/services/AlertService';
import { TableDownloadTracker } from '../src/services/TableDownloadTracker';
import { UsageTracker } from '../src/services/UsageTracker';

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    email: 'teste@exemplo.com',
    password: 'senha-teste',
    cnpj: '00000000000000',
    downloadPath: makeTempDir('ibpt-downloads-'),
    tablesPath: makeTempDir('ibpt-tables-'),
    logsPath: makeTempDir('ibpt-logs-'),
    checkIntervalMs: 10,
    apiPort: 3000,
    baseUrl: 'https://portal.teste.com',
    schedulerCron: '0 6 * * *',
    schedulerTimezone: 'America/Sao_Paulo',
    logLevel: 'error',
    apiKeys: [],
    monthlyExecutionLimit: 5,
    smtpPort: 587,
    smtpSecure: false,
    downloadRateLimitMax: 3,
    downloadRateLimitWindowMinutes: 60,
    readRateLimitMax: 50,
    readRateLimitWindowMinutes: 60,
    monthlyTableDownloadLimit: 10000,
    retentionMonths: 12,
    ...overrides,
  };
}

export function makeSilentLogger(): Logger {
  return {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

/** UsageTracker de teste, com estado em um diretório temporário isolado e alerta desconfigurado (sem SMTP). */
export function makeUsageTracker(config: AppConfig, logger: Logger = makeSilentLogger()): UsageTracker {
  const alertService = new AlertService(config, logger);
  const statePath = path.join(makeTempDir('ibpt-uso-mensal-'), 'uso-mensal.json');
  return new UsageTracker(statePath, config.monthlyExecutionLimit, alertService, logger);
}

/** AlertService de teste — sem SMTP configurado, então nunca envia de verdade. */
export function makeAlertService(config: AppConfig, logger: Logger = makeSilentLogger()): AlertService {
  return new AlertService(config, logger);
}

/** TableDownloadTracker de teste, com estado em um diretório temporário isolado. */
export function makeTableDownloadTracker(config: AppConfig, logger: Logger = makeSilentLogger()): TableDownloadTracker {
  const statePath = path.join(makeTempDir('ibpt-downloads-tabelas-'), 'downloads-tabelas-mensal.json');
  return new TableDownloadTracker(statePath, config.monthlyTableDownloadLimit, logger);
}
