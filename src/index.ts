import path from 'node:path';
import { createApiServer } from './ApiServer';
import { loadConfig } from './config';
import { registerGracefulShutdown } from './gracefulShutdown';
import { createLogger } from './logger';
import { AlertService } from './services/AlertService';
import { AuthService, createHttpSession } from './services/AuthService';
import { DownloadService } from './services/DownloadService';
import { HistoryService } from './services/HistoryService';
import { IBPTService } from './services/IBPTService';
import { RetentionService } from './services/RetentionService';
import { SchedulerService } from './services/SchedulerService';
import { TableDownloadTracker } from './services/TableDownloadTracker';
import { UsageTracker } from './services/UsageTracker';
import { VersionAlreadyExistsError } from './types';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);

  registerGlobalErrorHandlers(logger);

  logger.info('Inicializando ibpt-downloader...');

  const session = createHttpSession();
  const authService = new AuthService(session, config, logger);
  const historyService = new HistoryService(session, config, logger);
  const downloadService = new DownloadService(session, config, logger);
  const alertService = new AlertService(config, logger);
  const usageTracker = new UsageTracker(
    path.join(config.logsPath, 'uso-mensal.json'),
    config.monthlyExecutionLimit,
    alertService,
    logger,
  );
  const ibptService = new IBPTService(
    session,
    authService,
    historyService,
    downloadService,
    usageTracker,
    alertService,
    config,
    logger,
  );
  const retentionService = new RetentionService(config, logger);
  const scheduler = new SchedulerService(
    ibptService,
    retentionService,
    config.schedulerCron,
    config.schedulerTimezone,
    logger,
  );
  const tableDownloadTracker = new TableDownloadTracker(
    path.join(config.logsPath, 'downloads-tabelas-mensal.json'),
    config.monthlyTableDownloadLimit,
    logger,
  );

  logger.info(
    `Retenção de dados: mantendo os últimos ${config.retentionMonths} meses (downloads/ e tables/ mais antigos são removidos automaticamente).`,
  );
  logger.info(
    `Teto mensal de downloads de tabelas (/tables/:version/:uf): ${config.monthlyTableDownloadLimit}/mês, todos os IPs somados.`,
  );
  logger.info(
    alertService.estaConfigurado()
      ? `Alerta por e-mail: ATIVADO (limite de ${config.monthlyExecutionLimit} execuções reais/mês, envia para ${config.alertEmailTo}).`
      : `Alerta por e-mail: DESATIVADO (defina SMTP_HOST e ALERT_EMAIL_TO no .env para receber avisos de uso excessivo).`,
  );

  const app = createApiServer(ibptService, config, logger, tableDownloadTracker);
  const server = app.listen(config.apiPort, () => {
    logger.info(`API REST disponível em http://localhost:${config.apiPort}`);
    logger.info(
      config.apiKeys.length > 0
        ? `Proteção por login: ATIVADA (${config.apiKeys.length} login(s) configurado(s) em API_KEYS, exigidos em toda a API).`
        : 'Proteção por login: DESATIVADA (defina API_KEYS no .env antes de publicar a API — hoje qualquer um acessa sem chave).',
    );
    logger.info(
      config.adminKey
        ? 'Proteção extra em /download: ATIVADA (exige também o ADMIN_KEY).'
        : 'Proteção extra em /download: DESATIVADA (defina ADMIN_KEY no .env para restringir /download só ao administrador).',
    );
  });

  scheduler.start();
  registerGracefulShutdown(server, scheduler, logger);

  try {
    retentionService.limparVersoesAntigas();
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    logger.warn(`Falha na limpeza de retenção inicial (não impede a inicialização). Causa: ${cause}`);
  }

  await executarFluxoInicial(ibptService, logger);
}

// sem isso, uma promise rejeitada sem catch derruba o processo inteiro
function registerGlobalErrorHandlers(logger: ReturnType<typeof createLogger>): void {
  process.on('unhandledRejection', (reason) => {
    const details = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    logger.error(`Promise rejeitada sem tratamento (unhandledRejection): ${details}`);
  });

  process.on('uncaughtException', (error: Error) => {
    logger.error(`Exceção não capturada (uncaughtException): ${error.stack ?? error.message}`);
  });
}

async function executarFluxoInicial(ibptService: IBPTService, logger: ReturnType<typeof createLogger>): Promise<void> {
  try {
    const resultado = await ibptService.executarFluxoCompleto();

    if (resultado.baixado) {
      logger.info(`Execução inicial concluída: versão ${resultado.version} baixada e extraída em ${resultado.caminho}.`);
    } else {
      logger.info(`Execução inicial concluída: versão ${resultado.version} já estava disponível localmente.`);
    }
  } catch (error) {
    if (error instanceof VersionAlreadyExistsError) {
      logger.info('Execução inicial concluída: nenhuma nova versão disponível no momento.');
      return;
    }

    const cause = error instanceof Error ? error.message : String(error);
    logger.error(`Execução inicial falhou: ${cause}. A API REST e o agendador continuam ativos.`);
  }
}

bootstrap().catch((error: unknown) => {
  console.error('Falha crítica ao inicializar o ibpt-downloader:', error);
  process.exit(1);
});
