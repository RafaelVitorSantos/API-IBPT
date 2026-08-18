import fs from 'node:fs';
import path from 'node:path';
import { AuthService } from '../src/services/AuthService';
import { DownloadService } from '../src/services/DownloadService';
import { HistoryService } from '../src/services/HistoryService';
import { IBPTService } from '../src/services/IBPTService';
import { AuthenticationError, VersionAlreadyExistsError, type HttpSession } from '../src/types';
import { makeSilentLogger, makeTestConfig, makeUsageTracker } from './testUtils';

const SOLICITAR_PAGE_HTML = `
  <html><body>
    <form>
      <input type="hidden" name="__RequestVerificationToken" value="TOKEN-XYZ" />
    </form>
  </body></html>
`;

const paginaComVersaoDisponivel = (versao: string): string => `
  <html><body>
    <form>
      <input type="hidden" name="__RequestVerificationToken" value="TOKEN-XYZ" />
    </form>
    <span class="float-left">Última versão disponível: <strong>${versao}</strong></span>
  </body></html>
`;

function makeSession(overrides: Partial<HttpSession> = {}): HttpSession {
  return {
    get: jest.fn().mockResolvedValue({ data: SOLICITAR_PAGE_HTML }),
    post: jest.fn().mockResolvedValue({ data: 'ok' }),
    ...overrides,
  } as unknown as HttpSession;
}

describe('IBPTService', () => {
  const config = makeTestConfig();
  const logger = makeSilentLogger();
  const usageTracker = makeUsageTracker(config, logger);

  it('solicita a geração da tabela enviando o CNPJ na URL e os campos corretos do formulário real', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockResolvedValue({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });
    jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);
    await service.executarFluxoCompleto();

    const urlEsperada = `${config.baseUrl}/TabelaAliquota/Solicitar?cnpj=${config.cnpj}`;
    expect(session.get).toHaveBeenCalledWith(urlEsperada);
    const postCall = (session.post as jest.Mock).mock.calls[0];
    expect(postCall[0]).toBe(urlEsperada);
    expect(postCall[1]).toContain('__RequestVerificationToken=TOKEN-XYZ');
    expect(postCall[1]).toContain('FinalidadeArquivo=Tabela');
    expect(postCall[1]).toContain('Estados=SP');
    expect(postCall[1]).toContain('Estados=RJ');
    // O formulário real não possui campo "Cnpj" no corpo — o CNPJ vai na query string da URL.
    expect(postCall[1]).not.toContain('Cnpj=');
  });

  it('executa o fluxo completo: login, solicitação, histórico e download', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(false);
    const loginSpy = jest.spyOn(authService, 'login').mockResolvedValue(undefined);
    jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockResolvedValue({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });
    const downloadSpy = jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);
    const resultado = await service.executarFluxoCompleto();

    expect(loginSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledWith('https://s3.exemplo.com/26.1.L.zip', '26.1.L');
    expect(resultado).toEqual({ version: '26.1.L', baixado: true, caminho: '/tables/26.1.L' });
  });

  it('não repete o login quando a sessão já está autenticada', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    const loginSpy = jest.spyOn(authService, 'login').mockResolvedValue(undefined);
    jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockResolvedValue({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });
    jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);
    await service.executarFluxoCompleto();

    expect(loginSpy).not.toHaveBeenCalled();
  });

  it('retorna baixado=false, sem lançar erro, quando a versão já existe', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockResolvedValue({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });
    jest
      .spyOn(downloadService, 'downloadAndExtract')
      .mockRejectedValue(new VersionAlreadyExistsError('já existe'));

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);
    const resultado = await service.executarFluxoCompleto();

    expect(resultado).toEqual({ version: '26.1.L', baixado: false });
  });

  it('lança AuthenticationError quando a página de Solicitar é redirecionada para a tela de login (sessão expirada)', async () => {
    // O login (primeira chamada de get/post) usa o mesmo mock e "sucede"
    // (não há indício de redirecionamento na resposta de login), deixando
    // authService.isAuthenticated()=true; a chamada seguinte a
    // /TabelaAliquota/Solicitar, feita dentro do próprio fluxo, é que
    // detecta o redirecionamento para a tela de login.
    const session = makeSession({
      get: jest.fn().mockResolvedValue({
        data: SOLICITAR_PAGE_HTML,
        config: { url: `${config.baseUrl}/TabelaAliquota/Solicitar` },
        request: { res: { responseUrl: `${config.baseUrl}/Site/Entrar?ReturnUrl=%2FTabelaAliquota%2FSolicitar` } },
      }),
    });
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);
    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);

    await expect(service.executarFluxoCompleto()).rejects.toThrow(AuthenticationError);
  });

  it('reautentica automaticamente e tenta novamente quando a sessão expira em pleno fluxo (isAuthenticated=true obsoleto), sem propagar o erro', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    const loginSpy = jest.spyOn(authService, 'login').mockResolvedValue(undefined);

    const waitForDownloadLinkSpy = jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockRejectedValueOnce(new AuthenticationError('sessão expirada'))
      .mockResolvedValueOnce({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });

    jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);
    const resultado = await service.executarFluxoCompleto();

    expect(loginSpy).toHaveBeenCalledTimes(1);
    expect(waitForDownloadLinkSpy).toHaveBeenCalledTimes(2);
    expect(resultado).toEqual({ version: '26.1.L', baixado: true, caminho: '/tables/26.1.L' });
  });

  it('propaga AuthenticationError sem entrar em loop infinito se a sessão continuar inválida mesmo após reautenticar', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    const loginSpy = jest.spyOn(authService, 'login').mockResolvedValue(undefined);
    jest.spyOn(historyService, 'waitForDownloadLink').mockRejectedValue(new AuthenticationError('sessão expirada'));

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);

    await expect(service.executarFluxoCompleto()).rejects.toThrow(AuthenticationError);
    expect(loginSpy).toHaveBeenCalledTimes(1);
  });

  it('protege contra execução concorrente: duas chamadas simultâneas a executarFluxoCompleto reaproveitam a mesma execução em vez de rodar o fluxo duas vezes', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);

    let resolveWait!: (value: { version: string; downloadUrl: string }) => void;
    const waitPromise = new Promise<{ version: string; downloadUrl: string }>((resolve) => {
      resolveWait = resolve;
    });
    const waitSpy = jest.spyOn(historyService, 'waitForDownloadLink').mockReturnValue(waitPromise);
    const downloadSpy = jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);

    const primeira = service.executarFluxoCompleto();
    const segunda = service.executarFluxoCompleto();

    resolveWait({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });

    const [resultado1, resultado2] = await Promise.all([primeira, segunda]);

    expect(waitSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(resultado1).toEqual(resultado2);
  });

  it('permite uma nova execução após a anterior ter terminado (guarda de concorrência não trava o serviço para sempre)', async () => {
    const session = makeSession();
    const authService = new AuthService(session, config, logger);
    const historyService = new HistoryService(session, config, logger);
    const downloadService = new DownloadService(session, config, logger);

    jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
    const waitSpy = jest
      .spyOn(historyService, 'waitForDownloadLink')
      .mockResolvedValue({ version: '26.1.L', downloadUrl: 'https://s3.exemplo.com/26.1.L.zip' });
    jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.1.L');

    const service = new IBPTService(session, authService, historyService, downloadService, usageTracker, config, logger);

    await service.executarFluxoCompleto();
    await service.executarFluxoCompleto();

    expect(waitSpy).toHaveBeenCalledTimes(2);
  });

  describe('checagem da versão disponível antes de solicitar (corrige o caso de meses com mais de uma versão nova)', () => {
    it('não solicita nada quando a versão disponível no portal já é a mesma já baixada localmente', async () => {
      const configLocal = makeTestConfig();
      fs.mkdirSync(path.join(configLocal.tablesPath, '26.1.L'), { recursive: true });

      const session = makeSession({
        get: jest.fn().mockResolvedValue({ data: paginaComVersaoDisponivel('26.1.L') }),
      });
      const authService = new AuthService(session, configLocal, logger);
      const historyService = new HistoryService(session, configLocal, logger);
      const downloadService = new DownloadService(session, configLocal, logger);
      const localUsageTracker = makeUsageTracker(configLocal, logger);
      const registrarSpy = jest.spyOn(localUsageTracker, 'registrarExecucaoReal');
      const waitSpy = jest.spyOn(historyService, 'waitForDownloadLink');

      jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);

      const service = new IBPTService(
        session,
        authService,
        historyService,
        downloadService,
        localUsageTracker,
        configLocal,
        logger,
      );
      const resultado = await service.executarFluxoCompleto();

      expect(resultado).toEqual({ version: '26.1.L', baixado: false });
      expect(session.post).not.toHaveBeenCalled();
      expect(waitSpy).not.toHaveBeenCalled();
      expect(registrarSpy).not.toHaveBeenCalled();
    });

    it('solicita normalmente quando a versão disponível é diferente da última já baixada', async () => {
      const configLocal = makeTestConfig();
      fs.mkdirSync(path.join(configLocal.tablesPath, '26.1.L'), { recursive: true });

      const session = makeSession({
        get: jest.fn().mockResolvedValue({ data: paginaComVersaoDisponivel('26.2.A') }),
      });
      const authService = new AuthService(session, configLocal, logger);
      const historyService = new HistoryService(session, configLocal, logger);
      const downloadService = new DownloadService(session, configLocal, logger);
      const localUsageTracker = makeUsageTracker(configLocal, logger);
      const registrarSpy = jest.spyOn(localUsageTracker, 'registrarExecucaoReal');

      jest.spyOn(authService, 'isAuthenticated').mockReturnValue(true);
      jest
        .spyOn(historyService, 'waitForDownloadLink')
        .mockResolvedValue({ version: '26.2.A', downloadUrl: 'https://s3.exemplo.com/26.2.A.zip' });
      const downloadSpy = jest.spyOn(downloadService, 'downloadAndExtract').mockResolvedValue('/tables/26.2.A');

      const service = new IBPTService(
        session,
        authService,
        historyService,
        downloadService,
        localUsageTracker,
        configLocal,
        logger,
      );
      const resultado = await service.executarFluxoCompleto();

      expect(session.post).toHaveBeenCalledTimes(1);
      expect(session.get).toHaveBeenCalledTimes(1); // reaproveita a página já buscada, sem GET duplicado
      expect(registrarSpy).toHaveBeenCalledTimes(1);
      expect(downloadSpy).toHaveBeenCalledWith('https://s3.exemplo.com/26.2.A.zip', '26.2.A');
      expect(resultado).toEqual({ version: '26.2.A', baixado: true, caminho: '/tables/26.2.A' });
    });
  });
});
