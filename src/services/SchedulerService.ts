import cron, { type ScheduledTask } from 'node-cron';
import type { Logger } from '../logger';
import { VersionAlreadyExistsError } from '../types';
import { IBPTService } from './IBPTService';
import { RetentionService } from './RetentionService';

// dispara o fluxo completo na expressão cron configurada. Pode rodar todo
// dia sem medo de solicitação redundante — o IBPTService já compara a
// versão do portal com a última baixada antes de submeter algo. Cada
// disparo também limpa a retenção, reaproveitando o mesmo cron
export class SchedulerService {
  private task: ScheduledTask | null = null;

  constructor(
    private readonly ibptService: IBPTService,
    private readonly retentionService: RetentionService,
    private readonly cronExpression: string,
    private readonly cronTimezone: string,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (!cron.validate(this.cronExpression)) {
      throw new Error(`Expressão cron inválida para o agendador: "${this.cronExpression}".`);
    }

    // o timezone explícito é obrigatório aqui: sem ele o node-cron compara
    // com o fuso do sistema (UTC no container), e o horário configurado
    // dispararia 3h mais cedo no horário de Brasília
    this.task = cron.schedule(
      this.cronExpression,
      () => {
        void this.executarVerificacao();
      },
      { timezone: this.cronTimezone },
    );

    this.logger.info(
      `Agendador iniciado com a expressão cron "${this.cronExpression}" no fuso ${this.cronTimezone}.`,
    );
  }

  stop(): void {
    this.task?.stop();
  }

  async executarVerificacao(): Promise<void> {
    this.logger.info('Verificação agendada: checando disponibilidade de nova versão da tabela IBPT.');

    this.executarLimpezaDeRetencao();

    try {
      const resultado = await this.ibptService.executarFluxoCompleto();

      if (resultado.baixado) {
        this.logger.info(`Nova versão ${resultado.version} baixada e extraída com sucesso pelo agendador.`);
      } else {
        this.logger.info(`Nenhuma nova versão para baixar (versão atual: ${resultado.version}).`);
      }
    } catch (error) {
      if (error instanceof VersionAlreadyExistsError) {
        this.logger.info('Verificação agendada concluída: nenhuma nova versão disponível.');
        return;
      }

      const cause = error instanceof Error ? error.message : String(error);
      this.logger.error(`Falha na verificação agendada: ${cause}`);
    }
  }

  private executarLimpezaDeRetencao(): void {
    try {
      this.retentionService.limparVersoesAntigas();
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Falha na limpeza de retenção (não impede a verificação agendada). Causa: ${cause}`);
    }
  }
}
