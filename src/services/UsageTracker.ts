import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { Logger } from '../logger';
import type { AlertService } from './AlertService';

interface EstadoUsoMensal {
  mes: string;
  execucoes: number;
  alertaEnviado: boolean;
}

function mesAtual(referencia: Date = new Date()): string {
  return `${referencia.getFullYear()}-${String(referencia.getMonth() + 1).padStart(2, '0')}`;
}

const ESTADO_INICIAL = (mes: string): EstadoUsoMensal => ({ mes, execucoes: 0, alertaEnviado: false });

// conta execuções reais do fluxo por mês (persistido em disco) e dispara
// alerta por e-mail, uma vez só, ao passar do limite. Conta login +
// solicitação, não download concluído — abuso de /download gera muitos
// logins com "baixado: false", e isso passaria batido se só contássemos download
export class UsageTracker {
  constructor(
    private readonly statePath: string,
    private readonly limiteMensal: number,
    private readonly alertService: AlertService,
    private readonly logger: Logger,
  ) {}

  // nunca lança: uma falha aqui não pode travar o fluxo principal
  async registrarExecucaoReal(): Promise<void> {
    try {
      const mes = mesAtual();
      const estado = this.lerEstado(mes);

      estado.execucoes += 1;
      this.salvarEstado(estado);

      this.logger.info(`Execuções reais do fluxo completo em ${mes}: ${estado.execucoes}/${this.limiteMensal}.`);

      if (estado.execucoes > this.limiteMensal && !estado.alertaEnviado) {
        estado.alertaEnviado = true;
        this.salvarEstado(estado);
        await this.alertService.enviarAlertaExcessoDeExecucoes(estado.execucoes, this.limiteMensal, mes);
      }
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Falha ao registrar uso mensal (não impede o fluxo principal). Causa: ${cause}`);
    }
  }

  private lerEstado(mes: string): EstadoUsoMensal {
    try {
      const bruto = fs.readFileSync(this.statePath, 'utf-8');
      const salvo = JSON.parse(bruto) as EstadoUsoMensal;

      if (salvo.mes !== mes) {
        return ESTADO_INICIAL(mes);
      }

      return salvo;
    } catch {
      return ESTADO_INICIAL(mes);
    }
  }

  private salvarEstado(estado: EstadoUsoMensal): void {
    fse.ensureDirSync(path.dirname(this.statePath));
    fs.writeFileSync(this.statePath, JSON.stringify(estado, null, 2), 'utf-8');
  }
}
