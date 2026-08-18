import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { DownloadError, NetworkError, VersionAlreadyExistsError, type HttpSession } from '../types';
import { extractZipFile } from '../utils/extract';

export class DownloadService {
  constructor(
    private readonly session: HttpSession,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  versionAlreadyDownloaded(version: string): boolean {
    return fs.existsSync(path.join(this.config.tablesPath, version));
  }

  // valida o tamanho baixado contra o Content-Length — uma conexão que cai
  // no meio nem sempre dispara 'error' no stream, e sem essa checagem um
  // zip truncado passaria batido
  async downloadZip(url: string, version: string): Promise<string> {
    await fse.ensureDir(this.config.downloadPath);
    const destPath = path.join(this.config.downloadPath, `${version}.zip`);
    const start = Date.now();

    const response = await this.requestZipStream(url, version);
    const expectedBytes = this.parseContentLength(response.headers?.['content-length']);
    const bytesWritten = await this.streamToFile(response.data as NodeJS.ReadableStream, destPath, version);

    this.validateDownloadedFile(destPath, bytesWritten, expectedBytes, version);

    const tamanhoInfo = expectedBytes !== null ? `${bytesWritten}/${expectedBytes} bytes` : `${bytesWritten} bytes`;
    this.logger.info(`Download concluído: ${destPath} (${tamanhoInfo}, ${Date.now() - start}ms).`);
    return destPath;
  }

  // extrai num diretório temporário e só move pra tables/VERSAO/ no final —
  // uma falha no meio não pode deixar pasta parcial, senão
  // versionAlreadyDownloaded ia achar que a versão já tá baixada pra sempre
  async extractZip(zipPath: string, version: string): Promise<string> {
    const destDir = path.join(this.config.tablesPath, version);
    const tempDir = path.join(this.config.tablesPath, `.tmp-${version}-${process.pid}-${Date.now()}`);
    await fse.ensureDir(tempDir);

    try {
      const entries = extractZipFile(zipPath, tempDir);

      if (entries.length === 0) {
        throw new Error('o arquivo ZIP não contém nenhum arquivo (possível download incompleto ou corrompido).');
      }

      await fse.move(tempDir, destDir, { overwrite: true });
      this.logger.info(`Extração concluída para a versão ${version}: ${entries.length} arquivo(s) — ${entries.join(', ')}.`);
      return destDir;
    } catch (error) {
      await fse.remove(tempDir).catch(() => {});
      const cause = error instanceof Error ? error.message : String(error);
      throw new DownloadError(`Falha ao extrair o arquivo ZIP da versão ${version}. Causa: ${cause}`);
    }
  }

  async downloadAndExtract(url: string, version: string): Promise<string> {
    if (this.versionAlreadyDownloaded(version)) {
      throw new VersionAlreadyExistsError(`A versão ${version} já foi baixada e extraída anteriormente.`);
    }

    const zipPath = await this.downloadZip(url, version);
    return this.extractZip(zipPath, version);
  }

  private async requestZipStream(url: string, version: string) {
    try {
      return await this.session.get(url, { responseType: 'stream' });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new NetworkError(`Falha ao baixar o arquivo ZIP da versão ${version}. Causa: ${cause}`);
    }
  }

  private async streamToFile(stream: NodeJS.ReadableStream, destPath: string, version: string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let bytesWritten = 0;
      const writer = fs.createWriteStream(destPath);

      stream.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
      });
      stream.pipe(writer);
      writer.on('finish', () => resolve(bytesWritten));
      writer.on('error', (error) =>
        reject(new DownloadError(`Falha ao salvar o arquivo ZIP em ${destPath}. Causa: ${error.message}`)),
      );
      stream.on('error', (error: Error) =>
        reject(new DownloadError(`Falha ao transferir o arquivo ZIP da versão ${version}. Causa: ${error.message}`)),
      );
    });
  }

  private parseContentLength(headerValue: unknown): number | null {
    if (typeof headerValue !== 'string') {
      return null;
    }
    const parsed = Number.parseInt(headerValue, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  private validateDownloadedFile(destPath: string, bytesWritten: number, expectedBytes: number | null, version: string): void {
    if (bytesWritten === 0) {
      fs.rmSync(destPath, { force: true });
      throw new DownloadError(
        `Download da versão ${version} resultou em arquivo vazio (0 bytes) — provável download incompleto.`,
      );
    }

    if (expectedBytes !== null && bytesWritten !== expectedBytes) {
      fs.rmSync(destPath, { force: true });
      throw new DownloadError(
        `Download incompleto da versão ${version}: esperado ${expectedBytes} bytes (Content-Length), recebido ${bytesWritten} bytes.`,
      );
    }
  }
}
