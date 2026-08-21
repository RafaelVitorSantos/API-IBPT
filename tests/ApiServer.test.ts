import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { createApiServer } from '../src/ApiServer';
import type { AppConfig } from '../src/config';
import { AuthService } from '../src/services/AuthService';
import { DownloadService } from '../src/services/DownloadService';
import { HistoryService } from '../src/services/HistoryService';
import { IBPTService } from '../src/services/IBPTService';
import {
  AuthenticationError,
  DownloadError,
  HistoryTimeoutError,
  NetworkError,
  ParsingError,
  VersionAlreadyExistsError,
  type HttpSession,
} from '../src/types';
import { makeAlertService, makeSilentLogger, makeTableDownloadTracker, makeTestConfig, makeUsageTracker } from './testUtils';

function makeSession(): HttpSession {
  return { get: jest.fn(), post: jest.fn() } as unknown as HttpSession;
}

function makeIbptService(config: AppConfig): IBPTService {
  const session = makeSession();
  const logger = makeSilentLogger();
  const authService = new AuthService(session, config, logger);
  const historyService = new HistoryService(session, config, logger);
  const downloadService = new DownloadService(session, config, logger);
  const usageTracker = makeUsageTracker(config, logger);
  const alertService = makeAlertService(config, logger);
  return new IBPTService(session, authService, historyService, downloadService, usageTracker, alertService, config, logger);
}

describe('ApiServer', () => {
  it('GET /health responde 200 com status ok e o campo autenticado', async () => {
    const config = makeTestConfig();
    const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body).toHaveProperty('autenticado', false);
  });

  it('rota inexistente retorna 404 com corpo JSON', async () => {
    const config = makeTestConfig();
    const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

    const response = await request(app).get('/rota-que-nao-existe');

    expect(response.status).toBe(404);
    expect(response.body.error).toContain('Rota não encontrada');
  });

  it('mapeia AuthenticationError lançada por /download para HTTP 401', async () => {
    const config = makeTestConfig();
    const ibptService = makeIbptService(config);
    jest.spyOn(ibptService, 'executarFluxoCompleto').mockRejectedValue(new AuthenticationError('credenciais inválidas'));

    const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
    const response = await request(app).get('/download');

    expect(response.status).toBe(401);
  });

  it('GET /tables/:version/:uf preserva o nome real do arquivo no Content-Disposition', async () => {
    const config = makeTestConfig();
    const versionDir = path.join(config.tablesPath, '26.1.L');
    fs.mkdirSync(versionDir, { recursive: true });
    const nomeReal = 'TabelaIBPTaxSP26.1.L.csv';
    fs.writeFileSync(path.join(versionDir, nomeReal), 'codigo;descricao\n123;Produto\n');

    const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));
    const response = await request(app).get('/tables/26.1.L/SP');

    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain(`filename="${nomeReal}"`);
  });

  describe('GET /latest', () => {
    it('responde 200 com a versão mais recente e seus arquivos, quando existe alguma versão baixada', async () => {
      const config = makeTestConfig();
      const versionDir = path.join(config.tablesPath, '26.1.L');
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'codigo;descricao\n1;a\n');

      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/latest');

      expect(response.status).toBe(200);
      expect(response.body.version).toBe('26.1.L');
      expect(response.body.arquivos).toEqual(['TabelaIBPTaxSP26.1.L.csv']);
    });
  });

  describe('GET /tables/:version', () => {
    it('responde 400 quando o parâmetro de versão é inválido (vazio)', async () => {
      const config = makeTestConfig();
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      // Barra dupla faz o Express tratar :version como vazio.
      const response = await request(app).get('/tables//');

      expect([400, 404]).toContain(response.status);
    });

    it('responde 404 quando a versão não existe', async () => {
      const config = makeTestConfig();
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const response = await request(app).get('/tables/26.9.Z');

      expect(response.status).toBe(404);
    });

    it('responde 200 com os arquivos da versão quando ela existe', async () => {
      const config = makeTestConfig();
      const versionDir = path.join(config.tablesPath, '26.1.L');
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'codigo;descricao\n1;a\n');

      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/tables/26.1.L');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ version: '26.1.L', arquivos: ['TabelaIBPTaxSP26.1.L.csv'] });
    });
  });

  describe('GET /tables/:version/:uf', () => {
    it('responde 400 quando o parâmetro de UF não tem exatamente 2 caracteres', async () => {
      const config = makeTestConfig();
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const response = await request(app).get('/tables/26.1.L/SAO');

      expect(response.status).toBe(400);
    });

    it('responde 404 quando a UF não existe na versão', async () => {
      const config = makeTestConfig();
      const versionDir = path.join(config.tablesPath, '26.1.L');
      fs.mkdirSync(versionDir, { recursive: true });

      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/tables/26.1.L/ZZ');

      expect(response.status).toBe(404);
    });

    it('define Cache-Control de longa duração, já que o conteúdo de uma versão+UF nunca muda', async () => {
      const config = makeTestConfig();
      const versionDir = path.join(config.tablesPath, '26.1.L');
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'codigo;descricao\n1;a\n');

      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/tables/26.1.L/SP');

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('public, max-age=2592000, immutable');
    });

    it('bloqueia com 429 (sem servir o arquivo) ao atingir o teto mensal global de downloads', async () => {
      const config = makeTestConfig({ monthlyTableDownloadLimit: 2 });
      const versionDir = path.join(config.tablesPath, '26.1.L');
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'codigo;descricao\n1;a\n');
      fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxRJ26.1.L.csv'), 'codigo;descricao\n1;a\n');

      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const primeira = await request(app).get('/tables/26.1.L/SP');
      const segunda = await request(app).get('/tables/26.1.L/RJ'); // conta contra a mesma cota, UF diferente
      const terceira = await request(app).get('/tables/26.1.L/SP');

      expect(primeira.status).toBe(200);
      expect(segunda.status).toBe(200);
      expect(terceira.status).toBe(429);
      expect(terceira.body.error).toContain('Limite mensal de downloads de tabelas atingido');
    });
  });

  describe('mapeamento de erros de domínio para status HTTP em GET /download', () => {
    it.each([
      [new VersionAlreadyExistsError('já existe'), 409],
      [new HistoryTimeoutError('tempo esgotado'), 504],
      [new ParsingError('html inesperado'), 502],
      [new NetworkError('falha de rede'), 502],
      [new DownloadError('falha no download'), 502],
      [new Error('erro genérico não mapeado'), 500],
    ])('%p -> HTTP %i', async (erro, statusEsperado) => {
      const config = makeTestConfig();
      const ibptService = makeIbptService(config);
      jest.spyOn(ibptService, 'executarFluxoCompleto').mockRejectedValue(erro);

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/download');

      expect(response.status).toBe(statusEsperado);
      expect(response.body.error).toBe(erro.message);
    });
  });

  describe('rate limit (global, restritivo) em GET /download', () => {
    it('permite até o máximo configurado de chamadas dentro da janela, e bloqueia a partir daí com 429', async () => {
      const config = makeTestConfig({ downloadRateLimitMax: 2, downloadRateLimitWindowMinutes: 60 });
      const ibptService = makeIbptService(config);
      const executarSpy = jest
        .spyOn(ibptService, 'executarFluxoCompleto')
        .mockResolvedValue({ version: '26.1.L', baixado: false });

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));

      const primeira = await request(app).get('/download');
      const segunda = await request(app).get('/download');
      const terceira = await request(app).get('/download');

      expect(primeira.status).toBe(200);
      expect(segunda.status).toBe(200);
      expect(terceira.status).toBe(429);
      expect(terceira.body.error).toContain('Limite de chamadas a /download excedido');
      expect(executarSpy).toHaveBeenCalledTimes(2); // a 3ª nem chega a executar o fluxo
    });

    it('o rate limit específico de /download ainda se aplica mesmo com o ADMIN_KEY correto em toda chamada', async () => {
      const config = makeTestConfig({ adminKey: 'chave-admin', downloadRateLimitMax: 1, downloadRateLimitWindowMinutes: 60 });
      const ibptService = makeIbptService(config);
      jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });
      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));

      const primeira = await request(app).get('/download').set('x-api-key', 'chave-admin');
      const segunda = await request(app).get('/download').set('x-api-key', 'chave-admin');

      expect(primeira.status).toBe(200);
      expect(segunda.status).toBe(429);
    });

    it('não afeta as rotas de leitura, mesmo com o limite de /download esgotado', async () => {
      const config = makeTestConfig({ downloadRateLimitMax: 1, downloadRateLimitWindowMinutes: 60 });
      const ibptService = makeIbptService(config);
      jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));

      await request(app).get('/download');
      const segundaDownload = await request(app).get('/download');
      const versoes = await request(app).get('/versions');

      expect(segundaDownload.status).toBe(429);
      expect(versoes.status).toBe(200);
    });
  });

  describe('rate limit por IP nos endpoints de leitura', () => {
    it('permite até o máximo configurado por IP e bloqueia com 429 a partir daí', async () => {
      const config = makeTestConfig({ readRateLimitMax: 2, readRateLimitWindowMinutes: 60 });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const primeira = await request(app).get('/versions');
      const segunda = await request(app).get('/versions');
      const terceira = await request(app).get('/versions');

      expect(primeira.status).toBe(200);
      expect(segunda.status).toBe(200);
      expect(terceira.status).toBe(429);
      expect(terceira.body.error).toContain('Muitas requisições');
    });

    it('a cota é compartilhada entre endpoints de leitura diferentes (mesmo IP, mesmo limite)', async () => {
      const config = makeTestConfig({ readRateLimitMax: 2, readRateLimitWindowMinutes: 60 });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const versoes = await request(app).get('/versions');
      const latest = await request(app).get('/latest');
      const tabelas = await request(app).get('/tables');

      expect(versoes.status).toBe(200);
      expect(latest.status).toBe(404); // sem versões em disco, mas conta na cota mesmo assim
      expect(tabelas.status).toBe(429); // 3ª requisição de leitura, independente da rota
    });

    it('não é afetado pelo rate limit específico (global) de /download, que é independente', async () => {
      const config = makeTestConfig({
        readRateLimitMax: 60,
        readRateLimitWindowMinutes: 15,
        downloadRateLimitMax: 1,
        downloadRateLimitWindowMinutes: 60,
      });
      const ibptService = makeIbptService(config);
      jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });
      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));

      await request(app).get('/download');
      const segundaDownload = await request(app).get('/download');
      const versoes = await request(app).get('/versions');

      expect(segundaDownload.status).toBe(429); // esgotou o limite específico de /download
      expect(versoes.status).toBe(200); // rate limit de leitura (60/15min) nem chegou perto de esgotar
    });
  });

  describe('proteção por ADMIN_KEY em GET /download (além do login geral)', () => {
    it('funciona sem nenhum header quando nem API_KEYS nem ADMIN_KEY estão configurados (padrão)', async () => {
      const config = makeTestConfig();
      const ibptService = makeIbptService(config);
      jest
        .spyOn(ibptService, 'executarFluxoCompleto')
        .mockResolvedValue({ version: '26.1.L', baixado: true, caminho: '/tables/26.1.L' });

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/download');

      expect(response.status).toBe(200);
      expect(response.body.version).toBe('26.1.L');
    });

    it('retorna 401 sem o header x-api-key quando ADMIN_KEY está configurada, sem executar o fluxo', async () => {
      const config = makeTestConfig({ adminKey: 'segredo-123' });
      const ibptService = makeIbptService(config);
      const executarSpy = jest.spyOn(ibptService, 'executarFluxoCompleto');

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/download');

      expect(response.status).toBe(401);
      expect(executarSpy).not.toHaveBeenCalled();
    });

    it('retorna 401 quando a chave informada está errada', async () => {
      const config = makeTestConfig({ adminKey: 'segredo-123' });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const response = await request(app).get('/download').set('x-api-key', 'chave-errada');

      expect(response.status).toBe(401);
    });

    it('permite a chamada quando o ADMIN_KEY informado está correto', async () => {
      const config = makeTestConfig({ adminKey: 'segredo-123' });
      const ibptService = makeIbptService(config);
      jest.spyOn(ibptService, 'executarFluxoCompleto').mockResolvedValue({ version: '26.1.L', baixado: false });

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/download').set('x-api-key', 'segredo-123');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ version: '26.1.L', baixado: false });
    });

    it('um login comum de API_KEYS não é suficiente para acessar /download sem o ADMIN_KEY', async () => {
      const config = makeTestConfig({
        apiKeys: [{ login: 'joao', chave: 'chave-do-joao' }],
        adminKey: 'chave-admin-separada',
      });
      const ibptService = makeIbptService(config);
      const executarSpy = jest.spyOn(ibptService, 'executarFluxoCompleto');

      const app = createApiServer(ibptService, config, makeSilentLogger(), makeTableDownloadTracker(config));
      const response = await request(app).get('/download').set('x-api-key', 'chave-do-joao');

      expect(response.status).toBe(401);
      expect(executarSpy).not.toHaveBeenCalled();
    });
  });

  describe('GET /health é isento de login e de rate limit (healthcheck do container)', () => {
    it('responde 200 sem x-api-key mesmo com API_KEYS e ADMIN_KEY configurados', async () => {
      const config = makeTestConfig({
        apiKeys: [{ login: 'joao', chave: 'chave-do-joao' }],
        adminKey: 'chave-admin',
      });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const response = await request(app).get('/health');

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('ok');
    });

    it('não consome a cota de leitura nem é bloqueado por ela', async () => {
      const config = makeTestConfig({ readRateLimitMax: 1, readRateLimitWindowMinutes: 60 });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      // esgota a cota de leitura com um endpoint comum
      await request(app).get('/versions');
      expect((await request(app).get('/versions')).status).toBe(429);

      // o healthcheck continua passando mesmo com a cota zerada
      expect((await request(app).get('/health')).status).toBe(200);
      expect((await request(app).get('/health')).status).toBe(200);
    });
  });

  describe('login exigido em toda a API quando API_KEYS/ADMIN_KEY estão configurados', () => {
    it('sem login configurado (padrão), os endpoints de leitura continuam públicos', async () => {
      const config = makeTestConfig();
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const versoes = await request(app).get('/versions');
      expect(versoes.status).toBe(200);
    });

    it('com API_KEYS configurado, endpoints de leitura passam a exigir um login válido (401 sem header)', async () => {
      const config = makeTestConfig({ apiKeys: [{ login: 'joao', chave: 'chave-do-joao' }] });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const semHeader = await request(app).get('/versions');
      const chaveErrada = await request(app).get('/versions').set('x-api-key', 'chave-invalida');

      expect(semHeader.status).toBe(401);
      expect(chaveErrada.status).toBe(401);
    });

    it('com um login válido de API_KEYS, os endpoints de leitura funcionam normalmente', async () => {
      const config = makeTestConfig({ apiKeys: [{ login: 'joao', chave: 'chave-do-joao' }] });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const versoes = await request(app).get('/versions').set('x-api-key', 'chave-do-joao');
      const tabelas = await request(app).get('/tables').set('x-api-key', 'chave-do-joao');

      expect(versoes.status).toBe(200);
      expect(tabelas.status).toBe(200);
    });

    it('o ADMIN_KEY também funciona como login geral para os endpoints de leitura', async () => {
      const config = makeTestConfig({ adminKey: 'chave-admin' });
      const app = createApiServer(makeIbptService(config), config, makeSilentLogger(), makeTableDownloadTracker(config));

      const versoes = await request(app).get('/versions').set('x-api-key', 'chave-admin');

      expect(versoes.status).toBe(200);
    });
  });
});
