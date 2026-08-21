import nodemailer, { type Transporter } from 'nodemailer';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { AuthenticationError, DownloadError, HistoryTimeoutError, NetworkError, ParsingError } from '../types';

// traduz o tipo do erro numa causa provável e acionável — sem isso o e-mail
// chegaria só com a mensagem técnica, que raramente diz o que fazer
function explicarCausa(error: unknown): string {
  if (error instanceof AuthenticationError) {
    return 'Login recusado pelo portal. Credenciais (IBPT_EMAIL/IBPT_PASSWORD) alteradas, expiradas ou conta bloqueada.';
  }
  if (error instanceof HistoryTimeoutError) {
    return 'A solicitação foi aceita, mas o portal não disponibilizou o arquivo dentro do tempo limite. Pode ser fila longa ou geração travada do lado do IBPT.';
  }
  if (error instanceof NetworkError) {
    return 'Falha de rede ao falar com o portal. Pode ser o portal fora do ar, DNS, ou saída de rede bloqueada no servidor.';
  }
  if (error instanceof ParsingError) {
    return 'A página do portal veio num formato inesperado. Provavelmente o layout do site mudou e o parser precisa ser ajustado.';
  }
  if (error instanceof DownloadError) {
    return 'O link da tabela foi obtido, mas o download ou a extração do ZIP falhou. Verifique espaço em disco e permissões nas pastas downloads/ e tables/.';
  }
  return 'Erro não categorizado. Veja o stack trace em logs/error.log.';
}

// Os padrões do nodemailer são 30s de greeting, 2min de conexão e 10min de
// socket. Como o envio é aguardado dentro do fluxo de importação, um SMTP
// inalcançável (porta 587 bloqueada pelo provedor é o caso comum) seguraria
// o fluxo junto — e a trava de concorrência do IBPTService fica latchada
// enquanto isso. 10s é folgado para um SMTP saudável e curto para um morto.
const TIMEOUT_SMTP_MS = 10_000;

// envia alerta por e-mail via SMTP. Sem SMTP_HOST ou ALERT_EMAIL_TO, fica
// desativado e só loga — é um recurso auxiliar, não pode derrubar o
// processo principal por estar mal configurado ou fora do ar
export class AlertService {
  private readonly transporter: Transporter | null;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.transporter = config.smtpHost
      ? nodemailer.createTransport({
          host: config.smtpHost,
          port: config.smtpPort,
          secure: config.smtpSecure,
          auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword } : undefined,
          connectionTimeout: TIMEOUT_SMTP_MS,
          greetingTimeout: TIMEOUT_SMTP_MS,
          socketTimeout: TIMEOUT_SMTP_MS,
        })
      : null;
  }

  estaConfigurado(): boolean {
    return this.transporter !== null && !!this.config.alertEmailTo;
  }

  // dispara quando as execuções reais (login + solicitação) passam do
  // limite mensal — pode ser chave vazada, ou a comparação de versão
  // falhando em algum caso
  async enviarAlertaExcessoDeExecucoes(execucoes: number, limite: number, mesReferencia: string): Promise<void> {
    await this.enviar(
      `[ibpt-downloader] Limite mensal de execuções excedido (${execucoes}/${limite})`,
      [
        `O ibpt-downloader executou o fluxo completo (login + solicitação real no portal De Olho no Imposto) ${execucoes} vezes em ${mesReferencia}, ultrapassando o limite configurado de ${limite} (MONTHLY_EXECUTION_LIMIT).`,
        '',
        'Isso pode indicar:',
        '- Uso indevido do endpoint GET /download (ex.: chave de API vazada);',
        '- Um problema na comparação entre a versão disponível no portal e a última já baixada, que deveria evitar solicitações repetidas quando não há nada novo.',
        '',
        'Verifique os logs do servidor (logs/combined.log) para identificar a origem das chamadas.',
      ].join('\n'),
      `Alerta de excesso de execuções mensais (${execucoes}/${limite})`,
    );
  }

  // confirmação de importação bem-sucedida. Só dispara quando uma tabela nova
  // foi de fato baixada e extraída — "não havia versão nova" é operação
  // normal e não gera e-mail, senão a caixa de entrada viraria ruído diário.
  async enviarAvisoImportacaoConcluida(version: string, caminho: string): Promise<void> {
    await this.enviar(
      `[ibpt-downloader] Nova tabela IBPT importada: versão ${version}`,
      [
        'A importação automática da tabela IBPT foi concluída com sucesso.',
        '',
        `Versão:     ${version}`,
        `Local:      ${caminho}`,
        `Data/hora:  ${this.agoraFormatado()}`,
        '',
        `As tabelas já estão disponíveis na API, em GET /latest e GET /tables/${version}/{UF}.`,
      ].join('\n'),
      `Aviso de importação concluída (versão ${version})`,
    );
  }

  // falha real da importação. Quem chama é que decide o que é "real": o caso
  // de não haver versão nova nunca chega aqui.
  async enviarAlertaFalhaNaImportacao(error: unknown): Promise<void> {
    const mensagem = error instanceof Error ? error.message : String(error);
    const tipo = error instanceof Error ? error.constructor.name : 'Desconhecido';

    await this.enviar(
      '[ibpt-downloader] FALHA na importação da tabela IBPT',
      [
        'A importação automática da tabela IBPT falhou e nenhuma tabela nova foi obtida.',
        '',
        `Tipo:       ${tipo}`,
        `Mensagem:   ${mensagem}`,
        `Data/hora:  ${this.agoraFormatado()}`,
        '',
        `Causa provável: ${explicarCausa(error)}`,
        '',
        'A API continua no ar servindo a última versão já baixada. O agendador tentará de novo no próximo disparo (dias 1 a 10 do mês, por padrão).',
        '',
        'Detalhes completos em logs/error.log.',
      ].join('\n'),
      `Alerta de falha na importação (${tipo})`,
    );
  }

  // usa o mesmo fuso do agendador; sem isso o horário no e-mail sairia em UTC
  // dentro do container e não bateria com o log que a pessoa vai conferir
  private agoraFormatado(): string {
    return new Date().toLocaleString('pt-BR', { timeZone: this.config.schedulerTimezone });
  }

  // envio central: nunca lança, e sem SMTP configurado só registra no log
  private async enviar(assunto: string, corpo: string, descricaoParaLog: string): Promise<void> {
    if (!this.estaConfigurado() || !this.transporter) {
      this.logger.warn(
        `${descricaoParaLog}: e-mail não enviado porque o alerta não está configurado ` +
          '(defina SMTP_HOST e ALERT_EMAIL_TO no .env para receber notificações).',
      );
      return;
    }

    const remetente = this.config.alertEmailFrom ?? this.config.smtpUser ?? this.config.alertEmailTo!;

    try {
      await this.transporter.sendMail({ from: remetente, to: this.config.alertEmailTo, subject: assunto, text: corpo });
      this.logger.info(`${descricaoParaLog}: e-mail enviado para ${this.config.alertEmailTo}.`);
    } catch (erroEnvio) {
      const cause = erroEnvio instanceof Error ? erroEnvio.message : String(erroEnvio);
      this.logger.error(`${descricaoParaLog}: falha ao enviar o e-mail. Causa: ${cause}`);
    }
  }
}
