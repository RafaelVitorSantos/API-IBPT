import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { listVersions } from '../utils/files';

// remove versões mais antigas que a janela de retenção. Idade vem do mtime
// do zip (escrito uma vez, nunca mais tocado), com fallback pro mtime da
// pasta extraída. Nunca lança — se falhar ao remover uma versão, segue
// removendo as outras
export class RetentionService {
  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  limparVersoesAntigas(): void {
    const corte = new Date();
    corte.setMonth(corte.getMonth() - this.config.retentionMonths);

    let removidas = 0;

    for (const version of listVersions(this.config.tablesPath)) {
      const data = this.resolveDataDaVersao(version);

      if (data !== null && data < corte) {
        this.removerVersao(version);
        removidas += 1;
      }
    }

    if (removidas > 0) {
      this.logger.info(
        `Retenção: ${removidas} versão(ões) removida(s) por serem mais antigas que ${this.config.retentionMonths} meses (corte: ${corte.toISOString().slice(0, 10)}).`,
      );
    }
  }

  private resolveDataDaVersao(version: string): Date | null {
    try {
      return fs.statSync(path.join(this.config.downloadPath, `${version}.zip`)).mtime;
    } catch {
      // zip já não existe (removido à mão?) — cai pro fallback da pasta extraída
    }

    try {
      return fs.statSync(path.join(this.config.tablesPath, version)).mtime;
    } catch {
      return null;
    }
  }

  private removerVersao(version: string): void {
    const tableDir = path.join(this.config.tablesPath, version);
    const zipPath = path.join(this.config.downloadPath, `${version}.zip`);

    try {
      fse.removeSync(tableDir);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Retenção: falha ao remover tables/${version}. Causa: ${cause}`);
    }

    try {
      fse.removeSync(zipPath);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Retenção: falha ao remover downloads/${version}.zip. Causa: ${cause}`);
    }

    this.logger.info(`Retenção: versão ${version} removida.`);
  }
}
