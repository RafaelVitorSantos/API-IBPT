import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DownloadService } from '../src/services/DownloadService';
import { DownloadError, NetworkError, VersionAlreadyExistsError, type HttpSession } from '../src/types';
import * as extractUtils from '../src/utils/extract';
import { makeSilentLogger, makeTempDir, makeTestConfig } from './testUtils';

function makeSession(overrides: Partial<HttpSession> = {}): HttpSession {
  return {
    get: jest.fn(),
    post: jest.fn(),
    ...overrides,
  } as unknown as HttpSession;
}

function createFixtureZip(): string {
  const zip = new AdmZip();
  zip.addFile('SP.csv', Buffer.from('UF;NCM;Aliquota\nSP;12345678;18.5\n', 'utf-8'));
  zip.addFile('RJ.csv', Buffer.from('UF;NCM;Aliquota\nRJ;12345678;20.0\n', 'utf-8'));

  const fixtureDir = makeTempDir('ibpt-fixture-');
  const zipPath = path.join(fixtureDir, 'fixture.zip');
  zip.writeZip(zipPath);
  return zipPath;
}

describe('DownloadService', () => {
  it('detecta corretamente se uma versão já foi baixada', () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new DownloadService(makeSession(), config, logger);

    expect(service.versionAlreadyDownloaded('26.1.L')).toBe(false);

    fs.mkdirSync(path.join(config.tablesPath, '26.1.L'), { recursive: true });
    expect(service.versionAlreadyDownloaded('26.1.L')).toBe(true);
  });

  it('baixa o arquivo ZIP salvando-o em downloads/VERSAO.zip', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const fakeZipContent = Buffer.from('conteudo-zip-simulado');

    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: Readable.from(fakeZipContent) }),
    });

    const service = new DownloadService(session, config, logger);
    const destPath = await service.downloadZip('https://s3.exemplo.com/26.1.L.zip', '26.1.L');

    expect(destPath).toBe(path.join(config.downloadPath, '26.1.L.zip'));
    expect(fs.readFileSync(destPath)).toEqual(fakeZipContent);
  });

  it('lança NetworkError quando o download falha', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const session = makeSession({
      get: jest.fn().mockRejectedValue(new Error('timeout')),
    });

    const service = new DownloadService(session, config, logger);

    await expect(service.downloadZip('https://s3.exemplo.com/26.1.L.zip', '26.1.L')).rejects.toThrow(NetworkError);
  });

  it('extrai o ZIP criando um arquivo CSV por UF', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new DownloadService(makeSession(), config, logger);

    const zipPath = createFixtureZip();
    const destDir = await service.extractZip(zipPath, '26.1.L');

    expect(destDir).toBe(path.join(config.tablesPath, '26.1.L'));
    expect(fs.readFileSync(path.join(destDir, 'SP.csv'), 'utf-8')).toContain('SP;12345678;18.5');
    expect(fs.readFileSync(path.join(destDir, 'RJ.csv'), 'utf-8')).toContain('RJ;12345678;20.0');
  });

  it('não baixa novamente uma versão já existente (VersionAlreadyExistsError)', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    fs.mkdirSync(path.join(config.tablesPath, '26.1.L'), { recursive: true });

    const session = makeSession();
    const service = new DownloadService(session, config, logger);

    await expect(service.downloadAndExtract('https://s3.exemplo.com/26.1.L.zip', '26.1.L')).rejects.toThrow(
      VersionAlreadyExistsError,
    );
    expect(session.get).not.toHaveBeenCalled();
  });

  it('baixa e extrai com sucesso uma versão nova de ponta a ponta', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const zipPath = createFixtureZip();
    const zipBuffer = fs.readFileSync(zipPath);

    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: Readable.from(zipBuffer) }),
    });

    const service = new DownloadService(session, config, logger);
    const destDir = await service.downloadAndExtract('https://s3.exemplo.com/26.1.L.zip', '26.1.L');

    expect(fs.existsSync(path.join(destDir, 'SP.csv'))).toBe(true);
    expect(fs.existsSync(path.join(config.downloadPath, '26.1.L.zip'))).toBe(true);
  });

  it('aceita o download quando o tamanho recebido bate exatamente com o cabeçalho Content-Length', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const conteudo = Buffer.from('conteudo-completo-e-correto');

    const session = makeSession({
      get: jest.fn().mockResolvedValue({
        data: Readable.from(conteudo),
        headers: { 'content-length': String(conteudo.length) },
      }),
    });

    const service = new DownloadService(session, config, logger);
    const destPath = await service.downloadZip('https://s3.exemplo.com/26.1.L.zip', '26.1.L');

    expect(fs.readFileSync(destPath)).toEqual(conteudo);
  });

  it('detecta download incompleto: rejeita e remove o arquivo quando o tamanho recebido diverge do Content-Length', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const conteudoTruncado = Buffer.from('conteudo-truncado-pela-metade');

    const session = makeSession({
      get: jest.fn().mockResolvedValue({
        data: Readable.from(conteudoTruncado),
        headers: { 'content-length': String(conteudoTruncado.length + 5000) },
      }),
    });

    const service = new DownloadService(session, config, logger);

    await expect(service.downloadZip('https://s3.exemplo.com/26.1.L.zip', '26.1.L')).rejects.toThrow(DownloadError);
    expect(fs.existsSync(path.join(config.downloadPath, '26.1.L.zip'))).toBe(false);
  });

  it('detecta download vazio: rejeita e remove um arquivo de 0 bytes', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();

    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: Readable.from(Buffer.alloc(0)) }),
    });

    const service = new DownloadService(session, config, logger);

    await expect(service.downloadZip('https://s3.exemplo.com/26.1.L.zip', '26.1.L')).rejects.toThrow(DownloadError);
    expect(fs.existsSync(path.join(config.downloadPath, '26.1.L.zip'))).toBe(false);
  });

  it('rejeita a extração de um arquivo que não é um ZIP válido (corrompido), sem deixar tables/VERSAO/ para trás', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new DownloadService(makeSession(), config, logger);

    const fixtureDir = makeTempDir('ibpt-corrupt-zip-');
    const corruptZipPath = path.join(fixtureDir, 'corrompido.zip');
    fs.writeFileSync(corruptZipPath, 'isto nao e um arquivo zip valido, apenas texto de um download interrompido');

    await expect(service.extractZip(corruptZipPath, '26.1.L')).rejects.toThrow(DownloadError);

    // Extração atômica: uma falha não deve deixar tables/26.1.L/ (nem
    // diretório temporário algum) para trás — senão versionAlreadyDownloaded
    // passaria a considerar essa versão "já baixada" para sempre, incompleta.
    expect(fs.existsSync(path.join(config.tablesPath, '26.1.L'))).toBe(false);
    const restante = fs.existsSync(config.tablesPath) ? fs.readdirSync(config.tablesPath) : [];
    expect(restante).toEqual([]);
  });

  it('rejeita a extração de um ZIP estruturalmente válido porém sem nenhum arquivo dentro, sem deixar tables/VERSAO/ para trás', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new DownloadService(makeSession(), config, logger);

    const fixtureDir = makeTempDir('ibpt-empty-zip-');
    const emptyZipPath = path.join(fixtureDir, 'vazio.zip');
    new AdmZip().writeZip(emptyZipPath);

    await expect(service.extractZip(emptyZipPath, '26.1.L')).rejects.toThrow(DownloadError);
    expect(fs.existsSync(path.join(config.tablesPath, '26.1.L'))).toBe(false);
  });

  it('nunca deixa uma pasta tables/VERSAO/ parcialmente extraída visível, mesmo se a extração falhar no meio', async () => {
    // Simula uma falha a meio caminho da extração real (ex.: disco cheio no
    // arquivo 15 de 27 do ZIP): extractZipFile escreve um arquivo no
    // diretório temporário recebido e então lança. Como a extração agora
    // acontece nesse diretório temporário e só é movida para
    // tables/VERSAO/ depois de confirmada, nada parcial deve aparecer no
    // destino final — e o temporário deve ser removido.
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new DownloadService(makeSession(), config, logger);
    const zipPath = createFixtureZip();

    let tempDirRecebido = '';
    const extractSpy = jest.spyOn(extractUtils, 'extractZipFile').mockImplementation((_zipPath, destino) => {
      tempDirRecebido = destino;
      fs.mkdirSync(destino, { recursive: true });
      fs.writeFileSync(path.join(destino, 'SP.csv'), 'conteudo-parcial-antes-da-falha');
      throw new Error('ENOSPC: disco cheio simulado no meio da extração');
    });

    await expect(service.extractZip(zipPath, '26.1.L')).rejects.toThrow(DownloadError);

    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(tempDirRecebido).not.toBe(path.join(config.tablesPath, '26.1.L'));
    expect(fs.existsSync(tempDirRecebido)).toBe(false); // temporário limpo após a falha
    expect(fs.existsSync(path.join(config.tablesPath, '26.1.L'))).toBe(false); // destino final nunca criado
  });
});
