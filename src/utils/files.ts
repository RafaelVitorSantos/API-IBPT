import fs from 'node:fs';
import path from 'node:path';

// ordena "26.1.L" da mais recente pra mais antiga: segmento numérico
// comparado como número, sufixo de letra comparado como string
function compareVersionsDesc(a: string, b: string): number {
  const partsA = a.split('.');
  const partsB = b.split('.');
  const length = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < length; i += 1) {
    const segA = partsA[i] ?? '';
    const segB = partsB[i] ?? '';
    const numA = Number(segA);
    const numB = Number(segB);
    const bothNumeric = segA !== '' && segB !== '' && !Number.isNaN(numA) && !Number.isNaN(numB);

    if (bothNumeric) {
      if (numA !== numB) {
        return numB - numA;
      }
    } else if (segA !== segB) {
      return segB.localeCompare(segA);
    }
  }

  return 0;
}

function sanitizeSegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9._-]/g, '');
}

export function listVersions(tablesPath: string): string[] {
  if (!fs.existsSync(tablesPath)) {
    return [];
  }

  return fs
    .readdirSync(tablesPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareVersionsDesc);
}

export function findLatestVersion(tablesPath: string): string | null {
  const versions = listVersions(tablesPath);
  return versions[0] ?? null;
}

export function listTablesForVersion(tablesPath: string, version: string): string[] {
  const versionDir = path.join(tablesPath, sanitizeSegment(version));

  if (!fs.existsSync(versionDir)) {
    return [];
  }

  return fs
    .readdirSync(versionDir)
    .filter((file) => file.toLowerCase().endsWith('.csv'))
    .sort();
}

// o zip do portal nomeia os arquivos TabelaIBPTax{UF}{VERSAO}.csv, não
// {UF}.csv — por isso a busca por sufixo, com fallback pro nome simples.
// Só compara contra nomes que já existem em disco, nunca monta caminho a
// partir do parâmetro, então não tem risco de path traversal aqui
function encontrarArquivoDaUf(versionDir: string, version: string, uf: string): string | null {
  const arquivosCsv = fs.readdirSync(versionDir).filter((file) => file.toLowerCase().endsWith('.csv'));

  const sufixoReal = `${uf}${version}.csv`.toLowerCase();
  const correspondenteReal = arquivosCsv.find((file) => file.toLowerCase().endsWith(sufixoReal));
  if (correspondenteReal) {
    return correspondenteReal;
  }

  const nomeSimples = `${uf}.csv`.toLowerCase();
  return arquivosCsv.find((file) => file.toLowerCase() === nomeSimples) ?? null;
}

// resolve o caminho absoluto do csv de versão+uf, preservando o nome real
// do arquivo. Versão sanitizada e validada contra o diretório raiz — path
// traversal vindo de parâmetro HTTP não passa
export function resolveTableFilePath(tablesPath: string, version: string, uf: string): string | null {
  const safeVersion = sanitizeSegment(version);
  const safeUf = sanitizeSegment(uf).toUpperCase();

  if (!safeVersion || !safeUf) {
    return null;
  }

  const tablesRoot = path.resolve(tablesPath);
  const versionDir = path.resolve(tablesRoot, safeVersion);

  if (!versionDir.startsWith(tablesRoot + path.sep) || !fs.existsSync(versionDir)) {
    return null;
  }

  const arquivo = encontrarArquivoDaUf(versionDir, safeVersion, safeUf);
  if (!arquivo) {
    return null;
  }

  return path.join(versionDir, arquivo);
}
