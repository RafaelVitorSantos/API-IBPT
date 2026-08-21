import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { AppConfig } from './config';
import type { Logger } from './logger';
import type { IBPTService } from './services/IBPTService';
import type { TableDownloadTracker } from './services/TableDownloadTracker';
import {
  AuthenticationError,
  DownloadError,
  HistoryTimeoutError,
  NetworkError,
  ParsingError,
  VersionAlreadyExistsError,
} from './types';

const versionParamSchema = z.object({
  version: z.string().min(1).max(50),
});

const tableParamSchema = z.object({
  version: z.string().min(1).max(50),
  uf: z.string().min(2).max(2),
});

// comparação em tempo constante, pra não vazar acerto parcial da chave via timing
function compararComTempoConstante(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB);
}

// exige login válido (API_KEYS ou ADMIN_KEY) em toda a API; sem nenhum dos
// dois configurado, fica desativado (uso local)
function requireAnyLogin(config: AppConfig, logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (config.apiKeys.length === 0 && !config.adminKey) {
      next();
      return;
    }

    const chaveInformada = req.header('x-api-key') ?? '';

    if (config.adminKey && compararComTempoConstante(chaveInformada, config.adminKey)) {
      logger.info(`Requisição autenticada (login "admin") em ${req.method} ${req.path}.`);
      next();
      return;
    }

    const entradaCorrespondente = config.apiKeys.find((entrada) => compararComTempoConstante(chaveInformada, entrada.chave));

    if (!entradaCorrespondente) {
      res.status(401).json({ error: 'Chave de API ausente ou inválida. Informe o header "x-api-key".' });
      return;
    }

    logger.info(`Requisição autenticada (login "${entradaCorrespondente.login}") em ${req.method} ${req.path}.`);
    next();
  };
}

// exige especificamente o ADMIN_KEY em GET /download — login comum de
// API_KEYS não é suficiente aqui, esse endpoint dispara login real no portal
function requireAdminKey(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.adminKey) {
      next();
      return;
    }

    const chaveInformada = req.header('x-api-key') ?? '';

    if (!compararComTempoConstante(chaveInformada, config.adminKey)) {
      res.status(401).json({ error: 'Este endpoint exige a chave de administrador (ADMIN_KEY).' });
      return;
    }

    next();
  };
}

// rate limit global de GET /download (não por IP, senão um ataque
// distribuído passaria batido). Roda antes da checagem de chave, então
// tentativa com chave errada também consome a cota
function createDownloadRateLimiter(config: AppConfig, logger: Logger) {
  return rateLimit({
    windowMs: config.downloadRateLimitWindowMinutes * 60 * 1000,
    max: config.downloadRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: () => 'global',
    handler: (_req: Request, res: Response) => {
      logger.warn(
        `Rate limit de /download atingido (máximo ${config.downloadRateLimitMax} a cada ` +
          `${config.downloadRateLimitWindowMinutes} min).`,
      );
      res.status(429).json({
        error: `Limite de chamadas a /download excedido (máximo ${config.downloadRateLimitMax} a cada ${config.downloadRateLimitWindowMinutes} min). Tente novamente mais tarde.`,
      });
    },
  });
}

// rate limit por IP nos endpoints de leitura, pra segurar bot/abuso sem travar uso normal
function createReadRateLimiter(config: AppConfig, logger: Logger) {
  return rateLimit({
    windowMs: config.readRateLimitWindowMinutes * 60 * 1000,
    max: config.readRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      logger.warn(
        `Rate limit de leitura atingido para IP ${req.ip} (máximo ${config.readRateLimitMax} a cada ` +
          `${config.readRateLimitWindowMinutes} min).`,
      );
      res.status(429).json({
        error: `Muitas requisições (máximo ${config.readRateLimitMax} a cada ${config.readRateLimitWindowMinutes} min). Tente novamente mais tarde.`,
      });
    },
  });
}

export function createApiServer(
  ibptService: IBPTService,
  config: AppConfig,
  logger: Logger,
  tableDownloadTracker: TableDownloadTracker,
): Express {
  const app = express();
  app.disable('x-powered-by');
  // um salto de proxy (Caddy) na frente em produção; sem isso req.ip seria
  // sempre o IP interno do proxy e o rate limit por IP viraria global
  app.set('trust proxy', 1);
  app.use(express.json());

  // /health fica ANTES do rate limit e da autenticação de propósito. O
  // healthcheck do Docker/orquestrador não manda x-api-key e roda a cada 30s;
  // atrás desses middlewares ele tomaria 401 (assim que API_KEYS for
  // configurado) ou 429 (120 req/h contra o teto de leitura), e o container
  // ficaria permanentemente unhealthy — em K8s/ECS/Swarm isso vira restart loop.
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      autenticado: ibptService.estaAutenticado(),
      uptimeSeconds: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  app.use(createReadRateLimiter(config, logger));
  app.use(requireAnyLogin(config, logger));

  app.get('/versions', (_req: Request, res: Response) => {
    res.json({ versions: ibptService.listarVersoes() });
  });

  app.get('/latest', (_req: Request, res: Response) => {
    const version = ibptService.obterUltimaVersao();

    if (!version) {
      res.status(404).json({ error: 'Nenhuma versão baixada ainda.' });
      return;
    }

    res.json({ version, arquivos: ibptService.listarTabelasDaVersao(version) });
  });

  app.get('/tables', (_req: Request, res: Response) => {
    const tabelas = ibptService.listarVersoes().map((version) => ({
      version,
      arquivos: ibptService.listarTabelasDaVersao(version),
    }));

    res.json({ tabelas });
  });

  app.get('/tables/:version', (req: Request, res: Response) => {
    const parseResult = versionParamSchema.safeParse(req.params);

    if (!parseResult.success) {
      res.status(400).json({ error: 'Parâmetro de versão inválido.' });
      return;
    }

    const { version } = parseResult.data;
    const arquivos = ibptService.listarTabelasDaVersao(version);

    if (arquivos.length === 0) {
      res.status(404).json({ error: `Versão ${version} não encontrada.` });
      return;
    }

    res.json({ version, arquivos });
  });

  app.get('/tables/:version/:uf', (req: Request, res: Response) => {
    const parseResult = tableParamSchema.safeParse(req.params);

    if (!parseResult.success) {
      res.status(400).json({ error: 'Parâmetros inválidos. Informe versão e UF (2 letras), ex.: /tables/26.1.L/SP.' });
      return;
    }

    const { version, uf } = parseResult.data;
    const caminhoArquivo = ibptService.obterCaminhoArquivoTabela(version, uf);

    if (caminhoArquivo === null) {
      res.status(404).json({ error: `Tabela para UF ${uf.toUpperCase()} não encontrada na versão ${version}.` });
      return;
    }

    if (!tableDownloadTracker.tentarRegistrarDownload()) {
      res.status(429).json({
        error: `Limite mensal de downloads de tabelas atingido (máximo ${config.monthlyTableDownloadLimit}/mês, todos os IPs somados). Tente novamente no próximo mês.`,
      });
      return;
    }

    // O conteúdo de uma versão+UF nunca muda depois de publicado.
    res.set('Cache-Control', 'public, max-age=2592000, immutable');

    // Sem segundo argumento, o Content-Disposition preserva o nome real do
    // arquivo em disco (ex.: TabelaIBPTaxSP26.1.L.csv).
    res.download(caminhoArquivo);
  });

  app.get(
    '/download',
    createDownloadRateLimiter(config, logger),
    requireAdminKey(config),
    (_req: Request, res: Response, next: NextFunction) => {
      ibptService
        .executarFluxoCompleto()
        .then((resultado) => res.json(resultado))
        .catch(next);
    },
  );

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: `Rota não encontrada: ${req.method} ${req.originalUrl}` });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = error instanceof Error ? error.message : 'Erro desconhecido.';
    logger.error(`Erro na API: ${message}`);

    if (error instanceof AuthenticationError) {
      res.status(401).json({ error: message });
    } else if (error instanceof VersionAlreadyExistsError) {
      res.status(409).json({ error: message });
    } else if (error instanceof HistoryTimeoutError) {
      res.status(504).json({ error: message });
    } else if (error instanceof ParsingError || error instanceof NetworkError || error instanceof DownloadError) {
      res.status(502).json({ error: message });
    } else {
      res.status(500).json({ error: message });
    }
  });

  return app;
}
