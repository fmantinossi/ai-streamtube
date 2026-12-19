# phase-03-videos — Progress

**Status:** completed
**SIs:** 11/11 completed

### SI-03.1 — Infra Compose: storage, Redis, bucket e worker
- **Status:** completed
- **Tests:** no tests (infra)
- **Observations:**
  - Tag fixada: `pgsty/silo:RELEASE.2026-12-16T00-00-00Z` (existe no Docker Hub); `redis:7.4-alpine`; `amazon/aws-cli:2.22.0` para o `storage-init`. Aceite real da imagem do storage fica nos testes de integração do SI-03.4.
  - Criado `nestjs-project/docker/storage-cors.json` (CORS expondo `ETag`). Verificado com `get-bucket-cors`.
  - O serviço `worker` está declarado no compose, mas só sobe após o SI-03.9 (precisa do script `start:worker:dev`); até lá foi subido apenas `nestjs-api redis storage`.
  - Verificado: `ffprobe 5.1.9` no container, bucket `videos` existe (`head-bucket` ok), `storage-init` termina com código 0.
  - `STORAGE_PUBLIC_ENDPOINT=http://localhost:9000` é exceção deliberada à regra "sem localhost": é o endereço que o navegador do usuário alcança, usado só para assinar URLs.
  - `.env` (gitignored) atualizado com as variáveis novas.

### SI-03.2 — Configuração tipada de storage, fila e vídeos
- **Status:** completed
- **Tests:** 10 new passing (env.validation.spec: 6, videos-config.spec: 4); src/config total 17 passing; tsc 0; eslint clean on new/changed files
- **Observations:**
  - Chaves obrigatórias novas (`STORAGE_ENDPOINT`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `REDIS_HOST`) quebrariam `env.validation.integration-spec.ts`; adicionei-as ao `requiredEnv` desse teste existente (mudança mínima e necessária).
  - `STORAGE_PUBLIC_ENDPOINT` usa `Joi.ref('STORAGE_ENDPOINT')` como default; `storage.config.ts` repete o fallback.

### SI-03.3 — Entidade Video e migration
- **Status:** completed
- **Tests:** 9 passing (video.entity.integration-spec: 5, migrations.integration-spec: 3, videos.module.spec: 1); tsc 0; eslint clean on new files
- **Observations:**
  - Migration gerada pela CLI (`1797689928600-CreateVideos.ts`), conforme regra do projeto; uma primeira versão escrita à mão foi descartada.
  - `enumName` explícito na coluna `status` fazia o `migration:generate` enxergar diff permanente (recriava enum e índice); removido, o nome padrão já é `videos_status_enum` e o gerador não acusa mais diferença.
  - `migrations.integration-spec.ts` atualizado: inclui `Video`/`CreateVideos`, 3 migrations, e os DROPs viraram sequenciais (o `Promise.all` entrou em deadlock com a FK videos→channels); também dropa os enums órfãos.
  - `cleanAllTables` agora apaga `videos` primeiro.
  - Pré-existente (fora do escopo): `create-test-data-source.ts` tem 1 erro de lint (`Function` type) na linha 9.
  - Instaladas as deps dos SIs seguintes: `@nestjs/bullmq`, `bullmq`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`.

### SI-03.4 — StorageModule: multipart, presign e objetos
- **Status:** completed
- **Tests:** 11 passing (storage.service.integration-spec: 7, storage-keys.spec: 3, storage.module.spec: 1); tsc 0; eslint clean
- **Observations:**
  - Aceite real do pgsty/silo: multipart de 2 partes via PUT em URLs pré-assinadas, Range→206, Content-Disposition e abort idempotente passaram contra o storage do Compose.
  - Clients S3 criados com requestChecksumCalculation/responseChecksumValidation WHEN_REQUIRED para que as URLs pré-assinadas de PUT não exijam checksum que o navegador não envia.
  - No teste de integração (dentro do container) o publicEndpoint = endpoint interno, pois localhost:9000 não é alcançável do container; a distinção de hosts é verificada à parte via host da URL assinada.


### SI-03.5 — QueueModule: filas BullMQ
- **Status:** completed
- **Tests:** 3 passing (video-queue.service.integration-spec: 2, queue.module.spec: 1); tsc 0; eslint clean
- **Observations:**
  - bullmq 6 exige `ioredis` instalado explicitamente (peer opcional); adicionado como dependência (não estava na lista de libs do TD-01).
  - Integração roda contra o Redis real do Compose; jobs de teste removidos no afterAll.


### SI-03.6 — Fluxo de upload: serviço, DTOs e endpoints
- **Status:** completed
- **Tests:** unit 14 + integration 6 + util 2 + module 1 + e2e 13 (test/videos-upload.e2e-spec.ts) passing; channels service integration +2; tsc 0; eslint clean on new files
- **Observations:**
  - E2E ficou em `test/` (não `src/test/` como no plano): o jest-e2e usa rootDir test/ e a convenção do projeto manda e2e lá. Helpers compartilhados em `test/helpers/videos-e2e.ts` (cria usuário+canal confirmados e emite JWT com JwtService; `bodyOf<T>` tipa res.body para o lint).
  - Adicionado `ChannelsService.findIdByUserId` (+2 testes de integração) para o VideosService resolver o canal sem acessar o repositório de outro domínio.
  - Nova exceção de domínio `InvalidUploadPartsException` (INVALID_UPLOAD_PARTS, 400) para partNumbers fora do intervalo / lista de partes incompleta; o catálogo do plano apenas diz '400 validation error'.
  - `@Throttle(60/min)` no VideosController: o limite global de 10/min seria atingido por um cliente que presigna partes aos poucos. Testes limpam o ThrottlerStorage no beforeEach.
  - Quando o tamanho final no storage difere do declarado, o objeto é apagado e o vídeo vai para ERROR com `upload_incomplete` (o multipart já foi consumido, então o DRAFT não seria reutilizável). Falha ao enfileirar marca ERROR `enqueue_failed`.
  - Claim concorrente do complete: UPDATE condicional (status=DRAFT) garante um único job.
  - Pré-existente: erros de lint em `channels.service.ts` (linhas 12-16, função isPgUniqueViolationOnColumn) — fora do escopo.


### SI-03.7 — Consulta, streaming e download
- **Status:** completed
- **Tests:** unit 20 (videos-access.service.spec) + guard 4 + integration 4 + e2e 22 (test/videos-read.e2e-spec.ts); tsc 0; eslint clean
- **Observations:**
  - Lógica de leitura extraída para `VideosAccessService` (videos-access.service.ts), separada de `VideosService` (upload): responsabilidade única; o plano citava os métodos em VideosService mas nomeia os arquivos de teste videos-access.*.
  - `OptionalJwtAuthGuard` fica em auth/guards e é aplicado só nas 3 rotas GET com `@Public()`. VideosModule registra um `JwtModule` mínimo (só verificação, mesmo segredo) em vez de importar o AuthModule inteiro, que arrastaria mail/outras configs.
  - Refinamento da regra do dono: ERROR com `upload_abandoned`/`upload_incomplete` não tem objeto no storage, então stream/download respondem 409 VIDEO_FILE_UNAVAILABLE (o plano dizia ERROR=302; o 302 vale para ERROR com objeto, ex. processing_failed).
  - `StorageService.presignGet` ganhou a opção `contentType` (ResponseContentType). Download assina `attachment; filename="<ascii>"; filename*=UTF-8''<pct-encoded>`.
  - Respostas 302 levam `Cache-Control: no-store`.


### SI-03.8 — MediaToolsService: ffprobe e thumbnail
- **Status:** completed
- **Tests:** unit 6 (ffprobe-parser) + module 1 + integration 5 (real ffprobe/ffmpeg + storage presigned URL); tsc 0; eslint clean
- **Observations:**
  - Fixture sample.mp4 (3s, h264+aac, 320x240, ~43KB) gerada com ffmpeg lavfi, comando documentado no cabeçalho do integration-spec.
  - Sem fluent-ffmpeg: spawn direto de ffprobe/ffmpeg (sem shell, args em array), timeout com SIGKILL.
  - MediaProcessingError sanitiza URLs (https?://...) da mensagem para não vazar presigned URLs/assinaturas.
  - Thumbnail em 10% da duração via pipe:1 (JPEG validado pelos magic bytes).


### SI-03.9 — Worker de processamento de vídeo
- **Status:** completed
- **Tests:** unit 8 (processor) + module wiring 1 + integration 4 (worker BullMQ real + DB + storage + ffmpeg); tsc 0; eslint clean; container worker verified up consuming queues
- **Observations:**
  - Bug só visível com o worker real em container: `Video#channel` exigia Channel/User registrados no TypeORM do contexto do worker; `WorkerModule` registra forFeature([Video, Channel, User]). O integration spec com worker BullMQ real não detectou porque usa entities explícitas.
  - WorkerModule não importa VideosModule (sem controller/JWT); duplica o bloco TypeOrm.forRootAsync do AppModule por ser um segundo entrypoint.
  - Idempotência: processor ignora vídeo fora de PROCESSING, e o UPDATE final é condicional (status=PROCESSING), então o handler de falha final e um run concorrente não se sobrescrevem. Teste confirma READY reexecutado não muda updated_at nem cria thumbnail.
  - Teste de 'PROCESSING entre tentativas' usa backoff de 1500ms para observar o estado intermediário; os demais usam 50ms (a API usa 5000ms de produção).
  - SIGTERM: node dist/main.worker encerra com 143 após fechar os workers (Nest re-emite o sinal); via 'npm run start:worker:dev' o wrapper do npm devolve 1 — artefato do modo dev.
  - Scripts start:worker (node dist/main.worker) e start:worker:dev (nest start --watch --entryFile main.worker) adicionados; serviço worker do Compose agora sobe.


### SI-03.10 — Sweeper de uploads abandonados
- **Status:** completed
- **Tests:** unit 5 + integration 6 (DB + storage + Redis reais); tsc 0; eslint clean; scheduler confirmado no Redis pelo container worker
- **Observations:**
  - Sweeper processa em lotes de 100 (até 10 lotes por execução); IDs que falharam entram em Not(In(...)) no lote seguinte para não repetir infinitamente, e ficam DRAFT para a próxima execução.
  - UPDATE final é condicional (status=DRAFT), então um complete concorrente que já moveu o vídeo para PROCESSING não é sobrescrito.
  - Criado SweeperSchedulerService (OnApplicationBootstrap) para o upsertJobScheduler, separado do processor (responsabilidade única); teste chama o bootstrap duas vezes e confirma 1 scheduler.
  - Teste de integração confere o multipart no storage real via ListMultipartUploads (cliente S3 próprio) e cobre o complete tardio → 409 VIDEO_INVALID_STATE usando VideosService real.


### SI-03.11 — Fluxo completo, documentação e CLAUDE.md
- **Status:** completed
- **Tests:** e2e fluxo completo 2 (API + worker container + DB + Redis + storage reais); suíte completa 46 suites/265 testes; e2e 6 suites/89 testes; tsc 0; eslint limpo nos arquivos novos
- **Observations:**
  - E2E fica em `test/videos-flow.e2e-spec.ts` (o plano dizia src/test/). Depende do container `worker` no ar; o caso do vídeo corrompido leva ~15s por causa do backoff real (5s+10s).
  - `test:e2e` agora roda com `--runInBand` no package.json: o CLAUDE.md afirmava que já estava configurado, mas as suítes e2e (agora 4 usando o mesmo banco) falhavam em paralelo com 19 erros por contaminação.
  - CLAUDE.md (raiz e nestjs-project), README (arquitetura, endpoints, tabela de fases) e software-arch.mermaid atualizados: fila deixou de ser TBD (Redis + BullMQ).
  - Fora de escopo, não alterado: erros de lint pré-existentes em channels.service.ts e create-test-data-source.ts (tipo Function); .mcp.json e Dockerfile.dev aparecem modificados no git status.

