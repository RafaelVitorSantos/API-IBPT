import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { Logger } from '../logger';

interface EstadoDownloadsMensal {
  mes: string;
  downloads: number;
}

function mesAtual(referencia: Date = new Date()): string {
  return `${referencia.getFullYear()}-${String(referencia.getMonth() + 1).padStart(2, '0')}`;
}

// teto mensal global (todos os IPs somados) de download em
// /tables/:version/:uf — cobre o egress acumulado no mês, que o rate limit
// por IP não pega. Checagem e incremento são síncronos, sem await no meio,
// pra não dar corrida em requisições concorrentes
export class TableDownloadTracker {
  constructor(
    private readonly statePath: string,
    private readonly limiteMensal: number,
    private readonly logger: Logger,
  ) {}

  // retorna true (e incrementa) se pode seguir com o download. Fail-open:
  // falha de disco não pode travar downloads normais
  tentarRegistrarDownload(): boolean {
    try {
      const mes = mesAtual();
      const estado = this.lerEstado(mes);

      if (estado.downloads >= this.limiteMensal) {
        return false;
      }

      estado.downloads += 1;
      this.salvarEstado(estado);

      if (estado.downloads === this.limiteMensal) {
        this.logger.warn(
          `Limite mensal de downloads de tabelas atingido em ${mes}: ${estado.downloads}/${this.limiteMensal}.`,
        );
      }

      return true;
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Falha ao verificar/registrar cota mensal de downloads de tabelas (permitindo por padrão). Causa: ${cause}`);
      return true;
    }
  }

  private lerEstado(mes: string): EstadoDownloadsMensal {
    try {
      const bruto = fs.readFileSync(this.statePath, 'utf-8');
      const salvo = JSON.parse(bruto) as EstadoDownloadsMensal;

      if (salvo.mes !== mes) {
        return { mes, downloads: 0 };
      }

      return salvo;
    } catch {
      return { mes, downloads: 0 };
    }
  }

  private salvarEstado(estado: EstadoDownloadsMensal): void {
    fse.ensureDirSync(path.dirname(this.statePath));
    fs.writeFileSync(this.statePath, JSON.stringify(estado, null, 2), 'utf-8');
  }
}
