import cron from 'node-cron';
import { AuthService } from '../src/services/AuthService';
import { DownloadService } from '../src/services/DownloadService';
import { HistoryService } from '../src/services/HistoryService';
import { IBPTService } from '../src/services/IBPTService';
import { RetentionService } from '../src/services/RetentionService';
import { SchedulerService } from '../src/services/SchedulerService';
import { VersionAlreadyExistsError, type HttpSession } from '../src/types';
import { makeAlertService, makeSilentLogger, makeTestConfig, makeUsageTracker } from './testUtils';

function makeSession(): HttpSession {
  return { get: jest.fn(), post: jest.fn() } as unknown as HttpSession;
}

function makeIbptService(): IBPTService {
  const config = makeTestConfig();
  const logger = makeSilentLogger();
  const session = makeSession();
  const authService = new AuthService(session, config, logger);
  const historyService = new HistoryService(session, config, logger);
  const downloadService = new DownloadService(session, config, logger);
  const usageTracker = makeUsageTracker(config, logger);
  const alertService = makeAlertService(config, logger);
  return new IBPTService(session, authService, historyService, downloadService, usageTracker, alertService, config, logger);
}

function makeRetentionService(): RetentionService {
  return new RetentionService(makeTestConfig(), makeSilentLogger());
}

describe('SchedulerService', () => {
  it('lança erro ao iniciar com uma expressão cron inválida', () => {
    const scheduler = new SchedulerService(
      makeIbptService(),
      makeRetentionService(),
      'isto não é um cron válido',
      'America/Sao_Paulo',
      makeSilentLogger(),
    );
    expect(() => scheduler.start()).toThrow(/inválida/i);
  });

  it('start() registra o agendador com uma expressão válida, e o callback do cron dispara executarVerificacao()', () => {
    const ibptService = makeIbptService();
    const executarSpy = jest
      .spyOn(ibptService, 'executarFluxoCompleto')
      .mockResolvedValue({ version: '26.1.L', baixado: false });
    const logger = makeSilentLogger();
    const scheduler = new SchedulerService(ibptService, makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', logger);
    const scheduleSpy = jest.spyOn(cron, 'schedule');

    scheduler.start();

    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Agendador iniciado'));
    expect(scheduleSpy).toHaveBeenCalledTimes(1);

    // Simula o disparo do cron chamando diretamente o callback registrado,
    // em vez de esperar o horário real — o que node-cron dispara é só
    // `void this.executarVerificacao()`.
    const callbackRegistrado = scheduleSpy.mock.calls[0][1] as () => void;
    callbackRegistrado();

    expect(executarSpy).toHaveBeenCalledTimes(1);

    scheduler.stop();
  });

  it('repassa o fuso configurado ao node-cron, em vez de deixar cair no fuso do sistema', () => {
    const scheduler = new SchedulerService(
      makeIbptService(),
      makeRetentionService(),
      '0 6 1-10 * *',
      'America/Sao_Paulo',
      makeSilentLogger(),
    );
    const scheduleSpy = jest.spyOn(cron, 'schedule');

    scheduler.start();

    // sem o 3º argumento o node-cron compara com o relógio do sistema (UTC
    // no container), e o horário configurado dispararia 3h mais cedo
    expect(scheduleSpy.mock.calls[0][2]).toEqual(
      expect.objectContaining({ timezone: 'America/Sao_Paulo' }),
    );

    scheduler.stop();
  });

  it('stop() encerra a tarefa agendada sem lançar erro', () => {
    const scheduler = new SchedulerService(makeIbptService(), makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', makeSilentLogger());
    scheduler.start();
    expect(() => scheduler.stop()).not.toThrow();
  });

  it('executa o fluxo a cada disparo agendado (a decisão de solicitar ou não é do próprio IBPTService)', async () => {
    const ibptService = makeIbptService();
    const executarSpy = jest
      .spyOn(ibptService, 'executarFluxoCompleto')
      .mockResolvedValue({ version: '26.1.L', baixado: true, caminho: '/tables/26.1.L' });

    const scheduler = new SchedulerService(ibptService, makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', makeSilentLogger());
    await scheduler.executarVerificacao();

    expect(executarSpy).toHaveBeenCalledTimes(1);
  });

  it('loga quando o fluxo conclui sem baixar nada de novo (versão já era a mais recente)', async () => {
    const ibptService = makeIbptService();
    jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });

    const logger = makeSilentLogger();
    const scheduler = new SchedulerService(ibptService, makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', logger);
    await scheduler.executarVerificacao();

    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Nenhuma nova versão'));
  });

  it('trata VersionAlreadyExistsError da execução como conclusão silenciosa, sem lançar', async () => {
    const ibptService = makeIbptService();
    jest.spyOn(ibptService, 'executarFluxoCompleto').mockRejectedValue(new VersionAlreadyExistsError('já existe'));

    const scheduler = new SchedulerService(ibptService, makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', makeSilentLogger());

    await expect(scheduler.executarVerificacao()).resolves.toBeUndefined();
  });

  it('loga erros genéricos da execução sem lançar (agendador nunca derruba o processo)', async () => {
    const ibptService = makeIbptService();
    jest.spyOn(ibptService, 'executarFluxoCompleto').mockRejectedValue(new Error('falha inesperada'));

    const logger = makeSilentLogger();
    const scheduler = new SchedulerService(ibptService, makeRetentionService(), '0 6 1-10 * *', 'America/Sao_Paulo', logger);

    await expect(scheduler.executarVerificacao()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('falha inesperada'));
  });

  it('aciona a limpeza de retenção a cada verificação agendada, independente do resultado do fluxo', async () => {
    const ibptService = makeIbptService();
    jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });

    const retentionService = makeRetentionService();
    const retentionSpy = jest.spyOn(retentionService, 'limparVersoesAntigas').mockImplementation(() => {});

    const scheduler = new SchedulerService(ibptService, retentionService, '0 6 1-10 * *', 'America/Sao_Paulo', makeSilentLogger());
    await scheduler.executarVerificacao();

    expect(retentionSpy).toHaveBeenCalledTimes(1);
  });

  it('não deixa uma falha na limpeza de retenção impedir a verificação agendada', async () => {
    const ibptService = makeIbptService();
    const executarSpy = jest
      .spyOn(ibptService, 'executarFluxoCompleto')
      .mockResolvedValue({ version: '26.1.L', baixado: false });

    const retentionService = makeRetentionService();
    jest.spyOn(retentionService, 'limparVersoesAntigas').mockImplementation(() => {
      throw new Error('disco indisponível durante a limpeza');
    });

    const logger = makeSilentLogger();
    const scheduler = new SchedulerService(ibptService, retentionService, '0 6 1-10 * *', 'America/Sao_Paulo', logger);

    await expect(scheduler.executarVerificacao()).resolves.toBeUndefined();
    expect(executarSpy).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('disco indisponível durante a limpeza'));
  });
});
