import { AuthService, extractVerificationToken } from '../src/services/AuthService';
import { AuthenticationError, NetworkError, type HttpSession } from '../src/types';
import { makeSilentLogger, makeTestConfig } from './testUtils';

const LOGIN_PAGE_HTML = `
  <html>
    <body>
      <form>
        <input type="hidden" name="__RequestVerificationToken" value="TOKEN-ABC-123" />
        <input type="email" name="Email" />
        <input type="password" name="Senha" />
      </form>
    </body>
  </html>
`;

function makeSession(overrides: Partial<HttpSession> = {}): HttpSession {
  return {
    get: jest.fn(),
    post: jest.fn(),
    ...overrides,
  } as unknown as HttpSession;
}

describe('extractVerificationToken', () => {
  it('extrai o valor do token de verificação do HTML', () => {
    expect(extractVerificationToken(LOGIN_PAGE_HTML)).toBe('TOKEN-ABC-123');
  });

  it('lança AuthenticationError quando o campo não existe', () => {
    expect(() => extractVerificationToken('<html><body>sem token</body></html>')).toThrow(AuthenticationError);
  });
});

describe('AuthService', () => {
  const config = makeTestConfig();
  const logger = makeSilentLogger();

  it('autentica com sucesso quando o portal redireciona para fora da tela de login', async () => {
    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: LOGIN_PAGE_HTML, config: {} }),
      post: jest.fn().mockResolvedValue({
        data: '<html>Bem-vindo</html>',
        config: { url: `${config.baseUrl}/Usuario/Login` },
        request: { res: { responseUrl: `${config.baseUrl}/Home/Index` } },
      }),
    });

    const authService = new AuthService(session, config, logger);
    await authService.login();

    expect(authService.isAuthenticated()).toBe(true);
    expect(session.get).toHaveBeenCalledWith(`${config.baseUrl}/Site/Entrar`);

    const postCall = (session.post as jest.Mock).mock.calls[0];
    expect(postCall[0]).toBe(`${config.baseUrl}/Usuario/Login`);
    expect(postCall[1]).toContain('__RequestVerificationToken=TOKEN-ABC-123');
    expect(postCall[1]).toContain(`Email=${encodeURIComponent(config.email)}`);
  });

  it('lança AuthenticationError quando o portal retorna novamente para a tela de login', async () => {
    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: LOGIN_PAGE_HTML, config: {} }),
      post: jest.fn().mockResolvedValue({
        data: '<html>Formulário com erro</html>',
        config: { url: `${config.baseUrl}/Usuario/Login` },
        request: { res: { responseUrl: `${config.baseUrl}/Usuario/Login` } },
      }),
    });

    const authService = new AuthService(session, config, logger);

    await expect(authService.login()).rejects.toThrow(AuthenticationError);
    expect(authService.isAuthenticated()).toBe(false);
  });

  it('lança AuthenticationError quando a página de login não contém o token', async () => {
    const session = makeSession({
      get: jest.fn().mockResolvedValue({ data: '<html>sem formulário</html>', config: {} }),
    });

    const authService = new AuthService(session, config, logger);

    await expect(authService.login()).rejects.toThrow(AuthenticationError);
    expect(session.post).not.toHaveBeenCalled();
  });

  it('lança NetworkError quando a requisição à página de login falha', async () => {
    const session = makeSession({
      get: jest.fn().mockRejectedValue(new Error('ECONNRESET')),
    });

    const authService = new AuthService(session, config, logger);

    await expect(authService.login()).rejects.toThrow(NetworkError);
  });
});
