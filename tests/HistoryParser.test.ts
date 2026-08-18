import { extractUltimaVersaoDisponivel, extractVersionFromUrl, parseHistory } from '../src/parser/HistoryParser';

describe('HistoryParser', () => {
  describe('parseHistory', () => {
    it('identifica uma solicitação ainda em processamento', () => {
      const html = `
        <table>
          <tbody>
            <tr>
              <td>26.1.L</td>
              <td>SP / RJ / MG</td>
              <td><span class="label">Em processamento...</span></td>
            </tr>
          </tbody>
        </table>
      `;

      const [entry] = parseHistory(html);

      expect(entry).toEqual({
        version: '26.1.L',
        estados: 'SP / RJ / MG',
        status: 'processando',
        downloadUrl: undefined,
      });
    });

    it('identifica uma solicitação concluída com link de download', () => {
      const html = `
        <table>
          <tbody>
            <tr>
              <td>26.1.L</td>
              <td>SP / RJ / MG</td>
              <td><a href="https://s3.amazonaws.com/ibpt-bucket/26.1.L.zip">Download</a></td>
            </tr>
          </tbody>
        </table>
      `;

      const [entry] = parseHistory(html);

      expect(entry.status).toBe('concluido');
      expect(entry.downloadUrl).toBe('https://s3.amazonaws.com/ibpt-bucket/26.1.L.zip');
      expect(entry.version).toBe('26.1.L');
    });

    it('retorna lista vazia quando não há linhas na tabela', () => {
      const html = '<table><tbody></tbody></table>';
      expect(parseHistory(html)).toEqual([]);
    });

    it('processa múltiplas linhas mantendo a ordem original', () => {
      const html = `
        <table>
          <tbody>
            <tr>
              <td>26.1.L</td><td>SP / RJ / MG</td>
              <td><a href="https://s3.amazonaws.com/bucket/26.1.L.zip">Download</a></td>
            </tr>
            <tr>
              <td>26.0.K</td><td>SP</td>
              <td><span>Em processamento...</span></td>
            </tr>
          </tbody>
        </table>
      `;

      const entries = parseHistory(html);
      expect(entries).toHaveLength(2);
      expect(entries[0].version).toBe('26.1.L');
      expect(entries[1].version).toBe('26.0.K');
      expect(entries[1].status).toBe('processando');
    });

    it('interpreta corretamente o HTML real do portal (linhas sem <tbody> explícito, direto após </thead>)', () => {
      // Estrutura confirmada contra o portal De Olho no Imposto em produção:
      // a tabela real não tem <tbody> no código-fonte — as <tr> ficam soltas
      // logo após </thead>. O Cheerio (via parse5) insere um <tbody>
      // implícito ao redor delas, como um navegador faria.
      const html = `
        <table class="table">
          <thead>
            <tr>
              <th>Versão</th>
              <th>Estados</th>
              <th>Download</th>
            </tr>
          </thead>
            <tr>
              <td>26.1.L</td>
              <td>AC / AL / AM / AP / BA / CE / DF / ES / GO / MA / MG / MS / MT / PA / PB / PE / PI / PR / RJ / RN / RO / RR / RS / SC / SE / SP / TO</td>
              <td style="text-align: center"><a class="btn btn-success btn-block" href="https://s3-sa-east-1.amazonaws.com/ibpt.deolhonoimposto/entregue/26.1.L/58778320000157/20260710051753053/58778320000157.zip?AWSAccessKeyId=AKIAIHLYEUTPVLUFJ3ZA&amp;Expires=1783757930&amp;Signature=wcPSYNokOJXjXem00cFmKFypuA0%3D">Download</a></td>
            <tr>
              <td>26.1.L</td>
              <td>SP</td>
              <td><span>Em processamento...</span></td>
        </table>
      `;

      const entries = parseHistory(html);

      expect(entries).toHaveLength(2);
      expect(entries[0].status).toBe('concluido');
      expect(entries[0].downloadUrl).toContain('amazonaws.com');
      expect(entries[1].status).toBe('processando');
      expect(entries[1].downloadUrl).toBeUndefined();
    });
  });

  describe('extractVersionFromUrl', () => {
    it('extrai a versão a partir do nome do arquivo zip', () => {
      expect(extractVersionFromUrl('https://s3.amazonaws.com/ibpt-bucket/26.1.L.zip')).toBe('26.1.L');
    });

    it('lança erro quando não é possível identificar a versão', () => {
      expect(() => extractVersionFromUrl('https://s3.amazonaws.com/ibpt-bucket/arquivo-sem-versao.zip')).toThrow();
    });
  });

  describe('extractUltimaVersaoDisponivel', () => {
    it('extrai a versão do texto real "Última versão disponível: <strong>26.1.L</strong>"', () => {
      // Estrutura confirmada na página real /TabelaAliquota/Solicitar?cnpj=...
      const html = `
        <div class="buttons">
          <span class="float-left">Última versão disponível: <strong>26.1.L</strong></span>
          <input type="submit" value="Confirmar" class="btn btn-lg btn-success" />
        </div>
      `;

      expect(extractUltimaVersaoDisponivel(html)).toBe('26.1.L');
    });

    it('é tolerante a espaços extras dentro da tag <strong>', () => {
      const html = 'Última versão disponível: <strong>  26.2.A  </strong>';
      expect(extractUltimaVersaoDisponivel(html)).toBe('26.2.A');
    });

    it('retorna null quando o texto não é encontrado (ex.: portal mudou o layout)', () => {
      expect(extractUltimaVersaoDisponivel('<html><body>página sem esse texto</body></html>')).toBeNull();
    });
  });
});
