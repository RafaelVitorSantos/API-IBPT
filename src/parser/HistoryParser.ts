import * as cheerio from 'cheerio';
import type { HistoryEntry, HistoryStatus } from '../types';

const DOWNLOAD_TEXT_HINT = /download/i;
const DOWNLOAD_HREF_HINT = /amazonaws\.com|s3\.|\.zip(?:$|\?)/i;
const PROCESSING_HINT = /em processamento/i;
const VERSION_PATTERN = /(\d+(?:\.\d+)+(?:\.[A-Za-z]+)?)/;

// interpreta o HTML de /TabelaAliquota/Historico (o portal já devolve do
// mais recente pro mais antigo). O link de download só aparece quando
// termina de gerar; até lá a linha mostra "Em processamento...". O HTML não
// tem <tbody> explícito, mas o Cheerio insere um implícito (regra do
// HTML5), então `table tbody tr` funciona do mesmo jeito
export function parseHistory(html: string): HistoryEntry[] {
  const $ = cheerio.load(html);
  const entries: HistoryEntry[] = [];

  $('table tbody tr').each((_index, row) => {
    const $row = $(row);
    const cells = $row.find('td');

    if (cells.length === 0) {
      return;
    }

    const firstColumnText = $(cells[0]).text().trim();
    const estadosText = cells.length > 1 ? $(cells[1]).text().trim() : '';
    const rowText = $row.text();
    const lastCell = $(cells[cells.length - 1]);

    const downloadLink = lastCell
      .find('a[href]')
      .filter((_i, el) => {
        const href = $(el).attr('href') ?? '';
        return DOWNLOAD_TEXT_HINT.test($(el).text()) || DOWNLOAD_HREF_HINT.test(href);
      })
      .first();

    const href = downloadLink.attr('href')?.trim();
    const isProcessing = PROCESSING_HINT.test(rowText);

    const versionMatch =
      firstColumnText.match(VERSION_PATTERN) ?? href?.match(VERSION_PATTERN) ?? rowText.match(VERSION_PATTERN);

    const status: HistoryStatus = href ? 'concluido' : isProcessing ? 'processando' : 'desconhecido';

    entries.push({
      version: versionMatch ? versionMatch[1] : firstColumnText,
      estados: estadosText || undefined,
      status,
      downloadUrl: href || undefined,
    });
  });

  return entries;
}

const ULTIMA_VERSAO_DISPONIVEL_PATTERN = /última versão dispon[íi]vel:\s*<strong>\s*([^<]+?)\s*<\/strong>/i;

// pega a versão do texto "Última versão disponível: <strong>26.1.L</strong>"
// na página de Solicitar, pra saber se tem algo novo sem precisar submeter
// nada. null se não achar (layout mudou, por exemplo) — aí quem chamou
// segue o fluxo normal mesmo assim
export function extractUltimaVersaoDisponivel(html: string): string | null {
  const match = html.match(ULTIMA_VERSAO_DISPONIVEL_PATTERN);
  return match ? match[1].trim() : null;
}

export function extractVersionFromUrl(url: string): string {
  const filenameMatch = url.match(/([\d]+\.[\d]+\.[A-Za-z0-9]+)\.zip/i);
  if (filenameMatch) {
    return filenameMatch[1];
  }

  const genericMatch = url.match(VERSION_PATTERN);
  if (genericMatch) {
    return genericMatch[1];
  }

  throw new Error(`Não foi possível identificar a versão da tabela a partir da URL: ${url}`);
}
