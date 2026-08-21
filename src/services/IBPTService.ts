import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { extractUltimaVersaoDisponivel } from '../parser/HistoryParser';
import {
  AuthenticationError,
  NetworkError,
  VersionAlreadyExistsError,
  type FluxoResultado,
  type HttpSession,
} from '../types';
import { findLatestVersion, listTablesForVersion, listVersions, resolveTableFilePath } from '../utils/files';
import { AlertService } from './AlertService';
import { AuthService, extractVerificationToken, isRedirectedToLoginPage, resolveFinalUrl } from './AuthService';
import { DownloadService } from './DownloadService';
import { HistoryService } from './HistoryService';
import { UsageTracker } from './UsageTracker';

// campo "Estados" do formulário de Solicitar é multi-select obrigatório;
// sempre pedimos a tabela completa, todas as UFs de uma vez
const TODAS_AS_UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
  'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
];

// orquestra o fluxo inteiro: login -> solicitação -> histórico -> download -> extração
export class IBPTService {
  private fluxoEmAndamento: Promise<FluxoResultado> | null = null;

  constructor(
    private readonly session: HttpSession,
    private readonly authService: AuthService,
    private readonly historyService: HistoryService,
    private readonly downloadService: DownloadService,
    private readonly usageTracker: UsageTracker,
    private readonly alertService: AlertService,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  // se já tem um fluxo rodando (agendador e /download disparando ao mesmo
  // tempo, por exemplo), reusa a mesma promise em vez de duplicar
  async executarFluxoCompleto(): Promise<FluxoResultado> {
    if (this.fluxoEmAndamento) {
      this.logger.info('Fluxo completo já em andamento; reaproveitando a execução corrente em vez de iniciar uma nova.');
      return this.fluxoEmAndamento;
    }

    // notifica na fronteira pública, não dentro de executarFluxoInterno: lá
    // dentro uma AuthenticationError ainda pode virar retry bem-sucedido, e
    // avisar de falha ali mandaria e-mail de um erro que se resolveu sozinho.
    this.fluxoEmAndamento = this.executarFluxoInterno()
      .then(async (resultado) => {
        // "baixado: false" é o caso de versão igual — operação normal, sem e-mail
        if (resultado.baixado && resultado.caminho) {
          await this.alertService.enviarAvisoImportacaoConcluida(resultado.version, resultado.caminho);
        }
        return resultado;
      })
      .catch(async (error: unknown) => {
        // idem: versão já existente localmente não é falha
        if (!(error instanceof VersionAlreadyExistsError)) {
          await this.alertService.enviarAlertaFalhaNaImportacao(error);
        }
        throw error;
      })
      .finally(() => {
        this.fluxoEmAndamento = null;
      });

    return this.fluxoEmAndamento;
  }

  listarVersoes(): string[] {
    return listVersions(this.config.tablesPath);
  }

  obterUltimaVersao(): string | null {
    return findLatestVersion(this.config.tablesPath);
  }

  listarTabelasDaVersao(version: string): string[] {
    return listTablesForVersion(this.config.tablesPath, version);
  }

  obterCaminhoArquivoTabela(version: string, uf: string): string | null {
    return resolveTableFilePath(this.config.tablesPath, version, uf);
  }

  estaAutenticado(): boolean {
    return this.authService.isAuthenticated();
  }

  // compara a "última versão disponível" da página de Solicitar com a que
  // já temos salva; se forem iguais, não solicita nada. Se a sessão expirou
  // (comum no agendador diário — sessão ASP.NET não aguenta 24h), reloga e
  // tenta de novo uma vez só; se o login dessa tentativa já falhou, não
  // adianta insistir com as mesmas credenciais
  private async executarFluxoInterno(forcarNovoLogin = false): Promise<FluxoResultado> {
    const start = Date.now();
    const realizaLoginNestaTentativa = forcarNovoLogin || !this.authService.isAuthenticated();

    try {
      if (realizaLoginNestaTentativa) {
        await this.authService.login();
      }

      const url = this.buildSolicitarUrl();
      const paginaHtml = await this.fetchSolicitarPage(url);
      const versaoDisponivel = extractUltimaVersaoDisponivel(paginaHtml);
      const versaoLocalMaisRecente = findLatestVersion(this.config.tablesPath);

      if (versaoDisponivel && versaoDisponivel === versaoLocalMaisRecente) {
        this.logger.info(
          `A versão mais recente disponível no portal (${versaoDisponivel}) já foi baixada anteriormente. Nada a fazer.`,
        );
        return { version: versaoDisponivel, baixado: false };
      }

      // só conta solicitação real; a checagem de versão acima é leve e não entra nessa conta
      await this.usageTracker.registrarExecucaoReal();

      await this.enviarSolicitacao(url, paginaHtml);
      const { version, downloadUrl } = await this.historyService.waitForDownloadLink();

      return await this.baixarSeNecessario(version, downloadUrl, start);
    } catch (error) {
      if (error instanceof AuthenticationError && !realizaLoginNestaTentativa) {
        this.logger.warn(
          `Sessão expirada detectada durante o fluxo (${error.message}). Reautenticando e tentando novamente.`,
        );
        return this.executarFluxoInterno(true);
      }

      const cause = error instanceof Error ? error.message : String(error);
      this.logger.error(`Falha na execução do fluxo completo: ${cause}`);
      throw error;
    }
  }

  private async baixarSeNecessario(version: string, downloadUrl: string, start: number): Promise<FluxoResultado> {
    try {
      const caminho = await this.downloadService.downloadAndExtract(downloadUrl, version);
      this.logger.info(`Fluxo completo executado com sucesso para a versão ${version} em ${Date.now() - start}ms.`);
      return { version, baixado: true, caminho };
    } catch (error) {
      if (error instanceof VersionAlreadyExistsError) {
        this.logger.info(`Versão ${version} já está disponível localmente. Nenhuma ação necessária.`);
        return { version, baixado: false };
      }
      throw error;
    }
  }

  // o portal exige cnpj na query string (sem isso, redireciona pra /Empresa
  // sem avisar), e o POST precisa de "Estados" + "FinalidadeArquivo" —
  // faltando qualquer um, a solicitação é rejeitada sem erro visível e
  // nunca entra na fila de geração
  private async enviarSolicitacao(url: string, paginaHtml: string): Promise<void> {
    const start = Date.now();
    const token = extractVerificationToken(paginaHtml);

    const form = new URLSearchParams();
    form.set('__RequestVerificationToken', token);
    for (const uf of TODAS_AS_UFS) {
      form.append('Estados', uf);
    }
    form.set('FinalidadeArquivo', 'Tabela');

    let response;
    try {
      response = await this.session.post(url, form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new NetworkError(`Falha ao solicitar a geração da tabela (/TabelaAliquota/Solicitar). Causa: ${cause}`);
    }

    if (isRedirectedToLoginPage(resolveFinalUrl(response))) {
      throw new AuthenticationError(
        'A sessão expirou ou não está mais autenticada: o portal redirecionou o POST de /TabelaAliquota/Solicitar para a tela de login.',
      );
    }

    this.logger.info(`Solicitação de geração enviada para o CNPJ ${this.config.cnpj} em ${Date.now() - start}ms.`);
  }

  private buildSolicitarUrl(): string {
    return `${this.config.baseUrl}/TabelaAliquota/Solicitar?cnpj=${this.config.cnpj}`;
  }

  private async fetchSolicitarPage(url: string): Promise<string> {
    let response;
    try {
      response = await this.session.get<string>(url);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new NetworkError(`Falha ao carregar a página de solicitação de tabela. Causa: ${cause}`);
    }

    if (isRedirectedToLoginPage(resolveFinalUrl(response))) {
      throw new AuthenticationError(
        'A sessão expirou ou não está mais autenticada: o portal redirecionou /TabelaAliquota/Solicitar para a tela de login.',
      );
    }

    return response.data;
  }
}
