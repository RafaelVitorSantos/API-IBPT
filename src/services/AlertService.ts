import nodemailer, { type Transporter } from 'nodemailer';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';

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
    if (!this.estaConfigurado() || !this.transporter) {
      this.logger.warn(
        `Limite mensal de execuções excedido (${execucoes}/${limite} em ${mesReferencia}), mas o alerta por ` +
          'e-mail não está configurado (defina SMTP_HOST e ALERT_EMAIL_TO no .env para receber notificações).',
      );
      return;
    }

    const remetente = this.config.alertEmailFrom ?? this.config.smtpUser ?? this.config.alertEmailTo!;

    try {
      await this.transporter.sendMail({
        from: remetente,
        to: this.config.alertEmailTo,
        subject: `[ibpt-downloader] Limite mensal de execuções excedido (${execucoes}/${limite})`,
        text:
          `O ibpt-downloader executou o fluxo completo (login + solicitação real no portal De Olho no Imposto) ` +
          `${execucoes} vezes em ${mesReferencia}, ultrapassando o limite configurado de ${limite} (MONTHLY_EXECUTION_LIMIT).\n\n` +
          'Isso pode indicar:\n' +
          '- Uso indevido do endpoint GET /download (ex.: chave de API vazada);\n' +
          '- Um problema na comparação entre a versão disponível no portal e a última já baixada, que deveria ' +
          'evitar solicitações repetidas quando não há nada novo.\n\n' +
          'Verifique os logs do servidor (logs/combined.log) para identificar a origem das chamadas.',
      });
      this.logger.info(`Alerta de excesso de execuções mensais enviado por e-mail para ${this.config.alertEmailTo}.`);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.error(`Falha ao enviar e-mail de alerta de excesso de execuções mensais. Causa: ${cause}`);
    }
  }
}
