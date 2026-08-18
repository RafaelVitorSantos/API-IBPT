import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttpSession } from '../src/services/AuthService';

/**
 * Testes de integração REAIS (sem nenhum mock de HTTP): usam a função
 * createHttpSession() de produção — axios real + axios-cookiejar-support
 * real + tough-cookie real — contra um servidor HTTP local, para provar
 * que o CookieJar de fato persiste e reenvia cookies (ex.: um cookie de
 * sessão nos moldes de ASP.NET_SessionId) e que redirects são seguidos
 * automaticamente. Os demais testes do projeto mockam HttpSession
 * diretamente e por isso nunca exercitam esse mecanismo de fato.
 */
describe('createHttpSession — integração real com servidor HTTP local', () => {
  let server: http.Server;
  let baseUrl: string;
  let receivedCookieHeaders: Array<string | undefined>;

  beforeEach((done) => {
    receivedCookieHeaders = [];

    server = http.createServer((req, res) => {
      receivedCookieHeaders.push(req.headers.cookie);

      if (req.url === '/set-cookie') {
        res.setHeader('Set-Cookie', 'ASP.NET_SessionId=sessao-de-teste-123; Path=/; HttpOnly');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('cookie definido');
        return;
      }

      if (req.url === '/redirect-me') {
        res.writeHead(302, { Location: '/destino' });
        res.end();
        return;
      }

      if (req.url === '/destino') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('destino final');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });

    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
      done();
    });
  });

  afterEach((done) => {
    server.close(() => done());
  });

  it('mantém o cookie recebido (ex.: ASP.NET_SessionId) no CookieJar e o reenvia automaticamente na requisição seguinte', async () => {
    const session = createHttpSession();

    await session.get(`${baseUrl}/set-cookie`);
    expect(receivedCookieHeaders[0]).toBeUndefined();

    await session.get(`${baseUrl}/qualquer-rota`);
    expect(receivedCookieHeaders[1]).toContain('ASP.NET_SessionId=sessao-de-teste-123');
  });

  it('cada sessão criada por createHttpSession() tem seu próprio CookieJar isolado', async () => {
    const sessionA = createHttpSession();
    const sessionB = createHttpSession();

    await sessionA.get(`${baseUrl}/set-cookie`);
    await sessionB.get(`${baseUrl}/qualquer-rota`);

    expect(receivedCookieHeaders[1]).toBeUndefined();
  });

  it('segue redirects automaticamente e preserva os cookies através do redirect', async () => {
    const session = createHttpSession();
    await session.get(`${baseUrl}/set-cookie`);

    const response = await session.get(`${baseUrl}/redirect-me`);

    expect(response.status).toBe(200);
    expect(response.data).toBe('destino final');
    expect(response.request?.res?.responseUrl).toBe(`${baseUrl}/destino`);

    const [, cookieNaRequisicaoQueRedireciona, cookieNoDestinoFinal] = receivedCookieHeaders;
    expect(cookieNaRequisicaoQueRedireciona).toContain('ASP.NET_SessionId=sessao-de-teste-123');
    expect(cookieNoDestinoFinal).toContain('ASP.NET_SessionId=sessao-de-teste-123');
  });
});
