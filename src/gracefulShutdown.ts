import type { Logger } from './logger';

interface ServidorFechavel {
  close(callback: (erro?: Error) => void): void;
}

interface AgendadorParavel {
  stop(): void;
}

// para o agendador e fecha o servidor antes de sair, sem process.exit() no
// caminho feliz: os transports de arquivo do Winston escrevem de forma
// assíncrona, e sair na marra cortaria justo os logs do próprio shutdown.
// O timeout abaixo (unref, não segura o processo sozinho) só força saída
// se algo travar.
export function registerGracefulShutdown(server: ServidorFechavel, scheduler: AgendadorParavel, logger: Logger): void {
  let encerrando = false;

  const desligar = (sinal: string): void => {
    if (encerrando) {
      return;
    }
    encerrando = true;

    logger.info(`Sinal ${sinal} recebido — encerrando graciosamente...`);
    scheduler.stop();

    server.close((erro) => {
      if (erro) {
        logger.error(`Erro ao encerrar o servidor HTTP: ${erro.message}`);
      } else {
        logger.info('Servidor HTTP encerrado. Processo será finalizado assim que não houver mais trabalho pendente.');
      }
    });

    const forcarSaida = setTimeout(() => {
      logger.error('Encerramento gracioso excedeu o tempo limite (10s); forçando saída.');
      process.exit(1);
    }, 10_000);
    forcarSaida.unref();
  };

  process.on('SIGTERM', () => desligar('SIGTERM'));
  process.on('SIGINT', () => desligar('SIGINT'));
}
