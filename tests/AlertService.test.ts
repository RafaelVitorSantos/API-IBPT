import nodemailer from 'nodemailer';
import { AlertService } from '../src/services/AlertService';
import { AuthenticationError, NetworkError, ParsingError } from '../src/types';
import { makeSilentLogger, makeTestConfig } from './testUtils';

jest.mock('nodemailer');

describe('AlertService', () => {
  it('não está configurado quando SMTP_HOST/ALERT_EMAIL_TO não estão definidos', () => {
    const config = makeTestConfig();
    const service = new AlertService(config, makeSilentLogger());

    expect(service.estaConfigurado()).toBe(false);
  });

  it('apenas loga um aviso (sem lançar erro) ao alertar sem estar configurado', async () => {
    const config = makeTestConfig();
    const logger = makeSilentLogger();
    const service = new AlertService(config, logger);

    await expect(service.enviarAlertaExcessoDeExecucoes(7, 5, '2026-07')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('não está configurado'));
  });

  it('envia o e-mail via SMTP quando SMTP_HOST e ALERT_EMAIL_TO estão configurados', async () => {
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: 'abc' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: sendMailMock });

    const config = makeTestConfig({
      smtpHost: 'smtp.exemplo.com',
      smtpUser: 'usuario@exemplo.com',
      smtpPassword: 'senha',
      alertEmailTo: 'admin@exemplo.com',
    });
    const logger = makeSilentLogger();
    const service = new AlertService(config, logger);

    expect(service.estaConfigurado()).toBe(true);

    await service.enviarAlertaExcessoDeExecucoes(7, 5, '2026-07');

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const argumentos = sendMailMock.mock.calls[0][0];
    expect(argumentos.to).toBe('admin@exemplo.com');
    expect(argumentos.subject).toContain('7/5');
  });

  it('loga o erro (sem lançar) se o envio via SMTP falhar', async () => {
    const sendMailMock = jest.fn().mockRejectedValue(new Error('SMTP indisponível'));
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: sendMailMock });

    const config = makeTestConfig({ smtpHost: 'smtp.exemplo.com', alertEmailTo: 'admin@exemplo.com' });
    const logger = makeSilentLogger();
    const service = new AlertService(config, logger);

    await expect(service.enviarAlertaExcessoDeExecucoes(7, 5, '2026-07')).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('SMTP indisponível'));
  });
  it('cria o transporte SMTP com timeouts explícitos, para um SMTP morto não segurar o fluxo de importação', () => {
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: jest.fn() });

    new AlertService(makeTestConfig({ smtpHost: 'smtp.exemplo.com' }), makeSilentLogger());

    // sem isso valeriam os padrões do nodemailer: 30s de greeting, 2min de
    // conexão e 10min de socket — tempo em que o IBPTService fica travado
    const opcoes = (nodemailer.createTransport as jest.Mock).mock.calls[0][0];
    expect(opcoes.connectionTimeout).toBeLessThanOrEqual(15_000);
    expect(opcoes.greetingTimeout).toBeLessThanOrEqual(15_000);
    expect(opcoes.socketTimeout).toBeLessThanOrEqual(15_000);
  });

  describe('notificações de importação', () => {
    function comSmtp() {
      const sendMailMock = jest.fn().mockResolvedValue({ messageId: 'abc' });
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail: sendMailMock });
      const config = makeTestConfig({ smtpHost: 'smtp.exemplo.com', alertEmailTo: 'admin@exemplo.com' });
      return { sendMailMock, service: new AlertService(config, makeSilentLogger()) };
    }

    it('o aviso de sucesso traz a versão e o caminho no corpo, e a versão no assunto', async () => {
      const { sendMailMock, service } = comSmtp();

      await service.enviarAvisoImportacaoConcluida('26.2.A', '/app/tables/26.2.A');

      const { subject, text } = sendMailMock.mock.calls[0][0];
      expect(subject).toContain('26.2.A');
      expect(text).toContain('/app/tables/26.2.A');
      expect(text).toContain('concluída com sucesso');
    });

    it('o alerta de falha traz o tipo, a mensagem e uma causa provável acionável', async () => {
      const { sendMailMock, service } = comSmtp();

      await service.enviarAlertaFalhaNaImportacao(new AuthenticationError('credenciais recusadas'));

      const { subject, text } = sendMailMock.mock.calls[0][0];
      expect(subject).toContain('FALHA');
      expect(text).toContain('AuthenticationError');
      expect(text).toContain('credenciais recusadas');
      expect(text).toContain('IBPT_EMAIL/IBPT_PASSWORD');
    });

    it.each([
      ['NetworkError', new NetworkError('timeout'), 'saída de rede bloqueada'],
      ['ParsingError', new ParsingError('html inesperado'), 'layout do site mudou'],
    ])('explica a causa provável conforme o tipo do erro (%s)', async (_rotulo, erro, trechoEsperado) => {
      const { sendMailMock, service } = comSmtp();

      await service.enviarAlertaFalhaNaImportacao(erro);

      expect(sendMailMock.mock.calls[0][0].text).toContain(trechoEsperado);
    });

    it('não lança e não envia nada quando o SMTP não está configurado', async () => {
      const logger = makeSilentLogger();
      const service = new AlertService(makeTestConfig(), logger);

      await expect(service.enviarAvisoImportacaoConcluida('26.2.A', '/tables/26.2.A')).resolves.toBeUndefined();
      await expect(service.enviarAlertaFalhaNaImportacao(new Error('x'))).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('não está configurado'));
    });
  });
});
