import fs from 'node:fs';
import path from 'node:path';
import { findLatestVersion, listTablesForVersion, listVersions, resolveTableFilePath } from '../src/utils/files';
import { makeTempDir } from './testUtils';

describe('utils/files', () => {
  it('lista diretórios vazios como lista vazia de versões', () => {
    const tablesPath = makeTempDir('ibpt-tables-empty-');
    expect(listVersions(tablesPath)).toEqual([]);
    expect(findLatestVersion(tablesPath)).toBeNull();
  });

  it('lista e ordena versões da mais recente para a mais antiga', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    for (const version of ['25.4.K', '26.1.L', '26.0.A']) {
      fs.mkdirSync(path.join(tablesPath, version));
    }

    const versions = listVersions(tablesPath);
    expect(versions[0]).toBe('26.1.L');
    expect(versions).toContain('26.0.A');
    expect(versions).toContain('25.4.K');
    expect(findLatestVersion(tablesPath)).toBe('26.1.L');
  });

  it('lista apenas arquivos CSV de uma versão, em ordem alfabética', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    const versionDir = path.join(tablesPath, '26.1.L');
    fs.mkdirSync(versionDir);
    fs.writeFileSync(path.join(versionDir, 'SP.csv'), 'conteudo-sp');
    fs.writeFileSync(path.join(versionDir, 'RJ.csv'), 'conteudo-rj');
    fs.writeFileSync(path.join(versionDir, 'leia-me.txt'), 'ignorar');

    expect(listTablesForVersion(tablesPath, '26.1.L')).toEqual(['RJ.csv', 'SP.csv']);
  });

  it('resolve o caminho real de uma tabela CSV existente (formato simples "UF.csv"), preservando o nome do arquivo', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    const versionDir = path.join(tablesPath, '26.1.L');
    fs.mkdirSync(versionDir);
    fs.writeFileSync(path.join(versionDir, 'SP.csv'), 'UF;NCM;Aliquota\nSP;123;10\n');

    const caminho = resolveTableFilePath(tablesPath, '26.1.L', 'sp');
    expect(caminho).toBe(path.join(versionDir, 'SP.csv'));
    expect(fs.readFileSync(caminho as string, 'utf-8')).toContain('SP;123;10');
  });

  it('resolve o caminho real de uma tabela CSV no formato do portal ("TabelaIBPTax{UF}{VERSAO}.csv"), sem renomear', () => {
    // Confirmado com um download real: o ZIP do portal nomeia os arquivos
    // como TabelaIBPTaxSP26.1.L.csv, não SP.csv como se poderia supor. O
    // nome de arquivo original deve ser preservado (usado depois pela API
    // para o cabeçalho Content-Disposition do download).
    const tablesPath = makeTempDir('ibpt-tables-');
    const versionDir = path.join(tablesPath, '26.1.L');
    fs.mkdirSync(versionDir);
    const nomeReal = 'TabelaIBPTaxSP26.1.L.csv';
    fs.writeFileSync(
      path.join(versionDir, nomeReal),
      'codigo;ex;tipo;descricao;nacionalfederal;estadual\n00000000;;0;PRODUTO;13.45;18.00\n',
    );
    fs.writeFileSync(path.join(versionDir, 'CartazIBPTaxSP26.1.L.xlsx'), 'não é csv, deve ser ignorado');

    const caminho = resolveTableFilePath(tablesPath, '26.1.L', 'sp');
    expect(caminho).toBe(path.join(versionDir, nomeReal));
    expect(path.basename(caminho as string)).toBe(nomeReal);
    expect(fs.readFileSync(caminho as string, 'utf-8')).toContain('PRODUTO;13.45;18.00');
  });

  it('retorna null quando a tabela não existe', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    expect(resolveTableFilePath(tablesPath, '26.1.L', 'SP')).toBeNull();
  });

  it('retorna null quando a UF não existe entre os arquivos da versão (sem falso positivo por substring)', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    const versionDir = path.join(tablesPath, '26.1.L');
    fs.mkdirSync(versionDir);
    fs.writeFileSync(path.join(versionDir, 'TabelaIBPTaxSP26.1.L.csv'), 'conteudo-sp');

    expect(resolveTableFilePath(tablesPath, '26.1.L', 'ZZ')).toBeNull();
  });

  it('protege contra path traversal em version e uf', () => {
    const tablesPath = makeTempDir('ibpt-tables-');
    fs.mkdirSync(path.join(tablesPath, '26.1.L'));
    fs.writeFileSync(path.join(tablesPath, '26.1.L', 'SP.csv'), 'conteudo');

    expect(resolveTableFilePath(tablesPath, '..', 'SP')).toBeNull();
    expect(resolveTableFilePath(tablesPath, '26.1.L', '../../etc/passwd')).toBeNull();
    expect(resolveTableFilePath(tablesPath, '../../../../etc', 'passwd')).toBeNull();
  });
});
