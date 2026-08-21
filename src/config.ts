import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

// dotenv lê "CHAVE=" como string vazia, não undefined; normaliza pra
// ausente antes do zod validar, senão campo opcional em branco quebra
const emptyStringToUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

// um fuso inválido só estouraria lá dentro do node-cron, no start() do
// agendador, como um RangeError solto durante o boot. Validando aqui o erro
// sai junto com os outros de configuração, dizendo qual campo está errado.
function fusoHorarioValido(valor: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: valor });
    return true;
  } catch {
    return false;
  }
}

const envSchema = z.object({
  IBPT_EMAIL: z.string().email('IBPT_EMAIL deve ser um e-mail válido.'),
  IBPT_PASSWORD: z.string().min(1, 'IBPT_PASSWORD é obrigatório.'),
  IBPT_CNPJ: z
    .string()
    .min(11, 'IBPT_CNPJ deve conter ao menos 11 dígitos.')
    .transform((value) => value.replace(/\D/g, ''))
    .refine((value) => value.length === 14, {
      message: 'IBPT_CNPJ deve conter exatamente 14 dígitos numéricos.',
    }),
  DOWNLOAD_PATH: z.string().default('./downloads'),
  CHECK_INTERVAL: z.coerce.number().int().positive().default(10),
  API_PORT: z.coerce.number().int().positive().default(3000),
  IBPT_BASE_URL: z.string().url().default('https://deolhonoimposto.ibpt.org.br'),
  // O IBPT publica versão nova só nos primeiros dias do mês.
  SCHEDULER_CRON: z.string().default('0 6 1-10 * *'),
  // Sem fuso explícito o node-cron usa o do sistema — UTC no container Alpine,
  // o que faria "6h" disparar às 3h de Brasília. Repassado ao node-cron, que
  // resolve via Intl (ICU embutido no Node): funciona sem tzdata instalado,
  // ao contrário da variável de ambiente TZ.
  SCHEDULER_TIMEZONE: z
    .string()
    .refine(fusoHorarioValido, {
      message: 'SCHEDULER_TIMEZONE deve ser um fuso IANA válido, ex.: "America/Sao_Paulo".',
    })
    .default('America/Sao_Paulo'),
  LOG_LEVEL: z.string().default('info'),
  // formato "login:chave,login2:chave2"; se configurado, toda a API passa
  // a exigir o header x-api-key
  API_KEYS: z.preprocess(
    emptyStringToUndefined,
    z
      .string()
      .optional()
      .transform((value): { login: string; chave: string }[] => {
        if (!value) {
          return [];
        }

        return value.split(',').map((par) => {
          const [login, chave] = par.split(':').map((parte) => parte.trim());
          return { login: login ?? '', chave: chave ?? '' };
        });
      })
      .refine((pares) => pares.every((par) => par.login.length > 0 && par.chave.length > 0), {
        message: 'API_KEYS deve estar no formato "login:chave,login2:chave2", sem partes vazias.',
      }),
  ),
  // chave extra, só pra GET /download — login comum de API_KEYS não basta ali
  ADMIN_KEY: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),

  MONTHLY_EXECUTION_LIMIT: z.coerce.number().int().positive().default(5),

  // sem SMTP_HOST o alerta por e-mail fica desativado
  SMTP_HOST: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  // z.coerce.boolean() trataria a string "false" como truthy, por isso o union manual
  SMTP_SECURE: z
    .union([z.literal('true'), z.literal('false')])
    .optional()
    .default('false')
    .transform((value) => value === 'true'),
  SMTP_USER: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  SMTP_PASSWORD: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  ALERT_EMAIL_TO: z.preprocess(
    emptyStringToUndefined,
    z.string().email('ALERT_EMAIL_TO deve ser um e-mail válido.').optional(),
  ),
  ALERT_EMAIL_FROM: z.preprocess(
    emptyStringToUndefined,
    z.string().email('ALERT_EMAIL_FROM deve ser um e-mail válido.').optional(),
  ),

  // global, não por IP
  DOWNLOAD_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(3),
  DOWNLOAD_RATE_LIMIT_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),

  // teto por IP. Quando o portal chama a API pelo backend (proxy), TODOS os
  // usuários chegam com o mesmo IP e dividem esta cota — por isso o padrão é
  // folgado. Endpoint por endpoint, um humano navegando nunca chega perto.
  READ_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  READ_RATE_LIMIT_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),

  // teto mensal somando todos os IPs — cobre o egress acumulado, o que o
  // rate limit por IP (que só segura rajada) não cobre
  MONTHLY_TABLE_DOWNLOAD_LIMIT: z.coerce.number().int().positive().default(10000),

  RETENTION_MONTHS: z.coerce.number().int().positive().default(12),
});

export interface AppConfig {
  email: string;
  password: string;
  cnpj: string;
  downloadPath: string;
  tablesPath: string;
  logsPath: string;
  checkIntervalMs: number;
  apiPort: number;
  baseUrl: string;
  schedulerCron: string;
  schedulerTimezone: string;
  logLevel: string;
  apiKeys: { login: string; chave: string }[];
  adminKey?: string;
  monthlyExecutionLimit: number;
  smtpHost?: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  alertEmailTo?: string;
  alertEmailFrom?: string;
  downloadRateLimitMax: number;
  downloadRateLimitWindowMinutes: number;
  readRateLimitMax: number;
  readRateLimitWindowMinutes: number;
  monthlyTableDownloadLimit: number;
  retentionMonths: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const messages = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Configuração inválida — verifique o arquivo .env: ${messages}`);
  }

  const data = parsed.data;
  const downloadPath = path.resolve(process.cwd(), data.DOWNLOAD_PATH);
  const tablesPath = path.resolve(process.cwd(), 'tables');
  const logsPath = path.resolve(process.cwd(), 'logs');

  return {
    email: data.IBPT_EMAIL,
    password: data.IBPT_PASSWORD,
    cnpj: data.IBPT_CNPJ,
    downloadPath,
    tablesPath,
    logsPath,
    checkIntervalMs: data.CHECK_INTERVAL * 1000,
    apiPort: data.API_PORT,
    baseUrl: data.IBPT_BASE_URL.replace(/\/+$/, ''),
    schedulerCron: data.SCHEDULER_CRON,
    schedulerTimezone: data.SCHEDULER_TIMEZONE,
    logLevel: data.LOG_LEVEL,
    apiKeys: data.API_KEYS,
    adminKey: data.ADMIN_KEY,
    monthlyExecutionLimit: data.MONTHLY_EXECUTION_LIMIT,
    smtpHost: data.SMTP_HOST,
    smtpPort: data.SMTP_PORT,
    smtpSecure: data.SMTP_SECURE,
    smtpUser: data.SMTP_USER,
    smtpPassword: data.SMTP_PASSWORD,
    alertEmailTo: data.ALERT_EMAIL_TO,
    alertEmailFrom: data.ALERT_EMAIL_FROM,
    downloadRateLimitMax: data.DOWNLOAD_RATE_LIMIT_MAX,
    downloadRateLimitWindowMinutes: data.DOWNLOAD_RATE_LIMIT_WINDOW_MINUTES,
    readRateLimitMax: data.READ_RATE_LIMIT_MAX,
    readRateLimitWindowMinutes: data.READ_RATE_LIMIT_WINDOW_MINUTES,
    monthlyTableDownloadLimit: data.MONTHLY_TABLE_DOWNLOAD_LIMIT,
    retentionMonths: data.RETENTION_MONTHS,
  };
}
