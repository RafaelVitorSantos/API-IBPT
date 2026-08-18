import { HistoryService } from '../src/services/HistoryService';
import * as HistoryParser from '../src/parser/HistoryParser';
import { AuthenticationError, HistoryTimeoutError, NetworkError, ParsingError, type HttpSession } from '../src/types';
import { makeSilentLogger, makeTestConfig } from './testUtils';

function makeSession(overrides: Partial<HttpSession> = {}): HttpSession {
  return {
    get: jest.fn(),
    post: jest.fn(),
    ...overrides,
  } as unknown as HttpSession;
}

const PROCESSING_HTML = `
  <table><tbody>
    <tr><td>26.1.L</td><td>09/07/2026</td><td><span>Em processamento...</span></td></tr>
  </tbody></table>
`;

const DONE_HTML = `
  <table><tbody>
    <tr><td>26.1.L</td><td>09/07/2026</td>
      <td><a href="https://s3.amazonaws.com/bucket/26.1.L.zip">Download</a></td></tr>
  </tbody></table>
`;

describe('HistoryService', () => {
  it('consulta o histórico e retorna as entradas interpretadas', async () => {
    const config = makeTestConfig();
    const session = makeSession({ get: jest.fn().mockResolvedValue({ data: DONE_HTML }) });
    const service = new HistoryService(session, config, makeSilentLogger());

    const entries = await service.getHistory();

    expect(session.get).toHaveBeenCalledWith(`${config.baseUrl}/TabelaAliquota/Historico?cnpj=${config.cnpj}`);
    expect(entries[0].status).toBe('concluido');
  });

  it('lança NetworkError quando a consulta ao histórico falha', async () => {
    const config = makeTestConfig();
    const session = makeSession({ get: jest.fn().mockRejectedValue(new Error('ECONNRESET')) });
    const service = new HistoryService(session, config, makeSilentLogger());

    await expect(service.getHistory()).rejects.toThrow(NetworkError);
  });

  it('lança ParsingError quando o HTML não pode ser interpretado', async () => {
    const config = makeTestConfig();
    const session = makeSession({ get: jest.fn().mockResolvedValue({ data: DONE_HTML }) });
    const service = new HistoryService(session, config, makeSilentLogger());

    jest.spyOn(HistoryParser, 'parseHistory').mockImplementationOnce(() => {
      throw new Error('HTML inesperado');
    });

    await expect(service.getHistory()).rejects.toThrow(ParsingError);
  });

  it('continua consultando enquanto a tabela estiver em processamento, até obter o link de download', async () => {
    const config = makeTestConfig({ checkIntervalMs: 5 });
    const session = makeSession({
      get: jest
        .fn()
        .mockResolvedValueOnce({ data: PROCESSING_HTML })
        .mockResolvedValueOnce({ data: PROCESSING_HTML })
        .mockResolvedValueOnce({ data: DONE_HTML }),
    });

    const service = new HistoryService(session, config, makeSilentLogger(), 1000);
    const resultado = await service.waitForDownloadLink();

    expect(resultado).toEqual({ version: '26.1.L', downloadUrl: 'https://s3.amazonaws.com/bucket/26.1.L.zip' });
    expect(session.get).toHaveBeenCalledTimes(3);
  });

  it('lança HistoryTimeoutError quando o tempo máximo de espera é excedido', async () => {
    const config = makeTestConfig({ checkIntervalMs: 10 });
    const session = makeSession({ get: jest.fn().mockResolvedValue({ data: PROCESSING_HTML }) });

    const service = new HistoryService(session, config, makeSilentLogger(), 30);
    await expect(service.waitForDownloadLink()).rejects.toThrow(HistoryTimeoutError);
  });

  it('lança AuthenticationError (em vez de aguardar silenciosamente) quando o portal redireciona /TabelaAliquota/Historico para a tela de login por sessão expirada', async () => {
    const config = makeTestConfig();
    const session = makeSession({
      get: jest.fn().mockResolvedValue({
        data: '<html>tela de login, sem tabela de histórico</html>',
        config: { url: `${config.baseUrl}/TabelaAliquota/Historico` },
        request: { res: { responseUrl: `${config.baseUrl}/Site/Entrar?ReturnUrl=%2FTabelaAliquota%2FHistorico` } },
      }),
    });

    const service = new HistoryService(session, config, makeSilentLogger());

    await expect(service.getHistory()).rejects.toThrow(AuthenticationError);
  });
});
