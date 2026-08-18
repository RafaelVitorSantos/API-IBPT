import fs from 'node:fs';
import path from 'node:path';
import { AlertService } from '../src/services/AlertService';
import { UsageTracker } from '../src/services/UsageTracker';
import { makeSilentLogger, makeTempDir, makeTestConfig } from './testUtils';

function makeStatePath(): string {
  return path.join(makeTempDir('ibpt-uso-mensal-'), 'uso-mensal.json');
}

describe('UsageTracker', () => {
  it('começa em 0 e incrementa a cada execução registrada', async () => {
    const config = makeTestConfig();
    const alertService = new AlertService(config, makeSilentLogger());
    const statePath = makeStatePath();
    const tracker = new UsageTracker(statePath, 5, alertService, makeSilentLogger());

    await tracker.registrarExecucaoReal();
    await tracker.registrarExecucaoReal();

    const estado = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    expect(estado.execucoes).toBe(2);
  });

  it('dispara o alerta exatamente uma vez ao ultrapassar o limite, mesmo com execuções adicionais depois', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const alertService = new AlertService(config, logger);
    const alertSpy = jest.spyOn(alertService, 'enviarAlertaExcessoDeExecucoes').mockResolvedValue(undefined);

    const statePath = makeStatePath();
    const tracker = new UsageTracker(statePath, 2, alertService, logger);

    await tracker.registrarExecucaoReal();
    await tracker.registrarExecucaoReal();
    expect(alertSpy).not.toHaveBeenCalled();

    await tracker.registrarExecucaoReal();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(3, 2, expect.any(String));

    await tracker.registrarExecucaoReal();
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it('reinicia a contagem quando o estado salvo é de um mês anterior', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const alertService = new AlertService(config, logger);
    const alertSpy = jest.spyOn(alertService, 'enviarAlertaExcessoDeExecucoes').mockResolvedValue(undefined);

    const statePath = makeStatePath();
    fs.writeFileSync(statePath, JSON.stringify({ mes: '2020-01', execucoes: 99, alertaEnviado: true }), 'utf-8');

    const tracker = new UsageTracker(statePath, 5, alertService, logger);
    await tracker.registrarExecucaoReal();

    const estado = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    expect(estado.execucoes).toBe(1);
    expect(estado.alertaEnviado).toBe(false);
    expect(estado.mes).not.toBe('2020-01');
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('não lança mesmo se o arquivo de estado não puder ser gravado', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const alertService = new AlertService(config, logger);
    // Caminho com caractere nulo é inválido em qualquer sistema de arquivos.
    const statePathInvalido = 'C:/impossivel\0/uso-mensal.json';
    const tracker = new UsageTracker(statePathInvalido, 5, alertService, logger);

    await expect(tracker.registrarExecucaoReal()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});
