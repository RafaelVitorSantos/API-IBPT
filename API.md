# Documentação da API — ibpt-downloader

API REST que disponibiliza as tabelas de alíquotas do IBPT (portal **De Olho
no Imposto**) baixadas e extraídas automaticamente pelo sistema. Todas as
respostas de sucesso são JSON, exceto o download de arquivo CSV em
`GET /tables/:version/:uf`.

## Sumário

- [Como funciona](#como-funciona)
- [URL base](#url-base)
- [Autenticação](#autenticação)
- [Rate limits](#rate-limits)
- [Endpoints](#endpoints)
  - [GET /health](#get-health)
  - [GET /versions](#get-versions)
  - [GET /latest](#get-latest)
  - [GET /tables](#get-tables)
  - [GET /tables/:version](#get-tablesversion)
  - [GET /tables/:version/:uf](#get-tablesversionuf)
  - [GET /download](#get-download)
- [Exemplo de uso completo](#exemplo-de-uso-completo)
- [Consumindo a API no seu código](#consumindo-a-api-no-seu-código)
- [Formato de erro](#formato-de-erro)
- [Tabela de códigos de status](#tabela-de-códigos-de-status)

---

## Como funciona

A API tem **dois tipos de endpoint bem diferentes**, e entender essa
diferença ajuda a saber o que esperar de cada chamada:

- **Endpoints de leitura** (`/health`, `/versions`, `/latest`, `/tables`,
  `/tables/:version`, `/tables/:version/:uf`) só leem arquivos que **já
  estão salvos em disco** (pastas `downloads/` e `tables/`). São rápidos
  (milissegundos) e nunca conversam com o portal do IBPT.
- **`GET /download`** é o único endpoint de "escrita": ele dispara o fluxo
  real de automação — login no portal, solicitação de uma nova tabela,
  espera pela geração, download do ZIP e extração dos CSVs. É lento (pode
  levar minutos) porque depende do portal externo responder.

```mermaid
flowchart LR
    subgraph Leitura["Endpoints de leitura — rápidos, só disco local"]
        H["GET /health"]
        V["GET /versions"]
        L["GET /latest"]
        T["GET /tables"]
        TV["GET /tables/:version"]
        TVU["GET /tables/:version/:uf"]
    end
    subgraph Escrita["Endpoint de escrita — lento, fala com o portal do IBPT"]
        D["GET /download"]
    end
    Cliente((Cliente)) --> Leitura
    Cliente --> Escrita
    Leitura -. le arquivos ja salvos .-> Disco[("downloads/ e tables/")]
    Escrita -. login + solicita + baixa + extrai .-> Portal[("Portal De Olho no Imposto")]
    Escrita -. grava resultado em .-> Disco
```

Por dentro, `GET /download` segue exatamente estes passos (ver detalhes
completos no [README](README.md#fluxo-de-execução)):

```mermaid
sequenceDiagram
    participant C as Cliente
    participant A as API (GET /download)
    participant P as Portal IBPT

    C->>A: GET /download
    A->>P: Login (e-mail/senha)
    P-->>A: Sessão autenticada (cookies)
    A->>P: GET /TabelaAliquota/Solicitar (checa "última versão disponível")
    alt Versão igual à já baixada localmente
        A-->>C: 200 { baixado: false }
    else Versão nova
        A->>P: POST /TabelaAliquota/Solicitar (Estados + FinalidadeArquivo)
        loop A cada CHECK_INTERVAL segundos
            A->>P: GET /TabelaAliquota/Historico
            P-->>A: "Em processamento..." ou link de download
        end
        A->>P: Download do arquivo .zip
        P-->>A: Conteúdo do ZIP
        A->>A: Extrai um .csv por UF em tables/VERSAO/
        A-->>C: 200 { baixado: true, caminho }
    end
```

Na prática, isso significa: **use os endpoints de leitura para consumir as
tabelas no dia a dia** (são o que a maioria das integrações precisa) e
reserve `GET /download` para quando quiser forçar uma verificação manual de
versão nova — o agendador interno já faz isso sozinho todo dia, nos dias 1
a 10 de cada mês.

---

## URL base

| Ambiente          | URL                          | Observação                                       |
|-------------------|-------------------------------|---------------------------------------------------|
| Local (padrão)    | `http://localhost:3000`       | Porta definida por `API_PORT` (padrão `3000`)      |
| Sua instância      | `https://seu-dominio.exemplo` | Depende de como/onde você hospedar (veja o [README](README.md#deploy-com-docker)) |

Todos os exemplos abaixo usam a URL local (`http://localhost:3000`); troque
pela URL da sua instância conforme necessário.

---

## Autenticação

**Por padrão (sem configuração extra), nenhuma autenticação é exigida.** Se
as variáveis `API_KEYS` e `ADMIN_KEY` não forem definidas, a API roda em
modo aberto: todos os endpoints — incluindo `GET /download` — ficam
acessíveis sem nenhum header ou chave. Bom para testar localmente, **não
recomendado se você for expor a API na internet**.

```bash
curl http://localhost:3000/tables/26.1.L/SP
curl http://localhost:3000/download
```

> **Para ativar autenticação**, defina as variáveis no `.env` e reinicie —
> o código já suporta, sem nenhuma mudança adicional:
>
> - `API_KEYS` (formato `login:chave,login2:chave2`): passa a exigir o header
>   `x-api-key` com uma chave válida em todas as rotas, **exceto `GET /health`**,
>   que fica público de propósito para o healthcheck do container funcionar
>   (ver [GET /health](#get-health)).
> - `ADMIN_KEY`: chave adicional exigida especificamente em `GET /download`
>   (um login comum de `API_KEYS` não basta lá); também vale como login geral
>   para o resto da API.
>
> Com autenticação ativa, todo exemplo `curl` deste documento passa a
> precisar do header:
>
> ```bash
> curl -H "x-api-key: SUA_CHAVE_AQUI" http://localhost:3000/tables/26.1.L/SP
> ```
>
> Chave ausente ou inválida retorna
> `401 { "error": "Chave de API ausente ou inválida. Informe o header \"x-api-key\"." }`.
> Veja a seção "Controle de acesso por login" no [README](README.md) para
> detalhes completos.

## Rate limits

| Escopo                                | Aplica-se a                  | Padrão            | Variáveis de configuração |
|---------------------------------------|------------------------------|-------------------|---------------------------|
| Por IP                                | Todos os endpoints de leitura | 600 req / 60 min  | `READ_RATE_LIMIT_MAX`, `READ_RATE_LIMIT_WINDOW_MINUTES` |
| Global (todas as origens somadas)     | `GET /download`              | 3 req / 60 min    | `DOWNLOAD_RATE_LIMIT_MAX`, `DOWNLOAD_RATE_LIMIT_WINDOW_MINUTES` |
| Teto mensal global                    | `GET /tables/:version/:uf`   | 10000 downloads/mês | `MONTHLY_TABLE_DOWNLOAD_LIMIT` |

- O rate limit de leitura é **compartilhado entre todas as rotas de leitura**
  para o mesmo IP: as chamadas a `/versions`, `/latest` e `/tables/...`
  somam na mesma cota. **`/health` não entra nessa conta** — está registrado
  antes do middleware de rate limit, senão o próprio healthcheck (120 req/h)
  consumiria a cota sozinho.
- O limite de `/download` é **global** (não por IP) de propósito: o endpoint
  só tem um consumidor legítimo, o administrador.
- Ao exceder qualquer limite, a resposta é `429` com corpo
  `{ "error": "mensagem explicando o limite" }`. Os headers padrão
  `RateLimit-*` são enviados nas respostas das rotas com limite por janela —
  dá pra conferir a cota restante sem precisar esperar o `429`:

```bash
curl -i http://localhost:3000/health | grep -i ratelimit
# RateLimit-Limit: 50
# RateLimit-Remaining: 49
# RateLimit-Reset: 3600
```

---

## Endpoints

### GET /health

Healthcheck do serviço. Usado pelo `HEALTHCHECK` do Docker e por
monitoramento externo (ex.: UptimeRobot) para saber se o processo está de
pé e se a sessão com o portal do IBPT está ativa.

**Autenticação:** nenhuma, **nunca** — mesmo com `API_KEYS`/`ADMIN_KEY`
configurados. Também não consome cota de rate limit. Isso é intencional: o
`HEALTHCHECK` do Docker e as probes de K8s/ECS não enviam o header
`x-api-key`, então um `/health` protegido responderia `401` e deixaria o
container permanentemente `unhealthy`. A resposta não expõe nada sensível.

**Requisição:**

```bash
curl http://localhost:3000/health
```

**Resposta `200`:**

```json
{
  "status": "ok",
  "autenticado": true,
  "uptimeSeconds": 86400.5,
  "timestamp": "2026-07-19T12:00:00.000Z"
}
```

| Campo           | Tipo    | Descrição                                                        |
|-----------------|---------|------------------------------------------------------------------|
| `status`        | string  | Sempre `"ok"` quando o processo está de pé                       |
| `autenticado`   | boolean | Se há sessão ativa com o portal do IBPT neste processo           |
| `uptimeSeconds` | number  | Tempo de vida do processo Node, em segundos                      |
| `timestamp`     | string  | Data/hora atual do servidor (ISO 8601)                           |

> `autenticado: false` é normal logo após o processo subir, antes da
> primeira execução do fluxo completo — não é um erro.

---

### GET /versions

Lista os identificadores de todas as versões de tabela já baixadas e
extraídas, da mais recente para a mais antiga. Útil pra popular, por
exemplo, um seletor de versão numa tela administrativa.

**Autenticação:** nenhuma por padrão (login comum, se `API_KEYS` estiver configurado).

**Requisição:**

```bash
curl http://localhost:3000/versions
```

**Resposta `200`:**

```json
{
  "versions": ["26.1.L", "25.2.K", "25.1.J"]
}
```

Se nenhuma versão foi baixada ainda: `{ "versions": [] }` (com status `200`,
não é erro — só significa que o fluxo de download ainda não rodou com
sucesso nenhuma vez).

---

### GET /latest

Retorna a versão mais recente já baixada e a lista dos arquivos CSV
disponíveis nela (um por UF). É o endpoint mais usado no dia a dia: quase
sempre você quer "a tabela mais nova", não uma versão específica.

**Autenticação:** nenhuma por padrão (login comum, se `API_KEYS` estiver configurado).

**Requisição:**

```bash
curl http://localhost:3000/latest
```

**Resposta `200`:**

```json
{
  "version": "26.1.L",
  "arquivos": [
    "TabelaIBPTaxAC26.1.L.csv",
    "TabelaIBPTaxAL26.1.L.csv",
    "TabelaIBPTaxSP26.1.L.csv"
  ]
}
```

**Erros:**

| Status | Quando                          | Corpo                                          |
|:------:|---------------------------------|------------------------------------------------|
| 404    | Nenhuma versão baixada ainda    | `{ "error": "Nenhuma versão baixada ainda." }` |

```bash
# Exemplo de chamada que resulta em 404 (instância recém-instalada, sem nenhum download ainda)
curl -i http://localhost:3000/latest
# HTTP/1.1 404 Not Found
# { "error": "Nenhuma versão baixada ainda." }
```

---

### GET /tables

Lista **todas** as versões baixadas, cada uma com seus respectivos arquivos
CSV. É a visão completa do acervo local — equivalente a chamar
`/tables/:version` para cada versão de `/versions`, mas em uma única
requisição.

**Autenticação:** nenhuma por padrão (login comum, se `API_KEYS` estiver configurado).

**Requisição:**

```bash
curl http://localhost:3000/tables
```

**Resposta `200`:**

```json
{
  "tabelas": [
    {
      "version": "26.1.L",
      "arquivos": ["TabelaIBPTaxSP26.1.L.csv", "TabelaIBPTaxRJ26.1.L.csv"]
    },
    {
      "version": "25.2.K",
      "arquivos": ["TabelaIBPTaxSP25.2.K.csv", "TabelaIBPTaxRJ25.2.K.csv"]
    }
  ]
}
```

Se nenhuma versão foi baixada ainda: `{ "tabelas": [] }`.

---

### GET /tables/:version

Lista os arquivos CSV de **uma versão específica** — útil quando você
precisa consultar (ou comparar) uma versão antiga, não necessariamente a
mais recente.

**Autenticação:** nenhuma por padrão (login comum, se `API_KEYS` estiver configurado).

**Parâmetros de rota:**

| Parâmetro | Tipo   | Restrições            | Exemplo   |
|-----------|--------|-----------------------|-----------|
| `version` | string | 1 a 50 caracteres     | `26.1.L`  |

**Requisição:**

```bash
curl http://localhost:3000/tables/26.1.L
```

**Resposta `200`:**

```json
{
  "version": "26.1.L",
  "arquivos": ["TabelaIBPTaxAC26.1.L.csv", "TabelaIBPTaxSP26.1.L.csv"]
}
```

**Erros:**

| Status | Quando                        | Corpo                                              |
|:------:|-------------------------------|-----------------------------------------------------|
| 400    | Parâmetro de versão inválido  | `{ "error": "Parâmetro de versão inválido." }`     |
| 404    | Versão inexistente localmente | `{ "error": "Versão 26.1.L não encontrada." }`     |

```bash
# Versão que nunca foi baixada -> 404
curl -i http://localhost:3000/tables/99.9.Z
# HTTP/1.1 404 Not Found
# { "error": "Versão 99.9.Z não encontrada." }
```

---

### GET /tables/:version/:uf

Baixa o **conteúdo CSV** da tabela de alíquotas de uma UF específica em uma
versão específica — o endpoint que a maioria das integrações realmente usa
para obter os dados de tributação. É o único endpoint que serve arquivo
(≈2 MB por CSV) em vez de JSON.

**Autenticação:** nenhuma por padrão (login comum, se `API_KEYS` estiver configurado).

**Parâmetros de rota:**

| Parâmetro | Tipo   | Restrições                       | Exemplo  |
|-----------|--------|----------------------------------|----------|
| `version` | string | 1 a 50 caracteres                | `26.1.L` |
| `uf`      | string | Exatamente 2 letras (sigla da UF) | `SP`     |

**Requisição (salvando o arquivo):**

```bash
curl -O -J http://localhost:3000/tables/26.1.L/SP
# salva localmente como TabelaIBPTaxSP26.1.L.csv (nome real do arquivo)
```

**Requisição (só inspecionando os headers, sem baixar o corpo):**

```bash
curl -I http://localhost:3000/tables/26.1.L/SP
# HTTP/1.1 200 OK
# Content-Disposition: attachment; filename="TabelaIBPTaxSP26.1.L.csv"
# Cache-Control: public, max-age=2592000, immutable
# Content-Type: text/csv; charset=UTF-8
```

**Resposta `200`:** o arquivo CSV como download. Headers relevantes:

- `Content-Disposition: attachment; filename="TabelaIBPTaxSP26.1.L.csv"` —
  preserva o nome real do arquivo em disco.
- `Cache-Control: public, max-age=2592000, immutable` — o conteúdo de uma
  versão+UF nunca muda depois de publicado, então clientes/proxies podem
  cachear por 30 dias sem revalidar (bom para reduzir custo de banda em
  produção).

Cada CSV traz, por produto/serviço (classificado por NCM/NBS), a carga
tributária aproximada federal/estadual/municipal, no layout oficial
publicado pelo portal De Olho no Imposto (Lei 12.741/2012) — abra um
arquivo baixado para conferir o cabeçalho e o separador usados na versão
atual.

**Erros:**

| Status | Quando                                             | Corpo                                                                 |
|:------:|-----------------------------------------------------|------------------------------------------------------------------------|
| 400    | Versão ou UF fora do formato esperado              | `{ "error": "Parâmetros inválidos. Informe versão e UF (2 letras), ex.: /tables/26.1.L/SP." }` |
| 404    | UF não existe na versão (ou versão não existe)     | `{ "error": "Tabela para UF XX não encontrada na versão 26.1.L." }`   |
| 429    | Teto mensal global de downloads atingido           | `{ "error": "Limite mensal de downloads de tabelas atingido (máximo 10000/mês, todos os IPs somados). Tente novamente no próximo mês." }` |

```bash
# UF com formato inválido (mais de 2 letras) -> 400
curl -i http://localhost:3000/tables/26.1.L/SAO
# HTTP/1.1 400 Bad Request
# { "error": "Parâmetros inválidos. Informe versão e UF (2 letras), ex.: /tables/26.1.L/SP." }

# UF válida mas inexistente na versão -> 404
curl -i http://localhost:3000/tables/26.1.L/ZZ
# HTTP/1.1 404 Not Found
# { "error": "Tabela para UF ZZ não encontrada na versão 26.1.L." }
```

> O teto mensal (`MONTHLY_TABLE_DOWNLOAD_LIMIT`, padrão 10000) soma **todos**
> os IPs e logins; o contador reinicia no primeiro dia do mês seguinte. Os
> parâmetros também passam por proteção contra *path traversal* — valores
> como `../../.env` no lugar da UF nunca alcançam o sistema de arquivos,
> mesmo que passem pela validação de formato.

---

### GET /download

Dispara **sob demanda** o fluxo completo de obtenção de uma nova tabela:
login no portal do IBPT → verificação de versão disponível → solicitação de
geração → polling do histórico → download do ZIP → extração dos CSVs por UF
(ver diagrama em [Como funciona](#como-funciona)). É o mesmo fluxo executado
automaticamente pelo agendador (padrão: dias 1 a 10 de cada mês às 06:00) —
chamar manualmente serve para forçar uma checagem imediata (ex.: testar a
integração, ou recuperar um dia em que o agendador não rodou).

**Autenticação:** nenhuma por padrão; exige `ADMIN_KEY` se ele estiver
configurado (um login comum de `API_KEYS` **não** é suficiente aqui).
Recomendado configurar antes de expor a API publicamente, já que este
endpoint dispara login real no portal do IBPT.

**Rate limit:** global e restritivo — padrão 3 chamadas por hora, somando
todas as origens.

**Requisição:**

```bash
curl http://localhost:3000/download
# com autenticação ativa:
curl -H "x-api-key: SUA_ADMIN_KEY" http://localhost:3000/download
```

**Comportamento importante:**

- **Idempotente por versão**: antes de solicitar, o sistema compara a
  "Última versão disponível" anunciada no portal com a mais recente já
  baixada. Se forem iguais, nada é solicitado e a resposta indica
  `baixado: false` — chamar `/download` repetidas vezes no mesmo dia não
  reprocessa a mesma tabela.
- **Execução única**: se uma execução já estiver em andamento (ex.: o
  agendador disparou ao mesmo tempo), a chamada reaproveita a execução
  corrente em vez de iniciar outra — nunca dois downloads simultâneos.
- **Demorado**: a geração da tabela pelo portal pode levar vários minutos —
  a resposta HTTP só chega quando o fluxo termina (ou falha). Configure um
  timeout de cliente generoso se chamar programaticamente.
- Cada solicitação **real** (que de fato encontrou versão nova) conta para
  o limite mensal de execuções (`MONTHLY_EXECUTION_LIMIT`, padrão 5), que
  dispara alerta por e-mail ao ser ultrapassado.

**Resposta `200`** quando não havia nada novo (campos de `FluxoResultado`):

```json
{
  "version": "26.1.L",
  "baixado": false
}
```

**Resposta `200`** quando uma versão nova foi baixada:

```json
{
  "version": "26.2.M",
  "baixado": true,
  "caminho": "tables/26.2.M"
}
```

| Campo     | Tipo    | Descrição                                                              |
|-----------|---------|------------------------------------------------------------------------|
| `version` | string  | Identificador da versão processada                                     |
| `baixado` | boolean | `true` se uma nova tabela foi de fato baixada; `false` se não havia nada novo |
| `caminho` | string? | Diretório onde os CSVs foram extraídos (presente apenas quando `baixado: true`) |

**Erros:**

| Status | Causa (classe de erro)        | Quando                                                        |
|:------:|-------------------------------|-----------------------------------------------------------------|
| 401    | `AuthenticationError`         | Credenciais do IBPT (`IBPT_EMAIL`/`IBPT_PASSWORD`) rejeitadas pelo portal |
| 409    | `VersionAlreadyExistsError`   | A versão já foi baixada e extraída anteriormente               |
| 429    | Rate limit                    | Mais de 3 chamadas (padrão) na janela de 60 min                |
| 502    | `ParsingError` / `NetworkError` / `DownloadError` | HTML do portal não interpretável, falha de rede, ou ZIP corrompido/incompleto |
| 504    | `HistoryTimeoutError`         | A geração da tabela não terminou dentro do tempo máximo de espera |

```bash
# Versão que já existe em tables/ -> 409, sem reprocessar
curl -i http://localhost:3000/download
# HTTP/1.1 409 Conflict
# { "error": "Versão 26.1.L já foi baixada anteriormente." }
```

---

## Exemplo de uso completo

Cenário real: um sistema de e-commerce precisa exibir, no checkout, a carga
tributária aproximada dos produtos vendidos (exigência da Lei 12.741/2012) e
quer sempre usar a tabela mais recente do seu estado (aqui, SP).

```bash
BASE_URL="http://localhost:3000"

# 1. Confirma que a API está no ar e autenticada com o portal do IBPT
curl -s "$BASE_URL/health"
# { "status": "ok", "autenticado": true, ... }

# 2. Descobre qual é a versão mais recente disponível localmente
curl -s "$BASE_URL/latest"
# { "version": "26.1.L", "arquivos": [...] }

# 3. Baixa o CSV da UF desejada dessa versão
curl -s -O -J "$BASE_URL/tables/26.1.L/SP"
# salva TabelaIBPTaxSP26.1.L.csv no diretório atual

# 4. (Opcional) Fora do horário do agendador, força uma checagem manual de
#    versão nova — por exemplo, num botão "atualizar tabela" no seu painel
#    administrativo:
curl -s "$BASE_URL/download"
# { "version": "26.1.L", "baixado": false }   <- nenhuma novidade
```

A partir daqui, o CSV baixado no passo 3 é processado dentro do **seu**
sistema (ex.: um job que importa a tabela para o banco de dados e faz o
`lookup` por NCM na hora de montar a nota fiscal) — a API só cuida de manter
a tabela sempre atualizada e disponível para download; ela não interpreta o
conteúdo tributário por você.

---

## Consumindo a API no seu código

**JavaScript (Node.js / navegador, com `fetch`):**

```javascript
async function baixarTabelaMaisRecente(uf) {
  const base = 'http://localhost:3000';

  const latest = await fetch(`${base}/latest`).then((r) => r.json());
  if (!latest.version) throw new Error('Nenhuma versão disponível ainda.');

  const resposta = await fetch(`${base}/tables/${latest.version}/${uf}`);
  if (!resposta.ok) {
    const erro = await resposta.json();
    throw new Error(`Falha ao baixar tabela: ${erro.error}`);
  }

  return resposta.text(); // conteúdo CSV como string
}

baixarTabelaMaisRecente('SP').then(console.log);
```

**Python (com `requests`):**

```python
import requests

BASE_URL = "http://localhost:3000"

def baixar_tabela_mais_recente(uf: str) -> str:
    latest = requests.get(f"{BASE_URL}/latest").json()
    if "version" not in latest:
        raise RuntimeError("Nenhuma versão disponível ainda.")

    resposta = requests.get(f"{BASE_URL}/tables/{latest['version']}/{uf}")
    resposta.raise_for_status()
    return resposta.text  # conteúdo CSV como string

print(baixar_tabela_mais_recente("SP")[:200])
```

> Com autenticação ativa (`API_KEYS`/`ADMIN_KEY` configurados), adicione o
> header `x-api-key` em cada requisição:
> `fetch(url, { headers: { 'x-api-key': 'SUA_CHAVE' } })` no JS, ou
> `requests.get(url, headers={"x-api-key": "SUA_CHAVE"})` no Python.

---

## Formato de erro

Toda resposta de erro, em qualquer endpoint, segue o mesmo formato:

```json
{
  "error": "mensagem descritiva em português"
}
```

Rotas inexistentes retornam
`404 { "error": "Rota não encontrada: GET /caminho" }`.

## Tabela de códigos de status

| Status | Significado geral                                                     |
|:------:|-----------------------------------------------------------------------|
| 200    | Sucesso                                                                |
| 400    | Parâmetro de rota inválido (validação com zod)                        |
| 401    | Falha de autenticação no portal IBPT (ou chave de API inválida, se a autenticação opcional for ativada) |
| 404    | Recurso não encontrado (versão, UF ou rota)                           |
| 409    | Versão já baixada anteriormente (`/download`)                          |
| 429    | Rate limit ou teto mensal excedido                                     |
| 500    | Erro interno não mapeado                                               |
| 502    | Falha ao interagir com o portal do IBPT (rede, parsing ou download)    |
| 504    | Timeout esperando a geração da tabela no portal                        |
