import fs from 'node:fs';
import path from 'node:path';
import { RetentionService } from '../src/services/RetentionService';
import { makeSilentLogger, makeTestConfig } from './testUtils';

function ajustarDataDeModificacao(caminho: string, data: Date): void {
  fs.utimesSync(caminho, data, data);
}

function mesesAtras(quantidade: number): Date {
  const data = new Date();
  data.setMonth(data.getMonth() - quantidade);
  return data;
}

describe('RetentionService', () => {
  it('remove tables/ e downloads/ de uma versão mais antiga que o limite de retenção', () => {
    const config = makeTestConfig({ retentionMonths: 12 });
    const versionDir = path.join(config.tablesPath, '25.1.A');
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP25.1.A.csv'), 'conteudo-antigo');

    fs.mkdirSync(config.downloadPath, { recursive: true });
    const zipPath = path.join(config.downloadPath, '25.1.A.zip');
    fs.writeFileSync(zipPath, 'zip-antigo');
    ajustarDataDeModificacao(zipPath, mesesAtras(13));

    const service = new RetentionService(config, makeSilentLogger());
    service.limparVersoesAntigas();

    expect(fs.existsSync(versionDir)).toBe(false);
    expect(fs.existsSync(zipPath)).toBe(false);
  });

  it('mantém versões dentro da janela de 12 meses', () => {
    const config = makeTestConfig({ retentionMonths: 12 });
    const versionDir = path.join(config.tablesPath, '26.1.L');
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'conteudo-recente');

    fs.mkdirSync(config.downloadPath, { recursive: true });
    const zipPath = path.join(config.downloadPath, '26.1.L.zip');
    fs.writeFileSync(zipPath, 'zip-recente');
    ajustarDataDeModificacao(zipPath, mesesAtras(6));

    const service = new RetentionService(config, makeSilentLogger());
    service.limparVersoesAntigas();

    expect(fs.existsSync(versionDir)).toBe(true);
    expect(fs.existsSync(zipPath)).toBe(true);
  });

  it('mantém uma versão de exatamente 12 meses atrás (janela rolante, não estritamente "mais que 12")', () => {
    const config = makeTestConfig({ retentionMonths: 12 });
    const versionDir = path.join(config.tablesPath, '25.2.B');
    fs.mkdirSync(versionDir, { recursive: true });

    fs.mkdirSync(config.downloadPath, { recursive: true });
    const zipPath = path.join(config.downloadPath, '25.2.B.zip');
    fs.writeFileSync(zipPath, 'zip-no-limite');
    // Levemente mais recente que o corte de 12 meses (ex.: 11 meses e 29 dias).
    const data = mesesAtras(12);
    data.setDate(data.getDate() + 1);
    ajustarDataDeModificacao(zipPath, data);

    const service = new RetentionService(config, makeSilentLogger());
    service.limparVersoesAntigas();

    expect(fs.existsSync(versionDir)).toBe(true);
  });

  it('usa a data de modificação de tables/VERSAO/ como fallback quando o ZIP não existe mais', () => {
    const config = makeTestConfig({ retentionMonths: 12 });
    const versionDir = path.join(config.tablesPath, '25.1.C');
    fs.mkdirSync(versionDir, { recursive: true });
    ajustarDataDeModificacao(versionDir, mesesAtras(14));
    // Sem ZIP correspondente em downloads/ — força o fallback.

    const service = new RetentionService(config, makeSilentLogger());
    service.limparVersoesAntigas();

    expect(fs.existsSync(versionDir)).toBe(false);
  });

  it('respeita RETENTION_MONTHS customizado (ex.: 1 mês)', () => {
    const config = makeTestConfig({ retentionMonths: 1 });
    const versionDir = path.join(config.tablesPath, '26.0.X');
    fs.mkdirSync(versionDir, { recursive: true });

    fs.mkdirSync(config.downloadPath, { recursive: true });
    const zipPath = path.join(config.downloadPath, '26.0.X.zip');
    fs.writeFileSync(zipPath, 'zip');
    ajustarDataDeModificacao(zipPath, mesesAtras(2));

    const service = new RetentionService(config, makeSilentLogger());
    service.limparVersoesAntigas();

    expect(fs.existsSync(versionDir)).toBe(false);
  });

  it('não lança mesmo se não houver nenhuma versão baixada', () => {
    const config = makeTestConfig();
    const service = new RetentionService(config, makeSilentLogger());

    expect(() => service.limparVersoesAntigas()).not.toThrow();
  });

  it('continua removendo as demais versões mesmo se uma falhar (ex.: sem permissão)', () => {
    const config = makeTestConfig({ retentionMonths: 12 });

    const versaoComFalha = path.join(config.tablesPath, '25.1.D');
    fs.mkdirSync(versaoComFalha, { recursive: true });
    ajustarDataDeModificacao(versaoComFalha, mesesAtras(13));

    const versaoOk = path.join(config.tablesPath, '25.1.E');
    fs.mkdirSync(versaoOk, { recursive: true });
    ajustarDataDeModificacao(versaoOk, mesesAtras(13));

    const logger = makeSilentLogger();
    const service = new RetentionService(config, logger);

    // Simula falha ao remover a primeira versão sem impedir a segunda.
    const fse = require('fs-extra');
    const removeSyncOriginal = fse.removeSync;
    let chamadas = 0;
    jest.spyOn(fse, 'removeSync').mockImplementation((caminho: unknown) => {
      chamadas += 1;
      if (typeof caminho === 'string' && caminho.includes('25.1.D')) {
        throw new Error('permissão negada (simulada)');
      }
      return removeSyncOriginal(caminho);
    });

    expect(() => service.limparVersoesAntigas()).not.toThrow();
    expect(fs.existsSync(versaoOk)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('permissão negada'));

    jest.restoreAllMocks();
  });
});
