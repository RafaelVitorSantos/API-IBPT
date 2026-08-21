# ibpt-downloader

Automação, via HTTP puro (sem Selenium/Playwright/Puppeteer), do download das
tabelas de alíquotas do IBPT disponibilizadas pelo portal **De Olho no
Imposto**. O sistema realiza login, solicita a geração da tabela para um
CNPJ, acompanha o histórico até a geração terminar, baixa o ZIP, extrai os
CSVs por UF e disponibiliza tudo através de uma API REST — além de repetir o
processo automaticamente todos os dias em busca de novas versões.

## Sumário

- [Arquitetura](#arquitetura)
- [Fluxo de execução](#fluxo-de-execução)
- [Instalação](#instalação)
- [Configuração](#configuração)
- [Execução](#execução)
- [Endpoints da API](#endpoints-da-api)
- [Estrutura de diretórios](#estrutura-de-diretórios)
- [Logs](#logs)
- [Tratamento de erros](#tratamento-de-erros)
- [Testes](#testes)
- [Troubleshooting](#troubleshooting)

## Arquitetura

O projeto segue princípios de **Clean Architecture**, **SOLID** e injeção de
dependência via construtor (sem framework de DI — o `src/index.ts` é a
*composition root* que instancia e conecta tudo manualmente).

```
src/
  index.ts              Composition root: monta dependências, sobe a API e o agendador
  config.ts              Carrega e valida variáveis de ambiente (zod)
  logger.ts               Configura o Winston (console + arquivos)
  types.ts                 Interfaces de domínio e classes de erro customizadas
  gracefulShutdown.ts       Encerramento gracioso em SIGTERM/SIGINT
  ApiServer.ts              Servidor Express e definição das rotas REST

  services/
    AuthService.ts           Login, sessão (cookie jar) e extração de anti-forgery token
    IBPTService.ts             Orquestrador do fluxo completo (facade/use case), decide se há versão nova
    HistoryService.ts           Consulta e faz polling do histórico de gerações
    DownloadService.ts           Download do ZIP e extração dos CSVs
    SchedulerService.ts           Agendamento via node-cron (dias 1-10)
    UsageTracker.ts               Contador mensal de execuções reais + gatilho de alerta
    AlertService.ts                Envio dos e-mails de notificação (nodemailer)
    RetentionService.ts             Limpeza de versões antigas (retenção rolante de 12 meses)

  parser/
    HistoryParser.ts           Interpretação (Cheerio/regex) do HTML do histórico e da página de Solicitar

  utils/
    delay.ts                    Promise de espera
    extract.ts                   Extração de ZIP (adm-zip)
    files.ts                      Listagem/leitura de versões e tabelas, com proteção path traversal
```

Cada serviço depende apenas de abstrações (`HttpSession`, `AppConfig`,
`Logger`) injetadas via construtor, o que permite testá-los isoladamente com
mocks — sem nenhuma chamada HTTP real nos testes unitários.

`IBPTService` é a *fachada* que conhece o fluxo de negócio (login → solicitar
→ aguardar histórico → baixar → extrair) e depende de `AuthService`,
`HistoryService` e `DownloadService` apenas por meio de suas interfaces
públicas.

## Fluxo de execução

1. **Login** (`AuthService`): `GET /Site/Entrar` → extrai
   `__RequestVerificationToken` do HTML com Cheerio → `POST /Usuario/Login`
   (`application/x-www-form-urlencoded`, campos `__RequestVerificationToken`,
   `Email`, `Senha`) → cookies de sessão mantidos automaticamente via
   `tough-cookie` + `axios-cookiejar-support` (confirmado, contra o portal
   real, que o servidor define os cookies `ASP.NET_SessionId` e
   `__RequestVerificationToken`, e que ambos são reenviados automaticamente
   nas requisições seguintes da mesma sessão). Se o portal devolver a tela de
   login novamente (ou uma mensagem de validação), lança `AuthenticationError`.
2. **Solicitação** (`IBPTService`, internamente): `GET
   /TabelaAliquota/Solicitar?cnpj={CNPJ}` para obter um token de verificação
   válido para o formulário → `POST /TabelaAliquota/Solicitar?cnpj={CNPJ}`
   com os campos `__RequestVerificationToken`, `Estados` (multi-valor — o
   projeto sempre solicita todas as 27 UFs) e `FinalidadeArquivo=Tabela`.
   **O CNPJ vai na query string, não no corpo do POST** — o formulário real
   não possui nenhum campo `Cnpj`; isso foi confirmado contra o portal em
   produção (ver Troubleshooting).
3. **Histórico** (`HistoryService.waitForDownloadLink`): `GET
   /TabelaAliquota/Historico?cnpj={CNPJ}` (o CNPJ também é obrigatório aqui
   como query string), interpretado via Cheerio (`HistoryParser`).
   Enquanto a linha mais recente exibir "Em processamento...", a consulta se
   repete a cada `CHECK_INTERVAL` segundos. Assim que surgir o link de
   download (`<a href="https://s3....">`), o polling para. Um tempo máximo de
   espera interno evita loops infinitos, lançando `HistoryTimeoutError`.
4. **Download** (`DownloadService.downloadZip`): baixa o ZIP como stream e
   salva em `downloads/VERSAO.zip` (ex.: `downloads/26.1.L.zip`), validando o
   tamanho recebido contra o cabeçalho `Content-Length` (quando presente) e
   rejeitando arquivos de 0 bytes — detectando downloads incompletos mesmo
   quando a conexão se encerra sem emitir um evento de erro.
5. **Extração** (`DownloadService.extractZip`): extrai o ZIP para
   `tables/VERSAO/`, com um `.csv` por UF (ex.: `tables/26.1.L/SP.csv`). Um
   ZIP corrompido (estrutura inválida) ou sem nenhum arquivo dentro é
   rejeitado com `DownloadError` em vez de criar uma pasta de versão vazia.
6. **Idempotência**: antes de baixar, verifica se `tables/VERSAO/` já existe;
   se existir, lança `VersionAlreadyExistsError` — que tanto o fluxo
   principal quanto o agendador tratam como "nada a fazer", sem repetir o
   download.

Ao rodar `npm start`, esse fluxo completo é disparado uma vez na
inicialização, a API REST sobe imediatamente (sem esperar o fluxo terminar) e
o agendador diário é registrado — falhas no fluxo inicial são logadas, mas
não derrubam o processo.

### Resiliência a sessão expirada

`IBPTService` mantém um flag `isAuthenticated()` para evitar logins
redundantes dentro do mesmo processo. Isso é seguro dentro de uma única
execução do fluxo, mas o agendador diário roda 24h depois — tempo mais do que
suficiente para a sessão ASP.NET do portal expirar no servidor, mesmo que o
processo Node continue no ar acreditando estar autenticado. Se isso
acontecer, o portal responde aos GETs/POSTs subsequentes com HTTP 200
redirecionado silenciosamente para `/Site/Entrar` (não com 401/403), o que já
foi comprovado contra o sistema real.

Por isso, `HistoryService.getHistory()` e `IBPTService.solicitarGeracao()`
verificam explicitamente se a resposta final foi redirecionada para a tela
de login e, nesse caso, lançam `AuthenticationError` em vez de silenciosamente
interpretar a página de login como se fosse a página esperada. Quando isso
ocorre em uma tentativa que já assumia sessão válida, `IBPTService` força um
novo login e repete o fluxo automaticamente **uma única vez**; se a
`AuthenticationError` persistir mesmo após um login que acabou de ser
refeito nesta mesma tentativa (ex.: credenciais realmente inválidas), o erro
é propagado imediatamente, sem novas tentativas.

### Proteção contra execução concorrente

`IBPTService.executarFluxoCompleto()` guarda a Promise da execução em
andamento. Se o agendador diário disparar exatamente no momento em que uma
chamada manual a `GET /download` também estiver em curso, a segunda chamada
reaproveita a mesma execução em vez de iniciar um segundo login/solicitação/
download simultâneo sobre os mesmos arquivos.

## Instalação

Pré-requisitos: Node.js LTS (>= 18).

```bash
npm install
```

## Configuração

Copie `.env.example` para `.env` e preencha os valores:

```bash
cp .env.example .env
```

| Variável         | Obrigatória | Descrição                                                              |
|------------------|:-----------:|--------------------------------------------------------------------------|
| `IBPT_EMAIL`     | sim         | E-mail de acesso ao portal De Olho no Imposto                            |
| `IBPT_PASSWORD`  | sim         | Senha de acesso                                                          |
| `IBPT_CNPJ`      | sim         | CNPJ para o qual a tabela será gerada (com ou sem máscara)                |
| `DOWNLOAD_PATH`  | sim         | Diretório onde os arquivos `.zip` baixados serão salvos                  |
| `CHECK_INTERVAL` | sim         | Intervalo, em segundos, entre verificações do histórico (padrão do fluxo: 10) |
| `API_PORT`       | sim         | Porta em que a API REST ficará disponível                                |
| `IBPT_BASE_URL`  | não         | URL base do portal (padrão: `https://deolhonoimposto.ibpt.org.br`)        |
| `SCHEDULER_CRON` | não         | Expressão cron do agendador (padrão: `0 6 1-10 * *`)                      |
| `SCHEDULER_TIMEZONE` | não     | Fuso IANA em que o `SCHEDULER_CRON` é interpretado (padrão: `America/Sao_Paulo`). Sem ele o agendador cairia no fuso do container, que é UTC |
| `LOG_LEVEL`      | não         | Nível de log do Winston (padrão: `info`)                                  |
| `API_KEYS`       | não         | Logins autorizados a usar a API, formato `login:chave,login2:chave2`     |
| `ADMIN_KEY`      | não         | Chave extra exigida só em `GET /download`, além de um login de `API_KEYS` |
| `MONTHLY_EXECUTION_LIMIT` | não | Execuções reais/mês antes de alertar por e-mail (padrão: `5`)     |
| `SMTP_HOST`      | não         | Servidor SMTP para os e-mails de notificação (sem isso, o envio fica desativado) |
| `SMTP_PORT`      | não         | Porta SMTP (padrão: `587`)                                                |
| `SMTP_SECURE`    | não         | `true` para conexão TLS direta (porta 465); padrão: `false`               |
| `SMTP_USER`      | não         | Usuário de autenticação SMTP                                              |
| `SMTP_PASSWORD`  | não         | Senha/token de autenticação SMTP                                          |
| `ALERT_EMAIL_TO` | não         | E-mail que recebe as notificações (importação concluída, falha na importação e excesso de execuções) |
| `ALERT_EMAIL_FROM` | não       | Remetente do e-mail (padrão: o próprio `SMTP_USER`)                       |
| `DOWNLOAD_RATE_LIMIT_MAX` | não | Chamadas a `/download` toleradas por janela, globalmente (padrão: `3`) |
| `DOWNLOAD_RATE_LIMIT_WINDOW_MINUTES` | não | Duração da janela do rate limit de `/download`, em minutos (padrão: `60`) |
| `READ_RATE_LIMIT_MAX` | não     | Chamadas aos endpoints de leitura toleradas por janela, por IP (padrão: `600`) |
| `READ_RATE_LIMIT_WINDOW_MINUTES` | não | Duração da janela do rate limit de leitura, em minutos (padrão: `60`) |
| `MONTHLY_TABLE_DOWNLOAD_LIMIT` | não | Teto mensal global de downloads de `/tables/:version/:uf`, somando todos os IPs (padrão: `10000`) |
| `RETENTION_MONTHS` | não       | Meses de histórico mantidos em `downloads/`/`tables/` (padrão: `12`)      |

A validação das variáveis é feita com `zod` em `src/config.ts`; se algo
estiver ausente ou mal formatado, o processo falha imediatamente na
inicialização com uma mensagem explicando o campo inválido.

### Controle de acesso por login (ao publicar a API)

A API usa um modelo de **login nomeado**, não uma chave única compartilhada:
você decide explicitamente quem tem acesso, e a API inteira (leitura
incluída) passa a exigir isso quando configurado — não existe mais "rota de
leitura sempre pública".

- **`API_KEYS`** (formato `login:chave,login2:chave2`): cada pessoa
  autorizada ganha seu próprio par login+chave (gere cada chave com
  `openssl rand -hex 16`). Exigido em toda a API — `/versions`, `/latest`,
  `/tables`, `/tables/:version`, `/tables/:version/:uf` e `/download` — via
  header `x-api-key`. **`/health` é a única exceção: fica público de
  propósito**, porque o healthcheck do Docker/orquestrador não tem como
  enviar a chave (ver [GET /health](API.md#get-health)). Se
  `API_KEYS` estiver vazio/ausente, a proteção fica **desativada**
  (conveniente para desenvolvimento local; qualquer um acessa sem chave).
  Para revogar o acesso de alguém, remova a entrada dela do `.env` e reinicie
  o container (`docker compose up -d --build`) — não há painel nem
  autocadastro, é você quem decide.
- **`ADMIN_KEY`**: uma chave adicional e separada, exigida **especificamente**
  em `GET /download` — o único endpoint que aciona login/solicitação reais
  na conta configurada em `IBPT_EMAIL`/`IBPT_PASSWORD`. Um login comum de
  `API_KEYS` (ex.: `joao`) passa na checagem geral, mas **não é suficiente**
  para acionar `/download` sem também ter o `ADMIN_KEY` — só quem tem essa
  chave (normalmente só você) consegue disparar o fluxo real. O `ADMIN_KEY`
  também funciona como um login geral válido para o resto da API (ou seja,
  quem tem `ADMIN_KEY` consegue tudo; quem tem só um login de `API_KEYS`
  consegue tudo, exceto `/download`).

```bash
# Acesso de leitura, com um login comum:
curl -H "x-api-key: chave-do-joao" https://sua-api/tables/26.1.L/SP

# /download exige o ADMIN_KEY, não basta um login comum:
curl -H "x-api-key: chave-do-admin" https://sua-api/download
```

Como a API roda atrás de um proxy reverso (Caddy) em produção, o Express
está configurado com `trust proxy` apontando para exatamente um salto, para
que o rate limit por IP (abaixo) veja o IP real do cliente em vez do IP
interno do proxy.

**Rate limit por IP nos endpoints de leitura** (padrão: 600 chamadas por
hora, configurável via `READ_RATE_LIMIT_MAX`/`READ_RATE_LIMIT_WINDOW_MINUTES`),
compartilhado entre todas as rotas de leitura para o mesmo IP — existe para
conter abuso/bots mesmo entre logins autenticados, não para limitar uso
normal. A checagem de rate limit acontece **antes** da checagem de login,
então nem tentativas de adivinhar uma chave escapam dele.

**`/tables/:version/:uf` tem duas proteções extras**, por ser o único
endpoint que serve conteúdo pesado de arquivo (~2MB por CSV): um header
`Cache-Control: public, max-age=2592000, immutable` (o conteúdo de uma
versão+UF nunca muda depois de publicado, então pedidos repetidos do mesmo
cliente nem chegam a bater no servidor de novo), e um **teto mensal global**
(`MONTHLY_TABLE_DOWNLOAD_LIMIT`, padrão `10000`, somando todos os IPs/logins)
que devolve `429` ao ser atingido, reiniciando no mês seguinte — o rate
limit por IP contém rajadas de uma única origem, mas não o total acumulado
se muitos logins distintos e legítimos gerarem tráfego somado; o teto
mensal cobre esse cenário. Combinado com a compressão gzip/zstd do Caddy
(veja "Deploy com Docker"), que reduz o tamanho real transmitido em ~89%,
cada CSV sai com ~220KB — o teto de 10000 corresponde a ~2,2GB/mês de
egress. Isso cabe folgado em VPS com egress incluso (Hetzner, DigitalOcean)
e passa do 1GB gratuito do Google Cloud Always Free, onde o excedente
custaria centavos. Se o seu ambiente cobra egress caro, baixe o teto.

Além do login, `GET /download` tem um **rate limit próprio, global e
propositalmente restritivo**: no máximo `DOWNLOAD_RATE_LIMIT_MAX` chamadas
(padrão `3`) a cada `DOWNLOAD_RATE_LIMIT_WINDOW_MINUTES` minutos (padrão
`60`), somando **todas** as origens — não é por IP, porque este endpoint não
tem consumidores legítimos múltiplos (só o administrador). Ao exceder, a
resposta é `429`. Para deixar ainda mais restrito, reduza
`DOWNLOAD_RATE_LIMIT_MAX` (ex.: para `1`).

**Recomendação:** defina `API_KEYS` e `ADMIN_KEY` antes de publicar a API em
qualquer hospedagem — sem eles, qualquer um acessa tudo sem chave nenhuma,
inclusive `/download`.

### Por que o agendador roda do dia 1 ao dia 10 sem solicitar à toa

O IBPT costuma publicar uma nova versão da tabela nos primeiros dias de cada
mês, mas **alguns meses têm mais de uma versão nova** — por isso o sistema
não presume "uma vez por mês já basta". Em vez disso, `SCHEDULER_CRON`
(padrão `0 6 1-10 * *` — todo dia às 06:00, apenas nos dias 1 a 10)
apenas define a **janela de quando vale a pena checar**; a decisão de
solicitar ou não uma tabela nova é feita a cada execução, comparando
identificadores de versão de verdade:

1. `IBPTService` faz login e um `GET` leve em `/TabelaAliquota/Solicitar` —
   essa página, mesmo sem nada ser submetido, já expõe o texto **"Última
   versão disponível: `<strong>26.1.L</strong>`"** (confirmado contra o
   portal real).
2. Esse identificador é comparado com a versão mais recente já baixada em
   `tables/`.
3. Se forem **iguais**, não há nada novo: a execução termina aí, sem
   submeter solicitação nem contar como uso real (`baixado: false`).
4. Se forem **diferentes** — inclusive quando já existe uma versão baixada
   este mês mas surgiu uma segunda — a solicitação é enviada normalmente e a
   nova versão é baixada.

Isso significa que o agendador pode rodar todo dia da janela configurada sem
risco de ficar solicitando a mesma tabela repetidamente, e ainda assim
captura corretamente uma segunda versão que apareça no mesmo mês — o que a
abordagem antiga (baseada em "já baixei algo este mês") deixava passar. Se
o texto "Última versão disponível" não for encontrado (ex.: o portal mudou o
layout), o sistema prossegue com a solicitação normalmente em vez de
presumir que não há nada novo — só deixa de solicitar quando tem certeza.

Se o IBPT mudar o calendário de publicação, ajuste `SCHEDULER_CRON` no
`.env` de acordo (o valor é uma expressão cron padrão de 5 campos —
`minuto hora dia-do-mês mês dia-da-semana`).

### Alerta por e-mail de uso excessivo

`GET /download` continua disponível para disparo manual (útil para testes
ou para recuperar um dia perdido), mas isso significa que, se o `ADMIN_KEY`
vazar, alguém poderia ficar chamando o endpoint repetidamente. A checagem de
versão acima já evita que isso baixe a mesma tabela várias vezes, mas cada
chamada ainda faz um login real — e se a versão disponível realmente mudar
no meio de um ataque, cada chamada viraria uma solicitação real.

Por isso, `UsageTracker` conta quantas vezes uma solicitação de verdade foi
enviada (não a checagem leve de versão) em cada mês — persistido em
`logs/uso-mensal.json`, sobrevive a reinícios do processo. Ao ultrapassar
`MONTHLY_EXECUTION_LIMIT` (padrão `5` — o esperado é bem menos que isso na
maioria dos meses, já que só conta solicitações que realmente encontraram
algo novo), um e-mail de alerta é enviado via SMTP (uma única vez por mês,
não fica repetindo a cada nova execução). Sem `SMTP_HOST`/`ALERT_EMAIL_TO`
configurados, o alerta fica desativado e vira apenas um log de aviso — nunca
derruba o processo principal por estar mal configurado ou indisponível.

### Notificações por e-mail da importação

Preenchendo `SMTP_HOST` e `ALERT_EMAIL_TO`, o resultado de cada importação
chega por e-mail. São dois casos, e um silêncio proposital:

- **Importação concluída** — disparada só quando uma versão nova é de fato
  baixada e extraída. Traz a versão, o caminho em disco e a data/hora (no
  fuso de `SCHEDULER_TIMEZONE`, não em UTC).
- **Falha na importação** — disparada quando o fluxo falha de verdade. Além
  do tipo e da mensagem do erro, traz uma **causa provável** traduzida do
  tipo da exceção: credenciais recusadas, portal fora do ar, layout do site
  alterado, timeout na geração, ou falha de download/disco. A ideia é não
  precisar abrir o log só para saber o que aconteceu.
- **Nada quando não há versão nova.** Esse é o caso normal na maioria dos
  dias em que o agendador roda, e notificar sobre ele viraria ruído diário.
  `VersionAlreadyExistsError` também é explicitamente excluída do e-mail de
  falha, pelo mesmo motivo.

A notificação acontece na fronteira pública do `IBPTService`
(`executarFluxoCompleto`), e não dentro do fluxo interno: lá dentro uma
`AuthenticationError` ainda pode virar um retry bem-sucedido, e avisar
naquele ponto mandaria e-mail de um erro que se resolveu sozinho.

Como o gancho está na entrada pública, ele cobre os três caminhos que
disparam uma importação: a verificação no boot, o agendador e o `GET
/download` manual. No funcionamento normal isso dá **um e-mail por dia** de
falha enquanto o problema persistir — um por disparo do agendador. Um
reinício do container ou uma chamada manual a `/download` no mesmo dia
somam e-mails extras.

O transporte SMTP usa timeouts explícitos de 10s (conexão, greeting e
socket). Sem eles valeriam os padrões do `nodemailer` — 30s, 2min e 10min —
e um SMTP inalcançável (porta 587 bloqueada pelo provedor é o caso comum)
seguraria o fluxo de importação junto, já que o envio é aguardado.

### Retenção de dados (janela rolante de 12 meses)

`downloads/*.zip` e `tables/VERSAO/` crescem para sempre se nada os limpar —
um ZIP real chega a ~120MB, e isso se acumula mês a mês. `RetentionService`
remove automaticamente qualquer versão mais antiga que `RETENTION_MONTHS`
(padrão **12**): em qualquer data, mantém tudo desde o mesmo mês do ano
anterior (ex.: em julho de 2026, mantém a partir de julho de 2025) e apaga o
resto — tanto o ZIP em `downloads/` quanto a pasta extraída em `tables/`.

A idade de cada versão é determinada pela data de modificação do próprio
`downloads/VERSAO.zip` (um arquivo escrito uma única vez e nunca mais
tocado depois do download — um indicador confiável). Se o ZIP já não existir
mais, cai no fallback da data de modificação da pasta extraída.

A limpeza roda automaticamente uma vez na inicialização e a cada disparo do
agendador (reaproveita o mesmo cron da checagem de versão nova, já que
retenção não é sensível a horário exato). Uma falha ao remover uma versão
específica (ex.: arquivo em uso) é logada como aviso e não impede a limpeza
das demais nem o funcionamento normal do sistema.

## Execução

```bash
npm run build   # compila TypeScript -> dist/
npm start       # executa dist/index.js
```

Durante o desenvolvimento, com recarregamento automático:

```bash
npm run dev
```

Ao iniciar, o sistema:

1. Sobe a API REST na porta `API_PORT`.
2. Registra o agendador diário (`SCHEDULER_CRON`).
3. Executa o fluxo completo uma vez (login → solicitação → histórico →
   download → extração), respeitando a idempotência por versão.

### Deploy com Docker

O `Dockerfile` (multi-stage: build compila o TypeScript, produção só leva
`dist/` + dependências de produção, expõe um `HEALTHCHECK` em `GET /health`)
foi testado de ponta a ponta — build real, container rodando, `/health`
respondendo, healthcheck do Docker reportando `healthy`, e volumes
persistindo dados no host.

O processo da aplicação roda como usuário não-root (`node`), mas o
container **inicia como root**: isso é necessário porque `downloads/`,
`tables/` e `logs/` são bind mounts (volumes apontando para pastas do host,
não volumes nomeados do Docker) e, se o Docker os criar automaticamente na
primeira subida (porque ainda não existiam no host), eles ficam com dono
`root:root` — um processo rodando como `node` não teria permissão de
escrita neles. Por isso o `docker-entrypoint.sh` roda como root só para
corrigir a propriedade (`chown -R node:node`) desses três diretórios, e
então usa `su-exec` para derrubar privilégio e rodar a aplicação de fato
como `node`, nunca como root. Sem isso, `/download` falha com
`EACCES: permission denied` ao tentar salvar o ZIP — foi exatamente o que
aconteceu na primeira implantação real (Linux/GCP), já que esse tipo de
permissão não é reproduzido no Docker Desktop do Windows/Mac (que não
aplica ownership Unix da mesma forma em bind mounts).

```bash
cp .env.example .env   # preencha com suas credenciais reais
docker compose up -d --build
```

O `docker-compose.yml` já monta `./downloads`, `./tables` e `./logs` como
volumes — **sem isso, tudo se perde a cada redeploy do container**. Para
rodar sem compose:

```bash
docker build -t ibpt-downloader .
docker run -d --name ibpt-downloader \
  --env-file .env \
  -p 3000:3000 \
  -v $(pwd)/downloads:/app/downloads \
  -v $(pwd)/tables:/app/tables \
  -v $(pwd)/logs:/app/logs \
  ibpt-downloader
```

Para hospedar numa VM sempre-gratuita (Oracle Cloud/Google Cloud), instale o
Docker na VM, copie o repositório (ou só `Dockerfile` + `docker-compose.yml`
+ `.env`), e rode o `docker compose up -d --build` de dentro dela.

### Deploy em produção com HTTPS (recomendado: VPS + Caddy)

O `docker-compose.yml` acima é suficiente para rodar, mas expõe a API em
HTTP puro na porta 3000 — se essa porta for alcançável pela internet, o
header `x-api-key` e as credenciais do IBPT trafegam sem criptografia. Para
expor publicamente, coloque um proxy reverso na frente fazendo TLS. Passo a
passo com um VPS Linux (Ubuntu/Debian) e [Caddy](https://caddyserver.com/)
(HTTPS automático via Let's Encrypt, sem configuração manual de certificado):

1. **Provisione um VPS pequeno** (ex.: Hetzner CX22, DigitalOcean Basic
   Droplet — ambos na faixa de poucos dólares/mês; 1 vCPU e 1-2GB de RAM já
   sobram para esse serviço).
2. **Aponte um domínio/subdomínio** para o IP do VPS (registro DNS tipo A,
   ex.: `ibpt.seudominio.com.br → <IP do VPS>`).
3. **Instale o Docker** no VPS (`curl -fsSL https://get.docker.com | sh` na
   maioria das distros) e o firewall:
   ```bash
   sudo ufw allow 22/tcp    # SSH
   sudo ufw allow 80/tcp    # Caddy: desafio ACME / redirect HTTPS
   sudo ufw allow 443/tcp   # Caddy: HTTPS
   sudo ufw enable
   ```
   Note que a porta 3000 (a API em si) **não** é liberada no firewall — só é
   alcançável de dentro da rede interna do Docker Compose, pelo Caddy.
4. **Copie o repositório** para o VPS (`git clone` de um repositório privado,
   ou `scp` do diretório inteiro) e crie o `.env` de produção lá (nunca
   commitar; `ADMIN_KEY` gerada com `openssl rand -hex 32` e cada login de
   `API_KEYS` com `openssl rand -hex 16`).
5. **Troque `-p "${API_PORT:-3000}:3000"` por `expose: ["3000"]`** no
   serviço `ibpt-downloader` do `docker-compose.yml` (assim ele só é
   alcançável pelos outros serviços do compose, não pelo host/internet
   diretamente) e adicione o serviço do Caddy ao mesmo arquivo:
   ```yaml
   services:
     ibpt-downloader:
       # ... (igual ao que já existe, trocando "ports" por "expose")
       expose:
         - "3000"

     caddy:
       image: caddy:2-alpine
       restart: unless-stopped
       ports:
         - "80:80"
         - "443:443"
       volumes:
         - ./Caddyfile:/etc/caddy/Caddyfile:ro
         - caddy_data:/data
       depends_on:
         - ibpt-downloader

   volumes:
     caddy_data:
   ```
6. **Copie `Caddyfile.example` para `Caddyfile`** e troque `seu-dominio.com`
   pelo domínio real apontado no passo 2. O `encode gzip zstd` já incluído
   comprime as respostas antes de sair para a internet — testado com um CSV
   real (~2MB), a compressão reduziu para ~217KB (~89% menor), o que reduz
   bastante o consumo da franquia gratuita de egress da nuvem para os
   endpoints de tabela (veja "Endpoints públicos vs. protegidos").
7. Suba tudo: `docker compose up -d --build`. Teste de fora:
   `curl https://ibpt.seudominio.com.br/health` — deve responder `200` com
   certificado válido (emitido automaticamente na primeira subida).

#### Conseguindo o VPS do passo 1 de graça: Google Cloud Free Tier

O nível **"Always Free"** do Google Cloud inclui uma instância `e2-micro`
para sempre (não é trial de 90 dias — é indefinido, desde que fique dentro
dos limites gratuitos). É o substituto direto do passo 1 acima, sem custo:

1. Crie uma conta em [console.cloud.google.com](https://console.cloud.google.com/)
   (login com conta Google) e crie um projeto. É pedido cartão de crédito
   para verificação de identidade, mas a instância `e2-micro` dentro dos
   limites do Always Free não é cobrada.
2. **Compute Engine → VM instances → Create Instance.**
   - **Região**: precisa ser uma das elegíveis ao Always Free —
     `us-west1`, `us-central1` ou `us-east1`.
   - **Machine type**: série **E2**, tipo **`e2-micro`**.
   - **Boot disk**: Ubuntu (22.04 LTS ou mais recente), disco **Standard
     persistent** (não SSD/Balanced) até **30GB** — assim fica dentro do
     limite gratuito.
   - Marque as caixas **"Allow HTTP traffic"** e **"Allow HTTPS traffic"**
     — o Google já cria as regras de firewall para as portas 80/443
     automaticamente, sem precisar mexer manualmente numa Security List
     como na Oracle.
   - Create.
3. **Conecte via SSH direto do navegador**: na lista de VM instances, botão
   **SSH** ao lado da instância — abre um terminal na própria página do
   Console, sem precisar gerenciar chave privada manualmente.
4. Dentro da VM, siga a partir do passo 3 do roteiro genérico acima
   (instalar Docker, copiar o projeto, `.env`, Caddy, `docker compose up`).
5. **Reserve o IP externo como estático** (VPC network → IP addresses →
   promova o IP efêmero da instância para estático) — enquanto atrelado a
   uma instância em execução, isso não tem custo, e evita que o IP mude se a
   VM for reiniciada, o que quebraria o apontamento de DNS.
6. Sem domínio próprio, use um serviço de DNS dinâmico gratuito para obter
   um hostname público apontando para o IP estático do passo 5, e use esse
   hostname no lugar de `seu-dominio.com` no `Caddyfile` (passo 6 do roteiro
   genérico).

**Checklist antes de considerar "em produção":**

- [ ] Proxy reverso com HTTPS na frente (acima); porta 3000 não exposta
      diretamente.
- [ ] `.env` de produção com `API_KEYS`/`ADMIN_KEY` fortes e credenciais
      reais do IBPT, criado direto no servidor (nunca commitado).
- [ ] Firewall liberando só 22/80/443.
- [ ] Confirmar que o servidor tem saída de rede para
      `deolhonoimposto.ibpt.org.br` (alguns provedores bloqueiam egress por
      padrão).
- [ ] `docker compose up -d --build` rodando com os três volumes
      (`downloads`, `tables`, `logs`) montados — sem isso, um redeploy
      apaga tudo.
- [ ] **Uma instância só.** Todo o estado são arquivos em disco (tabelas,
      contadores mensais); com réplicas você teria acervos e contadores
      independentes, e o agendador dispararia uma vez por réplica. Sem
      autoscaling.
- [ ] **Plataforma que mantém o container de pé 24/7.** O agendador é
      in-process (node-cron): qualquer plataforma que durma por inatividade
      ou escale para zero (free tier do Render, dyno eco do Heroku, Cloud Run
      com `min-instances=0`, serverless) faz o cron simplesmente nunca
      disparar — e a API continua respondendo, então a falha é silenciosa.
- [ ] `SMTP_HOST` e `ALERT_EMAIL_TO` preenchidos, para receber a confirmação
      de cada importação e o aviso de falha. Sem isso o serviço funciona, mas
      uma importação quebrada só aparece se alguém abrir o log. Confirme
      também que o provedor não bloqueia a porta SMTP (587 é bloqueada por
      padrão em vários).
- [ ] Um teste manual de `GET /download` com o `ADMIN_KEY` real, contra o
      ambiente de produção, antes de confiar no agendador automático.
- [ ] Conferir no log de inicialização a linha "Agendador iniciado ... no
      fuso ...", para garantir que o horário é o que você espera.
- [ ] (Opcional, recomendado) monitoramento externo simples do `/health`
      (ex.: [UptimeRobot](https://uptimerobot.com/), grátis) para saber se o
      serviço cair.

### Alternativa 100% gratuita sem nuvem: autohospedagem local + Cloudflare Tunnel

Se você não quer depender de conta em nenhuma nuvem (Oracle/GCP/AWS/Azure
todas exigem cartão de crédito para verificação mesmo nos planos gratuitos)
nem comprar domínio, dá para rodar tudo na sua própria máquina e expor com
HTTPS usando o [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/),
que não exige porta aberta no roteador nem IP público — funciona até atrás
de **CGNAT** (comum em conexões residenciais no Brasil, onde port-forward
simplesmente não funciona porque não existe IP público de verdade), porque a
conexão é sempre de dentro para fora (o `cloudflared` na sua máquina "liga"
para a borda da Cloudflare, em vez de esperar conexões chegando).

**Limitação:** sem domínio próprio, só dá para usar o modo "Quick Tunnel",
que gera uma URL aleatória (`https://palavras-aleatorias.trycloudflare.com`)
e não precisa nem de conta Cloudflare. Ela muda se o processo `cloudflared`
reiniciar (ex.: PC reiniciado) — não é o modo que a própria Cloudflare
recomenda para produção "de verdade", mas funciona bem para uso pessoal/de
baixa escala.

1. **Configure o Windows para não dormir** (Painel de Controle → Opções de
   Energia → nunca suspender, com o PC na tomada) e marque, no Docker
   Desktop, **Settings → General → "Start Docker Desktop when you log in"**
   — assim os containers (`restart: unless-stopped`) voltam sozinhos depois
   de qualquer reinício.
2. **Instale o `cloudflared`:**
   ```powershell
   winget install --id Cloudflare.cloudflared
   ```
3. **Suba a stack normalmente** (`docker compose up -d --build`, com o
   `.env` real preenchido) — a porta 3000 agora só é publicada em
   `127.0.0.1`, então só a própria máquina consegue acessá-la (nem outros
   dispositivos na mesma rede Wi-Fi alcançam), o que é exatamente o que o
   `cloudflared` local precisa.
4. **Teste manualmente primeiro:**
   ```powershell
   cloudflared tunnel --url http://localhost:3000
   ```
   Isso imprime no console uma URL pública tipo
   `https://palavras-aleatorias.trycloudflare.com` — abra
   `<essa-url>/health` para confirmar.
5. **Deixe rodando permanentemente** criando uma Tarefa Agendada (Task
   Scheduler) disparada "At log on" (ou "At startup"), executando o mesmo
   comando e redirecionando a saída para um arquivo, para conseguir recuperar
   a URL depois de qualquer reinício:
   ```powershell
   cloudflared tunnel --url http://localhost:3000 > C:\api_ibpt\logs\cloudflared.log 2>&1
   ```
6. Se um dia você comprar um domínio (ou usar um serviço de DNS dinâmico
   gratuito), dá para trocar o Quick Tunnel por um **Named Tunnel**
   autenticado, com hostname fixo — o restante da configuração (Docker,
   `.env`, volumes) continua igual.

## Endpoints da API

A documentação completa de cada endpoint (parâmetros, exemplos de resposta,
códigos de erro e limites) está em [API.md](API.md). Resumo:

| Método | Rota                        | Descrição                                                             |
|--------|-----------------------------|--------------------------------------------------------------------------|
| GET    | `/health`                   | Healthcheck (status, `autenticado`, uptime, timestamp)                   |
| GET    | `/latest`                   | Última versão baixada e seus arquivos CSV                                |
| GET    | `/versions`                 | Lista todas as versões já baixadas (mais recente primeiro)                |
| GET    | `/download`                 | Dispara o fluxo completo sob demanda (login/solicitação/histórico/download)|
| GET    | `/tables`                   | Lista todas as versões com seus respectivos arquivos                     |
| GET    | `/tables/:version`          | Lista os arquivos CSV de uma versão específica                           |
| GET    | `/tables/:version/:uf`      | Retorna o conteúdo CSV de uma UF específica (ex.: `/tables/26.1.L/SP`)    |

Respostas de erro seguem o formato `{ "error": "mensagem" }`, com o status
HTTP mapeado a partir da exceção de domínio lançada (ver [Tratamento de
erros](#tratamento-de-erros)).

## Estrutura de diretórios

```
ibpt-downloader/
  downloads/        Arquivos .zip baixados (VERSAO.zip)
  tables/           Tabelas extraídas, uma pasta por versão (tables/VERSAO/UF.csv)
  logs/             Logs do Winston (combined.log, error.log)
  src/              Código-fonte TypeScript
  tests/            Testes unitários (Jest)
  dist/             Saída compilada (gerada por `npm run build`)
```

## Logs

Todas as etapas relevantes são registradas via Winston, tanto no console
quanto em arquivo (`logs/combined.log` e `logs/error.log`, este último
apenas com erros):

- Login (início, sucesso, falha)
- Solicitação de geração de tabela
- Cada consulta ao histórico enquanto "Em processamento..."
- Download (caminho e tempo gasto)
- Extração (quantidade de arquivos)
- Erros de qualquer etapa, com causa original
- Tempo total do fluxo completo

## Tratamento de erros

| Classe                       | Quando ocorre                                                            | Status HTTP |
|------------------------------|---------------------------------------------------------------------------|:-----------:|
| `AuthenticationError`        | Credenciais inválidas ou token de verificação ausente                     | 401         |
| `VersionAlreadyExistsError`  | A versão já foi baixada e extraída anteriormente                          | 409         |
| `HistoryTimeoutError`        | Tempo máximo de espera pela geração da tabela foi excedido                 | 504         |
| `ParsingError`                | O HTML retornado pelo portal não pôde ser interpretado                    | 502         |
| `NetworkError`                | Falha de rede/infraestrutura em qualquer requisição HTTP                  | 502         |
| `DownloadError`                | Falha ao baixar ou extrair o arquivo ZIP                                  | 502         |

Todas estão definidas em `src/types.ts` e estendem `Error` nativamente.

## Testes

```bash
npm test
```

A suíte tem 131 testes em 15 arquivos. A maioria mocka HTTP e download
diretamente (via `HttpSession` injetado), exceto `HttpSession.integration.test.ts`,
que exercita o cliente HTTP real (axios + axios-cookiejar-support +
tough-cookie) contra um servidor `node:http` local — sem nenhum mock — para
provar de fato a persistência de cookies e o seguimento de redirects, em vez
de apenas assumir que a biblioteca funciona.

- **`loadConfig`**: carrega com sucesso só com as variáveis obrigatórias,
  não lança erro quando campos opcionais estão presentes porém em branco
  (regressão: exatamente o cenário do `.env.example`, que antes quebrava a
  inicialização), preenche corretamente os campos opcionais quando de fato
  configurados (incluindo o parsing de `API_KEYS` em múltiplos pares
  login/chave), erro descritivo ao faltar uma variável obrigatória, ao
  preencher um e-mail inválido, ou ao informar `API_KEYS` num formato
  inválido, remoção de pontuação do CNPJ, e valores padrão de rate
  limit/retenção.
- **`HistoryParser`**: interpretação de linhas "em processamento" e
  "concluído", extração de versão a partir da URL, e extração da "Última
  versão disponível" da página de Solicitar.
- **`AuthService`**: login bem-sucedido, falha por credenciais inválidas,
  ausência do token de verificação, falha de rede.
- **`HttpSession.integration`**: cookie de sessão (ex.: `ASP.NET_SessionId`)
  persistido e reenviado automaticamente entre requisições reais, isolamento
  entre sessões distintas, redirects seguidos automaticamente com cookies
  preservados através do redirect.
- **`DownloadService`**: download de stream para arquivo, validação de
  tamanho contra `Content-Length` (aceita quando bate, rejeita e remove o
  arquivo quando diverge ou está vazio), extração real de ZIPs de teste
  (gerados com `adm-zip`, incluindo casos corrompido e vazio), detecção de
  versão já existente, e extração atômica (uma falha no meio do caminho —
  corrompido, vazio, ou uma exceção simulada a meio da extração real — nunca
  deixa `tables/VERSAO/` parcialmente criada).
- **`HistoryService`**: polling até a disponibilização do link, timeout,
  propagação de `NetworkError`/`ParsingError`, detecção de sessão expirada
  (redirect para `/Site/Entrar`) como `AuthenticationError` em vez de
  silenciosamente interpretar a tela de login como histórico vazio.
- **`IBPTService`**: orquestração completa do fluxo com colaboradores
  espiados (`jest.spyOn`), caso de versão já existente, detecção de sessão
  expirada em `/TabelaAliquota/Solicitar`, reautenticação automática com
  retry único (e sem loop infinito caso a sessão continue inválida),
  proteção contra execução concorrente de `executarFluxoCompleto()`, e a
  checagem de versão disponível antes de solicitar (não solicita quando já
  é a mesma versão local; solicita normalmente quando é diferente, mesmo já
  havendo uma versão baixada no mesmo mês).
- **`SchedulerService`**: expressão cron inválida, disparo real do callback
  registrado no cron, delegação correta para `executarFluxoCompleto()`,
  tratamento de `VersionAlreadyExistsError` e de erros genéricos sem
  derrubar o processo, acionamento da limpeza de retenção a cada verificação
  (mesmo se ela falhar).
- **`UsageTracker`**: incremento por execução real, disparo do alerta uma
  única vez ao ultrapassar o limite, reinício da contagem em mudança de mês,
  resiliência a falha de escrita em disco.
- **`AlertService`**: desativado sem SMTP configurado, envio real via
  `nodemailer` mockado, tratamento de falha de envio sem lançar erro,
  conteúdo dos e-mails de importação concluída e de falha (incluindo a causa
  provável por tipo de erro), e presença dos timeouts de SMTP.
- **`gracefulShutdown`**: encerra o servidor e o agendador ao "receber" um
  sinal (simulado via mock de `process.on`), idempotência (sinal repetido não
  desliga duas vezes), timeout de segurança força a saída (via fake timers)
  se o servidor não fechar a tempo, e tratamento de erro no fechamento do
  servidor.
- **`utils/files`**: ordenação de versões, listagem de tabelas, resolução do
  caminho real do arquivo por UF (incluindo o formato real do portal,
  `TabelaIBPTax{UF}{VERSAO}.csv`) e proteção contra path traversal nos
  parâmetros de versão/UF.
- **`ApiServer`** (via `supertest`, requisições HTTP reais contra a app
  Express): mapeamento de erros para status HTTP, preservação do nome real
  do arquivo no `Content-Disposition` de `/tables/:version/:uf`, a proteção
  por `ADMIN_KEY` em `/download` (bloqueia sem header ou com chave errada,
  permite com a chave certa, e confirma que um login comum de `API_KEYS`
  sozinho **não** é suficiente para acessar `/download`), o rate limit
  global de `/download` (permite até o máximo configurado e passa a
  devolver `429` depois disso, inclusive com o `ADMIN_KEY` correto em toda
  chamada), o rate limit por IP dos endpoints de leitura (permite até o
  máximo configurado e devolve `429` depois disso, confirma que a cota é
  compartilhada entre rotas de leitura diferentes para o mesmo IP, e
  confirma que é independente do rate limit específico de `/download`), o
  login exigido em toda a API quando `API_KEYS`/`ADMIN_KEY` estão
  configurados (sem login configurado os endpoints de leitura continuam
  públicos; com `API_KEYS` configurado, passam a exigir uma chave válida;
  um login de `API_KEYS` dá acesso normal à leitura; o `ADMIN_KEY` também
  funciona como login geral), e as duas proteções extras de
  `/tables/:version/:uf` (header `Cache-Control` de longa duração presente
  na resposta, e o teto mensal global bloqueando com `429` sem servir o
  arquivo ao ser atingido, compartilhado entre UFs/versões diferentes).
- **`RetentionService`**: remoção de versões (`tables/VERSAO` e
  `downloads/VERSAO.zip`) mais antigas que `RETENTION_MONTHS` (mtimes
  simulados via `fs.utimesSync`), preservação de versões recentes, caso de
  fronteira em exatamente 12 meses (mantida, por faltar um dia para o
  corte), fallback para o mtime de `tables/VERSAO` quando o ZIP já não
  existe, `retentionMonths` customizado, ausência de erro quando não há
  nenhuma versão, e continuidade da limpeza das demais versões mesmo que a
  remoção de uma delas falhe.
- **`TableDownloadTracker`**: permite downloads até o teto mensal e
  persiste o contador em disco, bloqueia (sem incrementar além do teto) ao
  ultrapassar o limite, loga um aviso só na primeira vez que o teto é
  atingido (não a cada tentativa bloqueada depois), reinício da contagem
  quando o estado salvo é de um mês anterior, e comportamento fail-open
  (permite o download e loga um aviso) se o arquivo de estado não puder ser
  gravado.

## Troubleshooting

- **Fica preso em "Tabela ainda em processamento" por dezenas de tentativas
  (ex.: 70+) mesmo com credenciais corretas**: isso indica que a solicitação
  nunca foi de fato aceita pelo portal, então o histórico nunca mostra uma
  entrada nova — o polling espera algo que não existe. Foi exatamente o que
  causava esse sintoma antes da correção: `/TabelaAliquota/Solicitar` e
  `/TabelaAliquota/Historico` **exigem `?cnpj=...` na query string**; sem
  isso, o portal redireciona silenciosamente para `/Empresa` (HTTP 200, sem
  erro visível). Além disso, o formulário real de Solicitar não tem campo
  `Cnpj` no corpo do POST — ele exige `Estados` (multi-select, obrigatório) e
  `FinalidadeArquivo` (`Tabela` ou `Cartaz`); sem esses campos, o servidor
  rejeita a solicitação sem nunca colocá-la na fila. Se você ver esse sintoma
  novamente após alguma mudança futura no portal, comece verificando (com uma
  requisição manual autenticada) se essas URLs ainda respondem com o
  formulário esperado e se os nomes dos campos do formulário mudaram.
- **`AuthenticationError` mesmo com credenciais corretas**: confirme se
  `IBPT_EMAIL`/`IBPT_PASSWORD` não têm espaços extras no `.env` e se o portal
  não exige verificação adicional (captcha/2FA) — este fluxo assume login
  simples usuário/senha via formulário.
- **`__RequestVerificationToken` não encontrado**: o portal pode ter alterado
  o HTML do formulário de login. Verifique se o seletor em
  `extractVerificationToken` (`src/services/AuthService.ts`) ainda corresponde
  ao campo oculto da página.
- **`HistoryTimeoutError` frequente**: aumente o tempo máximo interno de
  espera (parâmetro `maxWaitMs` de `HistoryService`) se a geração da tabela
  estiver demorando mais que 30 minutos, ou reduza `CHECK_INTERVAL` para
  verificar com mais frequência.
- **Parsing do histórico não encontra o link de download**: o layout da
  tabela HTML pode ter mudado. Ajuste os seletores em
  `src/parser/HistoryParser.ts` (a lógica assume uma `<table><tbody><tr><td>`
  com o link de download na última coluna).
- **`VersionAlreadyExistsError` ao chamar `/download` manualmente**: é o
  comportamento esperado — a versão já está em `tables/VERSAO/`. Apague a
  pasta correspondente se quiser forçar um novo download.
- **Erros de rede (`NetworkError`) na inicialização**: a API REST e o
  agendador continuam ativos mesmo se a execução inicial falhar; verifique
  conectividade com `IBPT_BASE_URL` e tente `GET /download` manualmente depois.
- **`EACCES: permission denied` ao salvar o ZIP em produção (Docker), mas
  funcionando normalmente em testes locais no Windows/Mac**: veja a explicação
  completa na seção "Deploy com Docker" acima — resumindo, os bind mounts
  (`downloads/`, `tables/`, `logs/`) ficam com dono `root:root` se o Docker
  os criar automaticamente na primeira subida num host Linux real, e o
  processo roda como usuário não-root. O `docker-entrypoint.sh` já corrige
  isso automaticamente a cada início do container; se ainda assim o erro
  persistir, confirme que a imagem foi reconstruída (`docker compose up -d
  --build`, não só `up -d`) depois de qualquer atualização do `Dockerfile`.
