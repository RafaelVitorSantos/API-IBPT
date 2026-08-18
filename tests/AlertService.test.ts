import nodemailer from 'nodemailer';
import { AlertService } from '../src/services/AlertService';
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
});
