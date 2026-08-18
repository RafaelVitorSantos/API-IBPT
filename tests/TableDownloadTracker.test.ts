import fs from 'node:fs';
import path from 'node:path';
import { TableDownloadTracker } from '../src/services/TableDownloadTracker';
import { makeSilentLogger, makeTempDir } from './testUtils';

function makeStatePath(): string {
  return path.join(makeTempDir('ibpt-downloads-tabelas-'), 'downloads-tabelas-mensal.json');
}

describe('TableDownloadTracker', () => {
  it('permite downloads até o limite mensal e persiste o contador em disco', () => {
    const statePath = makeStatePath();
    const tracker = new TableDownloadTracker(statePath, 3, makeSilentLogger());

    expect(tracker.tentarRegistrarDownload()).toBe(true);
    expect(tracker.tentarRegistrarDownload()).toBe(true);
    expect(tracker.tentarRegistrarDownload()).toBe(true);

    const estado = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    expect(estado.downloads).toBe(3);
  });

  it('bloqueia (retorna false) ao ultrapassar o limite mensal, sem incrementar além dele', () => {
    const statePath = makeStatePath();
    const tracker = new TableDownloadTracker(statePath, 2, makeSilentLogger());

    expect(tracker.tentarRegistrarDownload()).toBe(true);
    expect(tracker.tentarRegistrarDownload()).toBe(true);
    expect(tracker.tentarRegistrarDownload()).toBe(false);
    expect(tracker.tentarRegistrarDownload()).toBe(false);

    const estado = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    expect(estado.downloads).toBe(2);
  });

  it('loga um aviso exatamente quando o limite é atingido pela primeira vez', () => {
    const statePath = makeStatePath();
    const logger = makeSilentLogger();
    const tracker = new TableDownloadTracker(statePath, 1, logger);

    tracker.tentarRegistrarDownload();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    tracker.tentarRegistrarDownload();
    expect(logger.warn).toHaveBeenCalledTimes(1); // não loga de novo a cada tentativa bloqueada
  });

  it('reinicia a contagem quando o estado salvo é de um mês anterior', () => {
    const statePath = makeStatePath();
    fs.writeFileSync(statePath, JSON.stringify({ mes: '2020-01', downloads: 999 }), 'utf-8');

    const tracker = new TableDownloadTracker(statePath, 5, makeSilentLogger());
    expect(tracker.tentarRegistrarDownload()).toBe(true);

    const estado = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    expect(estado.downloads).toBe(1);
    expect(estado.mes).not.toBe('2020-01');
  });

  it('permite por padrão (fail-open) se o arquivo de estado não puder ser gravado', () => {
    const logger = makeSilentLogger();
    // Caminho com caractere nulo é inválido em qualquer sistema de arquivos.
    const statePathInvalido = 'C:/impossivel\0/downloads-tabelas-mensal.json';
    const tracker = new TableDownloadTracker(statePathInvalido, 5, logger);

    expect(tracker.tentarRegistrarDownload()).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });
});
