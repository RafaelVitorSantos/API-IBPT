import { loadConfig } from '../src/config';

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    IBPT_EMAIL: 'teste@exemplo.com',
    IBPT_PASSWORD: 'senha-secreta',
    IBPT_CNPJ: '12345678000199',
    DOWNLOAD_PATH: './downloads',
    CHECK_INTERVAL: '10',
    API_PORT: '3000',
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('carrega com sucesso quando só as variáveis obrigatórias estão presentes', () => {
    const config = loadConfig(baseEnv());

    expect(config.email).toBe('teste@exemplo.com');
    expect(config.cnpj).toBe('12345678000199');
    expect(config.checkIntervalMs).toBe(10_000);
    expect(config.apiPort).toBe(3000);
    expect(config.apiKeys).toEqual([]);
    expect(config.adminKey).toBeUndefined();
    expect(config.smtpHost).toBeUndefined();
  });

  it('usa America/Sao_Paulo como fuso padrão do agendador', () => {
    expect(loadConfig(baseEnv()).schedulerTimezone).toBe('America/Sao_Paulo');
  });

  it('aceita um fuso IANA válido em SCHEDULER_TIMEZONE', () => {
    const config = loadConfig(baseEnv({ SCHEDULER_TIMEZONE: 'America/Manaus' }));
    expect(config.schedulerTimezone).toBe('America/Manaus');
  });

  it('rejeita um fuso inválido no carregamento, em vez de deixar estourar dentro do node-cron no boot', () => {
    expect(() => loadConfig(baseEnv({ SCHEDULER_TIMEZONE: 'Marte/Olympus' }))).toThrow(/SCHEDULER_TIMEZONE/);
  });

  it('não lança erro quando variáveis opcionais estão presentes, porém em branco (exatamente como no .env.example)', () => {
    // Regressão: copiar .env.example para .env e deixar os campos opcionais
    // em branco (SMTP_HOST=, API_KEYS=, etc.) quebrava loadConfig, porque
    // dotenv carrega "CHAVE=" como string vazia, não como ausente, e o
    // schema tratava "" como um valor inválido em vez de "não configurado".
    const config = loadConfig(
      baseEnv({
        API_KEYS: '',
        ADMIN_KEY: '',
        SMTP_HOST: '',
        SMTP_USER: '',
        SMTP_PASSWORD: '',
        ALERT_EMAIL_TO: '',
        ALERT_EMAIL_FROM: '',
      }),
    );

    expect(config.apiKeys).toEqual([]);
    expect(config.adminKey).toBeUndefined();
    expect(config.smtpHost).toBeUndefined();
    expect(config.smtpUser).toBeUndefined();
    expect(config.smtpPassword).toBeUndefined();
    expect(config.alertEmailTo).toBeUndefined();
    expect(config.alertEmailFrom).toBeUndefined();
  });

  it('preenche corretamente os campos opcionais quando de fato configurados', () => {
    const config = loadConfig(
      baseEnv({
        API_KEYS: 'joao:chave-do-joao,maria:chave-da-maria',
        ADMIN_KEY: 'chave-secreta',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_USER: 'alguem@gmail.com',
        SMTP_PASSWORD: 'senha-app',
        ALERT_EMAIL_TO: 'destino@exemplo.com',
        ALERT_EMAIL_FROM: 'origem@exemplo.com',
      }),
    );

    expect(config.apiKeys).toEqual([
      { login: 'joao', chave: 'chave-do-joao' },
      { login: 'maria', chave: 'chave-da-maria' },
    ]);
    expect(config.adminKey).toBe('chave-secreta');
    expect(config.smtpHost).toBe('smtp.gmail.com');
    expect(config.smtpUser).toBe('alguem@gmail.com');
    expect(config.smtpPassword).toBe('senha-app');
    expect(config.alertEmailTo).toBe('destino@exemplo.com');
    expect(config.alertEmailFrom).toBe('origem@exemplo.com');
  });

  it('lança um erro descritivo quando API_KEYS está num formato inválido', () => {
    expect(() => loadConfig(baseEnv({ API_KEYS: 'joao-sem-dois-pontos' }))).toThrow(/API_KEYS/);
  });

  it('lança um erro descritivo quando falta uma variável obrigatória', () => {
    const env = baseEnv();
    delete env.IBPT_EMAIL;

    expect(() => loadConfig(env)).toThrow(/IBPT_EMAIL/);
  });

  it('lança um erro descritivo quando ALERT_EMAIL_TO está preenchido mas não é um e-mail válido', () => {
    expect(() => loadConfig(baseEnv({ ALERT_EMAIL_TO: 'não-é-email' }))).toThrow(/ALERT_EMAIL_TO/);
  });

  it('remove pontuação do CNPJ (pontos, barra, hífen) antes de validar', () => {
    const config = loadConfig(baseEnv({ IBPT_CNPJ: '12.345.678/0001-99' }));

    expect(config.cnpj).toBe('12345678000199');
  });

  it('lança um erro quando o CNPJ, após remover pontuação, não tem exatamente 14 dígitos', () => {
    expect(() => loadConfig(baseEnv({ IBPT_CNPJ: '123.456' }))).toThrow(/IBPT_CNPJ/);
  });

  it('aplica os valores padrão de rate limit e retenção quando não configurados', () => {
    const config = loadConfig(baseEnv());

    expect(config.downloadRateLimitMax).toBe(3);
    expect(config.downloadRateLimitWindowMinutes).toBe(60);
    expect(config.retentionMonths).toBe(12);
  });
});
