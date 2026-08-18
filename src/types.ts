import type { AxiosRequestConfig, AxiosResponse } from 'axios';

// abstração mínima do cliente HTTP — uma AxiosInstance já satisfaz isso, e os testes injetam um mock no lugar
export interface HttpSession {
  get<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
  post<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
}

export type HistoryStatus = 'processando' | 'concluido' | 'desconhecido';

export interface HistoryEntry {
  version: string;
  estados?: string; // UFs da solicitação, vem da 2ª coluna do histórico
  status: HistoryStatus;
  downloadUrl?: string;
}

export interface FluxoResultado {
  version: string;
  baixado: boolean;
  caminho?: string;
}

export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticationError';
    Object.setPrototypeOf(this, AuthenticationError.prototype);
  }
}

export class DownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadError';
    Object.setPrototypeOf(this, DownloadError.prototype);
  }
}

export class ParsingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParsingError';
    Object.setPrototypeOf(this, ParsingError.prototype);
  }
}

export class HistoryTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryTimeoutError';
    Object.setPrototypeOf(this, HistoryTimeoutError.prototype);
  }
}

export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
    Object.setPrototypeOf(this, NetworkError.prototype);
  }
}

export class VersionAlreadyExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VersionAlreadyExistsError';
    Object.setPrototypeOf(this, VersionAlreadyExistsError.prototype);
  }
}
