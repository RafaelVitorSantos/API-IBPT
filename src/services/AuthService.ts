import axios from 'axios';
import { wrapper } from 'axios-cookiejar-support';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { AuthenticationError, NetworkError, type HttpSession } from '../types';

const VERIFICATION_TOKEN_FIELD = '__RequestVerificationToken';
const LOGIN_FAILURE_HINT = /field-validation-error|e-?mail ou senha inv[aá]lid|usu[aá]rio ou senha inv[aá]lid|credenciais inv[aá]lidas/i;

export function createHttpSession(): HttpSession {
  const jar = new CookieJar();

  return wrapper(
    axios.create({
      jar,
      withCredentials: true,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 400,
      headers: {
        'User-Agent': 'ibpt-downloader/1.0 (+Node.js HTTP client)',
      },
    }),
  );
}

// token anti-forgery padrão de formulário ASP.NET MVC
export function extractVerificationToken(html: string): string {
  const $ = cheerio.load(html);
  const token = $(`input[name="${VERIFICATION_TOKEN_FIELD}"]`).first().attr('value');

  if (!token) {
    throw new AuthenticationError(
      `Não foi possível localizar o campo ${VERIFICATION_TOKEN_FIELD} na página retornada pelo portal.`,
    );
  }

  return token;
}

export interface RedirectAwareResponse {
  data: unknown;
  config?: { url?: string };
  request?: { res?: { responseUrl?: string } };
}

export function resolveFinalUrl(response: RedirectAwareResponse): string {
  return response.request?.res?.responseUrl ?? response.config?.url ?? '';
}

// sessão expirada não vira 401 aqui — o portal só redireciona (HTTP 200)
// pra tela de login, então é a URL final que denuncia
export function isRedirectedToLoginPage(finalUrl: string): boolean {
  return /\/Site\/Entrar/i.test(finalUrl) || /\/Usuario\/Login/i.test(finalUrl);
}

export class AuthService {
  private authenticated = false;

  constructor(
    private readonly session: HttpSession,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  isAuthenticated(): boolean {
    return this.authenticated;
  }

  async login(): Promise<void> {
    const start = Date.now();
    this.logger.info('Iniciando login no portal De Olho no Imposto.');

    const loginPageHtml = await this.fetchLoginPage();
    const token = extractVerificationToken(loginPageHtml);
    const response = await this.submitCredentials(token);

    this.assertLoginSucceeded(response);

    this.authenticated = true;
    this.logger.info(`Login realizado com sucesso em ${Date.now() - start}ms.`);
  }

  private async fetchLoginPage(): Promise<string> {
    try {
      const response = await this.session.get<string>(`${this.config.baseUrl}/Site/Entrar`);
      return response.data;
    } catch (error) {
      throw this.wrapAsNetworkError(error, 'Falha ao carregar a página de login (/Site/Entrar).');
    }
  }

  private async submitCredentials(token: string): Promise<RedirectAwareResponse> {
    const form = new URLSearchParams();
    form.set(VERIFICATION_TOKEN_FIELD, token);
    form.set('Email', this.config.email);
    form.set('Senha', this.config.password);

    try {
      return await this.session.post(`${this.config.baseUrl}/Usuario/Login`, form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
    } catch (error) {
      throw this.wrapAsNetworkError(error, 'Falha ao enviar as credenciais para /Usuario/Login.');
    }
  }

  private assertLoginSucceeded(response: RedirectAwareResponse): void {
    const finalUrl = resolveFinalUrl(response);
    const bodyText = typeof response.data === 'string' ? response.data : '';

    const stillOnLoginForm = isRedirectedToLoginPage(finalUrl);
    const hasValidationError = LOGIN_FAILURE_HINT.test(bodyText);

    if (stillOnLoginForm || hasValidationError) {
      this.authenticated = false;
      throw new AuthenticationError(
        'Falha na autenticação: credenciais inválidas ou o portal recusou o login. Verifique IBPT_EMAIL e IBPT_PASSWORD.',
      );
    }
  }

  private wrapAsNetworkError(error: unknown, message: string): NetworkError {
    const cause = error instanceof Error ? error.message : String(error);
    this.logger.error(`${message} Causa: ${cause}`);
    return new NetworkError(`${message} Causa: ${cause}`);
  }
}
