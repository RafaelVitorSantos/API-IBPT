import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { extractVersionFromUrl, parseHistory } from '../parser/HistoryParser';
import { isRedirectedToLoginPage, resolveFinalUrl } from './AuthService';
import {
  AuthenticationError,
  HistoryTimeoutError,
  NetworkError,
  ParsingError,
  type HistoryEntry,
  type HttpSession,
} from '../types';
import { delay } from '../utils/delay';

const DEFAULT_MAX_WAIT_MS = 30 * 60 * 1000;

export interface DownloadAlvo {
  version: string;
  downloadUrl: string;
}

export class HistoryService {
  constructor(
    private readonly session: HttpSession,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly maxWaitMs: number = DEFAULT_MAX_WAIT_MS,
  ) {}

  async getHistory(): Promise<HistoryEntry[]> {
    const html = await this.fetchHistoryPage();

    try {
      return parseHistory(html);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new ParsingError(`Falha ao interpretar o HTML do histórico de tabelas. Causa: ${cause}`);
    }
  }

  // consulta o histórico a cada CHECK_INTERVAL segundos até aparecer o link de download
  async waitForDownloadLink(): Promise<DownloadAlvo> {
    const intervalMs = this.config.checkIntervalMs;
    const maxAttempts = Math.max(1, Math.ceil(this.maxWaitMs / intervalMs));

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const entries = await this.getHistory();
      const latest = entries[0];

      if (latest?.downloadUrl) {
        const version = this.resolveVersion(latest);
        this.logger.info(`Tabela disponível para download: versão ${version}.`);
        return { version, downloadUrl: latest.downloadUrl };
      }

      this.logger.info(
        `Tabela ainda em processamento (tentativa ${attempt}/${maxAttempts}). Nova verificação em ${intervalMs / 1000}s.`,
      );
      await delay(intervalMs);
    }

    throw new HistoryTimeoutError(
      `Tempo limite excedido aguardando a geração da tabela após ${Math.round(this.maxWaitMs / 60000)} minuto(s).`,
    );
  }

  // cnpj na query string é obrigatório; sem ele o portal manda pra /Empresa
  // e o parser vê uma lista vazia, igual a "nada solicitado ainda"
  private async fetchHistoryPage(): Promise<string> {
    let response;
    try {
      response = await this.session.get<string>(`${this.config.baseUrl}/TabelaAliquota/Historico?cnpj=${this.config.cnpj}`);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new NetworkError(`Falha ao consultar o histórico de tabelas (/TabelaAliquota/Historico). Causa: ${cause}`);
    }

    if (isRedirectedToLoginPage(resolveFinalUrl(response))) {
      throw new AuthenticationError(
        'A sessão expirou ou não está mais autenticada: o portal redirecionou /TabelaAliquota/Historico para a tela de login.',
      );
    }

    return response.data;
  }

  private resolveVersion(entry: HistoryEntry): string {
    if (entry.version && VERSION_FORMAT.test(entry.version)) {
      return entry.version;
    }

    if (entry.downloadUrl) {
      return extractVersionFromUrl(entry.downloadUrl);
    }

    return entry.version;
  }
}

const VERSION_FORMAT = /\d+\.\d+/;
