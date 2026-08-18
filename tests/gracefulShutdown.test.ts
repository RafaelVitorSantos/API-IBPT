import { registerGracefulShutdown } from '../src/gracefulShutdown';
import { makeSilentLogger } from './testUtils';

/**
 * Testa a lógica de encerramento gracioso isoladamente do SO. Sinalização
 * real (SIGINT/SIGTERM) entre processos não é confiável no Windows — é uma
 * limitação documentada da plataforma (Node só recebe Ctrl+C de forma
 * garantida quando digitado no mesmo console, não via `process.kill` de
 * outro processo) — mas em Linux (onde a hospedagem de produção realmente
 * roda) esses sinais são POSIX de verdade e chegam de forma confiável. Por
 * isso a lógica em si é validada diretamente aqui, independente de SO.
 */
describe('registerGracefulShutdown', () => {
  function makeHandlers() {
    const listeners: Record<string, () => void> = {};
    const originalOn = process.on.bind(process);
    const onSpy = jest
      .spyOn(process, 'on')
      .mockImplementation((evento: string | symbol, listener: (...args: unknown[]) => void) => {
        if (evento === 'SIGTERM' || evento === 'SIGINT') {
          listeners[evento] = listener as () => void;
          return process;
        }
        return originalOn(evento as never, listener as never);
      });

    return { listeners, onSpy };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('para o agendador e fecha o servidor HTTP ao receber SIGTERM, sem forçar process.exit no caminho feliz', () => {
    const { listeners } = makeHandlers();
    const logger = makeSilentLogger();
    const scheduler = { stop: jest.fn() };
    let fecharCallback: ((erro?: Error) => void) | undefined;
    const server = { close: jest.fn((cb: (erro?: Error) => void) => { fecharCallback = cb; }) };
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    registerGracefulShutdown(server, scheduler, logger);

    expect(listeners.SIGTERM).toBeDefined();
    listeners.SIGTERM();

    expect(scheduler.stop).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('SIGTERM recebido'));

    fecharCallback?.();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Servidor HTTP encerrado'));
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('ignora sinais repetidos após o primeiro (idempotente — não tenta desligar duas vezes)', () => {
    const { listeners } = makeHandlers();
    const logger = makeSilentLogger();
    const scheduler = { stop: jest.fn() };
    const server = { close: jest.fn() };

    registerGracefulShutdown(server, scheduler, logger);

    listeners.SIGINT();
    listeners.SIGTERM();
    listeners.SIGINT();

    expect(scheduler.stop).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('força a saída via process.exit(1) se o servidor não fechar dentro do tempo limite', () => {
    jest.useFakeTimers();
    const { listeners } = makeHandlers();
    const logger = makeSilentLogger();
    const scheduler = { stop: jest.fn() };
    // server.close nunca chama o callback — simula uma conexão pendurada.
    const server = { close: jest.fn() };
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    registerGracefulShutdown(server, scheduler, logger);
    listeners.SIGINT();

    expect(exitSpy).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('tempo limite'));
  });

  it('loga um erro (sem lançar) se server.close reportar um erro', () => {
    const { listeners } = makeHandlers();
    const logger = makeSilentLogger();
    const scheduler = { stop: jest.fn() };
    let fecharCallback: ((erro?: Error) => void) | undefined;
    const server = { close: jest.fn((cb: (erro?: Error) => void) => { fecharCallback = cb; }) };

    registerGracefulShutdown(server, scheduler, logger);
    listeners.SIGTERM();
    fecharCallback?.(new Error('já estava fechado'));

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('já estava fechado'));
  });
});
