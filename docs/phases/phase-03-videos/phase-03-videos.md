---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-19T11:04:29-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-19T11:04:29-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T11:00:10-03:00"
  docs/decisions/technical-decisions-videos-abandoned-upload-cleanup.md: "2026-12-19T11:00:10-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Entregar o backend de vídeos do StreamTube: pré-cadastro automático do vídeo como rascunho, upload de até 10GB direto ao storage S3-compatível via multipart pré-assinado (sem passar pela API), processamento assíncrono por worker (duração, metadados e thumbnail), URL única por vídeo, reprodução por streaming e download.

---

## Step Implementations

### SI-03.1 — Infra Compose: storage, Redis, bucket e worker

**Description:** Adiciona ao `compose.yaml` os serviços reais de object storage, fila e worker, e instala o ffmpeg na imagem — pré-requisito de todos os SIs seguintes.

**Technical actions:**

1. Adicionar o serviço `storage` em `nestjs-project/compose.yaml` com a imagem `pgsty/silo` fixada por tag (per `phase-03-videos/TD-02`), volume nomeado, healthcheck e portas S3 expostas ao host; a tag exata é resolvida e fixada aqui com `docker manifest inspect`
2. Adicionar o serviço `redis` com tag fixa, volume e healthcheck (per `phase-03-videos/TD-01`)
3. Adicionar o serviço one-shot `storage-init` que cria o bucket `videos` e aplica CORS com `ExposeHeaders: ETag` e métodos `PUT`/`GET`, necessário para o upload de partes direto do navegador (per `phase-03-videos/TD-02`, `phase-03-videos/TD-11`)
4. Instalar `ffmpeg` (que inclui `ffprobe`) em `nestjs-project/Dockerfile.dev` e adicionar o serviço `worker` com `command` de worker, dependendo de `db`, `redis` e `storage` saudáveis (per `phase-03-videos/TD-05`)
5. Acrescentar as variáveis de storage, Redis, limites e abandono ao `.env.example`, usando sempre nomes de serviço do Compose como host (`storage`, `redis`), nunca `localhost`

**Tests:** _(empty — Infra)_

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d` sobe `db`, `redis`, `storage`, `nestjs-api` e `worker` e `docker compose ps` mostra todos como saudáveis (`storage-init` termina com código 0)
- `docker compose exec worker ffprobe -version` imprime a versão sem erro
- O bucket `videos` existe após o `storage-init` e responde a `HeadBucket` com as credenciais do `.env`
- A configuração de CORS do bucket expõe o header `ETag`
- `.env.example` documenta todas as variáveis novas e nenhum valor usa `localhost` ou `127.0.0.1` como host de serviço

---

### SI-03.2 — Configuração tipada de storage, fila e vídeos

**Description:** Cria as factories de configuração namespaced e estende a validação Joi, mantendo o padrão herdado da Fase 01.

**Technical actions:**

1. Criar `src/config/storage.config.ts` com `registerAs('storage', ...)`: `endpoint` interno, `publicEndpoint` (usado só para assinar URLs entregues ao cliente, per `phase-03-videos/TD-02`), `region`, `accessKey`, `secretKey`, `bucket`, `presignTtlSeconds`
2. Criar `src/config/queue.config.ts` com `registerAs('queue', ...)`: `redisHost`, `redisPort`
3. Criar `src/config/videos.config.ts` com `registerAs('videos', ...)`: `maxSizeBytes`, `partSizeBytes`, `abandonAfterHours`, `sweepIntervalMs` (per `videos-abandoned-upload-cleanup/TD-03`)
4. Estender `src/config/env.validation.ts` com as chaves novas: obrigatórias para storage e Redis, com default `VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_PART_SIZE_BYTES=104857600`, `UPLOAD_ABANDON_AFTER_HOURS=48`, `PRESIGN_TTL_SECONDS=3600`, `SWEEP_INTERVAL_MS=3600000`
5. Registrar as três factories no `ConfigModule.forRoot` do `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `env.validation.ts` (chaves novas, defaults, rejeição de valor inválido) | Unit | `src/config/env.validation.spec.ts` |
| `storageConfig`, `queueConfig`, `videosConfig` | Unit: leitura do ambiente e valores default | `src/config/videos-config.spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- A aplicação falha ao iniciar, listando as chaves ausentes (`abortEarly: false`), quando `STORAGE_ENDPOINT` ou `REDIS_HOST` não estão definidos
- Com apenas as variáveis obrigatórias definidas, `videosConfig()` retorna 10737418240, 104857600, 48, 3600 e 3600000 nos campos de limite
- `VIDEO_PART_SIZE_BYTES` menor que 5242880 (mínimo de parte do S3) é rejeitado pela validação
- `storageConfig()` expõe `endpoint` e `publicEndpoint` como valores distintos quando ambos são definidos

---

### SI-03.3 — Entidade Video e migration

**Description:** Persiste o ciclo de vida do vídeo conforme o Data Model, com `public_id` único e índice de apoio ao sweeper.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` com todos os campos de `### Data Model → Video`, o enum `VideoStatus` (`DRAFT`, `PROCESSING`, `READY`, `ERROR`) e a relação `ManyToOne` para `Channel` (per `phase-03-videos/TD-09`, `phase-03-videos/TD-07`)
2. Criar a migration `CreateVideos` em `src/database/migrations/` com o enum `videos_status_enum`, a tabela, a FK `channel_id` com `ON DELETE CASCADE`, o índice único em `public_id` e o índice `(status, last_activity_at)`; o `down` remove tabela e enum
3. Registrar `Video` nas entidades carregadas (`autoLoadEntities` via `TypeOrmModule.forFeature` no `VideosModule`, criado vazio aqui)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: `public_id` único, default `DRAFT`, FK com cascata, enum rejeita valor inválido | `src/videos/entities/video.entity.integration-spec.ts` |
| Migration `CreateVideos` | Integration: `up`/`down` e índices | `src/database/migrations.integration-spec.ts` |
| `VideosModule` | Unit: compilação do módulo | `src/videos/videos.module.spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- Inserir dois vídeos com o mesmo `public_id` viola a restrição única
- Um vídeo criado sem `status` explícito é gravado como `DRAFT`
- Excluir um canal remove os vídeos dele (cascata)
- `migration:run` seguido de `migration:revert` deixa o banco sem a tabela `videos` e sem o enum `videos_status_enum`
- `npm run migration:generate` não detecta diferença entre entidade e schema após a migration

---

### SI-03.4 — StorageModule: multipart, presign e objetos

**Description:** Encapsula o acesso S3 em um único serviço, sem que nenhum byte de vídeo passe pela API.

**Technical actions:**

1. Criar `src/storage/storage.service.ts` com dois clients `S3Client` (`forcePathStyle: true`): um no endpoint interno e outro no `publicEndpoint`, usado só para assinar URLs entregues ao cliente (per `phase-03-videos/TD-02`)
2. Implementar os métodos multipart: `createMultipartUpload`, `presignUploadPart`, `completeMultipartUpload`, `abortMultipartUpload` (tolerante a `NoSuchUpload`) (per `phase-03-videos/TD-03`)
3. Implementar `headObject`, `deleteObject`, `putObject` (para a thumbnail), `presignGet` (aceita `ResponseContentDisposition`) e `presignInternalGet` (URL no endpoint interno, consumida só pelo worker para o ffprobe/ffmpeg, per `phase-03-videos/TD-06`)
4. Montar as chaves em `src/storage/storage-keys.ts`: `videos/{id}/original.{ext}` e `videos/{id}/thumbnail.jpg` (per `phase-03-videos/TD-11`)
5. Criar `src/storage/storage.module.ts` com `StorageService` injetando `storageConfig.KEY`, exportando o serviço

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` (multipart real com duas partes, presigned PUT/GET, `Range`, abort, head) | Integration: contra o `storage` real do Compose | `src/storage/storage.service.integration-spec.ts` |
| `storage-keys` | Unit | `src/storage/storage-keys.spec.ts` |
| `StorageModule` | Unit: compilação do módulo | `src/storage/storage.module.spec.ts` |

**Dependencies:** SI-03.1, SI-03.2

**Acceptance criteria:**

- Um multipart com duas partes (5MiB e uma parte final menor) enviadas por `fetch` a URLs pré-assinadas completa e `headObject` devolve o `ContentLength` somado
- A URL pré-assinada de `GET` atende `Range: bytes=0-1023` com status `206` e 1024 bytes
- A URL de `presignGet` com `ResponseContentDisposition` devolve o header `Content-Disposition: attachment`
- `abortMultipartUpload` repetido para o mesmo `uploadId` não lança erro na segunda chamada
- As URLs de `presignUploadPart` usam o host de `publicEndpoint`, e `presignInternalGet` usa o host de `endpoint`

---

### SI-03.5 — QueueModule: filas BullMQ

**Description:** Configura o BullMQ sobre o Redis e expõe um produtor para o processamento de vídeo.

**Technical actions:**

1. Criar `src/queue/queue.module.ts` com `BullModule.forRootAsync` lendo `queueConfig.KEY` (host `redis`) (per `phase-03-videos/TD-01`)
2. Registrar as filas `video-processing` e `video-maintenance` com `BullModule.registerQueue`
3. Criar `src/queue/video-queue.service.ts` com `enqueueProcessing(videoId)`: `queue.add('process-video', { videoId }, { jobId: videoId, attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true })` (per `phase-03-videos/TD-10`)
4. Criar `src/queue/queue.constants.ts` com os nomes das filas e dos jobs, compartilhado por API e worker

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoQueueService` (job criado no Redis real com `jobId`, `attempts` e `backoff`; segundo `enqueue` do mesmo id não duplica) | Integration: contra o `redis` real do Compose | `src/queue/video-queue.service.integration-spec.ts` |
| `QueueModule` | Unit: compilação do módulo | `src/queue/queue.module.spec.ts` |

**Dependencies:** SI-03.2

**Acceptance criteria:**

- `enqueueProcessing('abc')` cria um job `process-video` com `data.videoId = 'abc'`, `opts.attempts = 3` e `opts.backoff.type = 'exponential'`
- Chamar `enqueueProcessing` duas vezes com o mesmo id resulta em um único job na fila
- O módulo compila com `REDIS_HOST=redis` e falha de forma clara quando o Redis está inacessível

---

### SI-03.6 — Fluxo de upload: serviço, DTOs e endpoints

**Description:** Entrega o pré-cadastro como `DRAFT` e o upload multipart de ponta a ponta (initiate, partes, complete, abort), com a autorização por dono do canal.

**Technical actions:**

1. Acrescentar as exceções `VideoNotFoundException`, `VideoTooLargeException`, `UnsupportedVideoTypeException`, `VideoInvalidStateException` e `UploadIncompleteException` a `src/common/exceptions/domain.exception.ts`, com os códigos e status do `### Error Catalog`
2. Criar os DTOs em `src/videos/dto/` (`InitiateUploadDto`, `PresignPartsDto`, `CompleteUploadDto`) com as regras de `#### Validation Rules — vídeos`, e `src/videos/public-id.util.ts` (11 caracteres base64url de `crypto.randomBytes`, per `phase-03-videos/TD-07`)
3. Criar `src/videos/videos.service.ts` com `initiateUpload` (cria o `DRAFT`, gera `public_id` com retry na colisão, abre o multipart), `presignParts`, `completeUpload` (conclui o multipart, confere `headObject` contra `size_bytes`, passa a `PROCESSING` e chama `VideoQueueService`) e `abortUpload`; todos atualizam `last_activity_at` (per `phase-03-videos/TD-04`, `phase-03-videos/TD-09`)
4. Criar `src/videos/videos.controller.ts` com `POST /videos`, `POST /videos/:id/upload/parts`, `POST /videos/:id/upload/complete` e `DELETE /videos/:id/upload`, resolvendo o canal do usuário autenticado com `@CurrentUser()` e anotando o Swagger conforme o padrão de OpenAPI do projeto
5. Completar `VideosModule` importando `TypeOrmModule.forFeature([Video])`, `StorageModule`, `QueueModule` e o módulo de canais, e registrá-lo no `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` (ramos: tipo inválido, tamanho excedido, estado inválido, tamanho divergente) | Unit: lógica de ramos | `src/videos/videos.service.spec.ts` |
| `VideosService` (DRAFT persistido, `public_id` único, multipart real, `complete` enfileira o job) | Integration: DB + storage + Redis reais | `src/videos/videos.service.integration-spec.ts` |
| `public-id.util` | Unit: formato e unicidade estatística | `src/videos/public-id.util.spec.ts` |
| `POST /videos`, `/upload/parts`, `/upload/complete`, `DELETE /upload` (status, validação, autorização por dono) | E2E | `src/test/videos-upload.e2e-spec.ts` |

**Dependencies:** SI-03.3, SI-03.4, SI-03.5

**Acceptance criteria:**

- `POST /videos` autenticado com `{ filename, contentType: 'video/mp4', sizeBytes: 1048576 }` retorna `201` com `status: "DRAFT"`, `publicId` de 11 caracteres, `partSize` 104857600 e `partCount` 1
- `POST /videos` com `sizeBytes` acima de 10737418240 retorna `413` com `error: "VIDEO_TOO_LARGE"`; com `contentType: 'text/plain'` retorna `415` com `error: "UNSUPPORTED_VIDEO_TYPE"`; sem token retorna `401`
- `POST /videos/:id/upload/parts` devolve URLs pré-assinadas de `PUT` e um `PUT` direto a uma delas é aceito pelo storage, sem que a API receba o corpo
- `POST /videos/:id/upload/complete` com as `etag`s corretas retorna `202` com `status: "PROCESSING"` e um job `process-video` existe na fila
- `POST /videos/:id/upload/complete` repetido, ou em vídeo que não está `DRAFT`, retorna `409` com `error: "VIDEO_INVALID_STATE"`
- `POST /videos/:id/upload/complete` quando o objeto final tem tamanho diferente do declarado retorna `422` com `error: "UPLOAD_INCOMPLETE"`
- Qualquer endpoint de `:id` chamado por usuário de outro canal retorna `404` com `error: "VIDEO_NOT_FOUND"`
- `DELETE /videos/:id/upload` em `DRAFT` retorna `204` e o `uploadId` deixa de existir no storage

---

### SI-03.7 — Consulta, streaming e download

**Description:** Entrega os endpoints de leitura com a regra de acesso fixada em `phase-03-videos/TD-08`: dono em qualquer status, demais só `READY`, inclusive anônimos.

**Technical actions:**

1. Criar `src/auth/guards/optional-jwt-auth.guard.ts` (rota `@Public()` que, havendo token válido, anexa o usuário à requisição; sem token ou com token inválido segue como anônimo) e registrar o guard apenas nas rotas de leitura
2. Acrescentar `VideosService.findForViewer(publicId, viewerChannelId?)` aplicando a regra de acesso e `resolveFileUrl(publicId, viewerChannelId, disposition)`, que devolve a URL de `presignGet` (per `phase-03-videos/TD-08`)
3. Acrescentar a `VideosService` a montagem da resposta de `GET /videos/:publicId`, incluindo `thumbnailUrl` pré-assinada quando `READY`, e omitindo `id` e `errorReason` para quem não é dono
4. Acrescentar ao `VideosController` `GET /videos/:publicId`, `GET /videos/:publicId/stream` e `GET /videos/:publicId/download`, respondendo `302` com `Location`; o download assina `attachment; filename="{originalFilename}"`
5. Acrescentar `VideoFileUnavailableException` (`409 VIDEO_FILE_UNAVAILABLE`) ao catálogo de exceções

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.findForViewer` / `resolveFileUrl` (matriz dono × anônimo × autenticado × status) | Unit: lógica de ramos | `src/videos/videos-access.service.spec.ts` |
| `VideosService` (URL assinada real, objeto servido com `Range`) | Integration: DB + storage reais | `src/videos/videos-access.service.integration-spec.ts` |
| `OptionalJwtAuthGuard` | Unit: com token válido, inválido e ausente | `src/auth/guards/optional-jwt-auth.guard.spec.ts` |
| `GET /videos/:publicId`, `/stream`, `/download` (Authorization Matrix completa, `302`, `404`, `409`) | E2E | `src/test/videos-read.e2e-spec.ts` |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- Anônimo em `GET /videos/:publicId/stream` de um vídeo `READY` recebe `302` com `Location` apontando para o endpoint público do storage
- Seguir o `Location` com `Range: bytes=0-1023` retorna `206 Partial Content` com 1024 bytes
- `GET /videos/:publicId/download` retorna `302` e a URL, ao ser seguida, devolve `Content-Disposition: attachment; filename="..."`
- Anônimo ou outro usuário em vídeo `PROCESSING`, `ERROR` ou `DRAFT` recebe `404` com `error: "VIDEO_NOT_FOUND"`
- O dono em vídeo `PROCESSING` ou `ERROR` recebe `302` em `stream`; o dono em vídeo `DRAFT` recebe `409` com `error: "VIDEO_FILE_UNAVAILABLE"`
- `GET /videos/:publicId` por anônimo, em vídeo `READY`, não inclui `id` nem `errorReason`; pelo dono, inclui `id`
- Um token inválido em rota de leitura não gera `401`: a requisição segue como anônima

---

### SI-03.8 — MediaToolsService: ffprobe e thumbnail

**Description:** Encapsula as chamadas ao `ffprobe`/`ffmpeg` por URL com `Range`, sem baixar o vídeo inteiro nem exigir disco para 10GB.

**Technical actions:**

1. Criar `src/media/media-tools.service.ts` com `probe(url)`: executa `ffprobe -v error -print_format json -show_format -show_streams {url}` via `child_process.spawn` (sem shell, argumentos em array) com timeout, e devolve `{ durationSeconds, metadata }` (per `phase-03-videos/TD-06`)
2. Implementar `extractThumbnail(url, durationSeconds)` com `ffmpeg -ss {10% da duração, mínimo 0s} -i {url} -frames:v 1 -q:v 2 -f image2 pipe:1`, devolvendo o JPEG em `Buffer`
3. Mapear falhas de processo (código de saída diferente de zero, saída vazia, timeout) para uma `MediaProcessingError` tipada, contendo apenas uma mensagem resumida
4. Criar `src/media/media.module.ts` exportando o serviço; criar a fixture `src/test/fixtures/sample.mp4` de poucos KB gerada com `ffmpeg -f lavfi`, documentando o comando no cabeçalho do teste

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `MediaToolsService` (probe e thumbnail de um MP4 real servido por URL pré-assinada, arquivo corrompido, URL inexistente) | Integration: `ffprobe`/`ffmpeg` reais + storage real | `src/media/media-tools.service.integration-spec.ts` |
| Parser da saída do `ffprobe` | Unit: JSON válido, sem stream de vídeo, duração ausente | `src/media/ffprobe-parser.spec.ts` |
| `MediaModule` | Unit: compilação do módulo | `src/media/media.module.spec.ts` |

**Dependencies:** SI-03.1, SI-03.4

**Acceptance criteria:**

- `probe` na URL pré-assinada do `sample.mp4` devolve `durationSeconds` próxima da duração conhecida da fixture e `metadata` com codec e resolução
- `extractThumbnail` devolve um `Buffer` que começa com os bytes de um JPEG (`FF D8 FF`)
- `probe` em um arquivo que não é vídeo lança `MediaProcessingError`
- O processo filho é encerrado quando o timeout expira, e nenhuma URL pré-assinada aparece na mensagem de erro

---

### SI-03.9 — Worker de processamento de vídeo

**Description:** Sobe o segundo entrypoint Nest que consome a fila, extrai metadados e thumbnail e conduz o vídeo a `READY` ou `ERROR`.

**Technical actions:**

1. Criar `src/worker/worker.module.ts` (importa Config, TypeORM, Storage, Queue, Media e as entidades) e `src/main.worker.ts` com `NestFactory.createApplicationContext(WorkerModule)` (per `phase-03-videos/TD-05`)
2. Criar `src/worker/video-processing.processor.ts` com `@Processor('video-processing')` estendendo `WorkerHost`: ignora o job se o vídeo não está `PROCESSING`, gera a URL com `presignInternalGet`, chama `probe` e `extractThumbnail`, grava `videos/{id}/thumbnail.jpg` e persiste `duration_seconds`, `metadata` e `thumbnail_key` junto com `status = READY` (per `phase-03-videos/TD-06`, `phase-03-videos/TD-10`)
3. Tratar a última falha em `@OnWorkerEvent('failed')`: quando `attemptsMade >= opts.attempts`, gravar `status = ERROR` e `error_reason = 'processing_failed'`; tentativas intermediárias não alteram o status (per `phase-03-videos/TD-10`)
4. Acrescentar os scripts `start:worker` e `start:worker:dev` ao `package.json` e usá-los no `command` do serviço `worker` do Compose
5. Registrar o encerramento limpo (`enableShutdownHooks`) para o worker terminar o job em andamento ao receber `SIGTERM`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessingProcessor` (vídeo real → `READY` com duração, metadata e thumbnail no bucket; arquivo corrompido → `ERROR` após as tentativas; job repetido não reprocessa) | Integration: DB + storage + ffmpeg reais | `src/worker/video-processing.processor.integration-spec.ts` |
| Decisão de ramo do processor (ignorar não `PROCESSING`, tentativa intermediária × final) | Unit: lógica de ramos | `src/worker/video-processing.processor.spec.ts` |
| `WorkerModule` | Unit: compilação do módulo | `src/worker/worker.module.spec.ts` |

**Dependencies:** SI-03.3, SI-03.4, SI-03.5, SI-03.8

**Acceptance criteria:**

- Um vídeo `PROCESSING` com um MP4 válido no bucket termina `READY` com `duration_seconds` preenchido, `metadata` não nulo e o objeto `videos/{id}/thumbnail.jpg` existente
- Um vídeo `PROCESSING` cujo objeto não é um vídeo válido termina `ERROR` com `error_reason = 'processing_failed'` após as 3 tentativas, e permanece `PROCESSING` entre elas
- Reexecutar o job de um vídeo já `READY` não altera a linha nem reenvia a thumbnail
- `docker compose logs worker` mostra o worker consumindo a fila `video-processing` após `docker compose up -d`
- O worker encerra sem erro ao receber `SIGTERM` quando não há job em andamento

---

### SI-03.10 — Sweeper de uploads abandonados

**Description:** Limpa rascunhos sem atividade e multiparts incompletos, evitando acúmulo de partes órfãs no storage, por job repetível executado pelo worker.

**Technical actions:**

1. Criar `src/worker/abandoned-upload-sweeper.processor.ts` com `@Processor('video-maintenance')`: seleciona vídeos `DRAFT` com `last_activity_at` anterior a `now - UPLOAD_ABANDON_AFTER_HOURS`, em lotes limitados (per `videos-abandoned-upload-cleanup/TD-01`)
2. Para cada vídeo selecionado, chamar `abortMultipartUpload` (tolerante a `NoSuchUpload`) e gravar `status = ERROR`, `error_reason = 'upload_abandoned'` e `upload_id = null`; a falha em um vídeo não interrompe os demais (per `videos-abandoned-upload-cleanup/TD-03`)
3. Registrar o agendamento no boot do worker com `queue.upsertJobScheduler('abandoned-upload-sweeper', { every: sweepIntervalMs }, { name: 'sweep-abandoned-uploads' })`, idempotente entre reinícios (per `videos-abandoned-upload-cleanup/TD-02`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `AbandonedUploadSweeperProcessor` (vídeo vencido vira `ERROR` e o multipart é abortado no storage real; vídeo recente é preservado; execução repetida é inofensiva) | Integration: DB + storage reais | `src/worker/abandoned-upload-sweeper.processor.integration-spec.ts` |
| Seleção por limiar e tolerância a falha parcial | Unit: lógica de ramos | `src/worker/abandoned-upload-sweeper.processor.spec.ts` |

**Dependencies:** SI-03.9

**Acceptance criteria:**

- Um `DRAFT` com `last_activity_at` de 49h atrás passa a `ERROR` com `error_reason = 'upload_abandoned'` e o `uploadId` deixa de ser listado no storage
- Um `DRAFT` com `last_activity_at` de 1h atrás permanece `DRAFT`
- Um `complete` tardio em um vídeo marcado `upload_abandoned` retorna `409` com `error: "VIDEO_INVALID_STATE"`
- Subir o worker duas vezes seguidas deixa exatamente um scheduler `abandoned-upload-sweeper` na fila
- Rodar o sweeper duas vezes seguidas não altera o resultado da segunda execução

---

### SI-03.11 — Fluxo completo, documentação e CLAUDE.md

**Description:** Prova o fluxo de ponta a ponta com a infraestrutura real e deixa a documentação do projeto consistente com o código entregue.

**Technical actions:**

1. Criar o teste E2E de fluxo completo: login → `POST /videos` → `PUT` das partes direto ao storage → `complete` → o worker leva a `READY` → `GET stream` com `Range` retorna `206` → `download` retorna `Content-Disposition: attachment`
2. Acrescentar ao teste o caso do vídeo corrompido, que termina `ERROR`, e a verificação de que a API não recebe o corpo do vídeo (o `PUT` das partes não passa pelo host da API)
3. Atualizar `CLAUDE.md` da raiz e `nestjs-project/CLAUDE.md` com a seção de vídeos: módulos, endpoints, fila e worker, storage, nomes de serviço do Compose (`storage`, `redis`, `worker`), variáveis de ambiente e comandos de teste
4. Atualizar `docs/diagrams/software-arch.mermaid` (fila deixa de ser TBD e passa a Redis/BullMQ) e a tabela de fases do `README.md`
5. Documentar `docs/phases/phase-03-videos/progress.md` com o status e os testes de cada SI, no formato da Fase 02

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Fluxo upload → processamento → streaming → download, vídeo corrompido e ausência de corpo na API | E2E: API, worker, DB, Redis e storage reais | `src/test/videos-flow.e2e-spec.ts` |

**Dependencies:** SI-03.7, SI-03.9, SI-03.10

**Acceptance criteria:**

- O E2E de fluxo completo termina com o vídeo `READY`, `duration_seconds` preenchido e a thumbnail presente no bucket
- Um vídeo corrompido percorre o mesmo fluxo e termina `ERROR` com `error_reason = 'processing_failed'`
- `CLAUDE.md` descreve apenas módulos, endpoints, serviços e variáveis que existem no código
- `software-arch.mermaid` não contém mais a fila como "TBD"
- `npx tsc --noEmit` sai com código 0, `npm test -- --runInBand` e `npm run test:e2e` passam, e o lint dos arquivos novos passa

---

## Technical Specifications

### Data Model

#### Video (SI-03.3)

Tabela `videos`. Entidade `Video` em `src/videos/entities/video.entity.ts`. Status único por `phase-03-videos/TD-09`; chaves de objeto por `phase-03-videos/TD-11`; identificador público por `phase-03-videos/TD-07`.

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated |
| public_id | varchar(11) | unique, not null — base64url de CSPRNG, retry na colisão (per `phase-03-videos/TD-07`) |
| channel_id | uuid | FK → `channels.id`, not null, ON DELETE CASCADE |
| status | enum `videos_status_enum` | not null, default `DRAFT`; valores `DRAFT`, `PROCESSING`, `READY`, `ERROR` (per `phase-03-videos/TD-09`) |
| original_filename | varchar(255) | not null |
| content_type | varchar(100) | not null |
| size_bytes | bigint | not null — tamanho declarado no initiate, conferido via `HeadObject` no complete |
| storage_key | varchar(512) | not null — `videos/{id}/original.{ext}` (per `phase-03-videos/TD-11`) |
| thumbnail_key | varchar(512) | nullable — `videos/{id}/thumbnail.jpg`, preenchido pelo worker |
| upload_id | varchar(512) | nullable — id do multipart S3; limpo ao completar/abortar |
| duration_seconds | numeric(10,3) | nullable — preenchido pelo worker |
| metadata | jsonb | nullable — saída do ffprobe (codec, resolução, bitrate, formato) |
| error_reason | varchar(255) | nullable — motivo quando `status = ERROR` (ex.: `upload_abandoned`, `processing_failed`) |
| last_activity_at | timestamptz | not null, default now() — atualizado a cada `parts`/`complete`; base do sweeper (per `videos-abandoned-upload-cleanup/TD-03`) |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now(), atualizado em cada save |

**Relations:** `Channel` has many `Video` (one-to-many); `Video` belongs to `Channel` via `channel_id`.
**Indexes:** unique on `public_id`; index em `channel_id`; index composto em `(status, last_activity_at)` para o sweeper.
**Migration:** `CreateVideos` em `src/database/migrations/` cria o enum `videos_status_enum`, a tabela e os índices; `down` remove tabela e enum.

### API Contracts

Todos os endpoints respeitam o envelope de erro herdado (`{ statusCode, error, message }`, `error` = `errorCode` do catálogo) e o guard JWT global. Nenhum endpoint recebe o corpo do vídeo: os bytes vão direto ao storage por URLs pré-assinadas (per `phase-03-videos/TD-03`).

#### POST /videos (SI-03.6)

Pré-cadastra o vídeo como `DRAFT` e inicia o multipart (per `phase-03-videos/TD-04`). Exige autenticação; o vídeo pertence ao canal do usuário.

**Request headers:**
- Authorization: Bearer {access_token}
- Content-Type: application/json

**Request body:**
- filename: string, required — 1 a 255 caracteres
- contentType: string, required — um de `video/mp4`, `video/quicktime`, `video/x-matroska`, `video/webm`
- sizeBytes: integer, required — 1 a 10737418240 (10GB)

**Response 201:**
- id: string (uuid)
- publicId: string (11 caracteres)
- status: string — `DRAFT`
- partSize: integer — bytes por parte (104857600)
- partCount: integer — `ceil(sizeBytes / partSize)`, máximo 10000

**Error responses:**
- 400 validation error: corpo inválido
- 401 unauthorized: sem token válido
- 413 VIDEO_TOO_LARGE: `sizeBytes` acima do limite
- 415 UNSUPPORTED_VIDEO_TYPE: `contentType` fora da lista

---

#### POST /videos/:id/upload/parts (SI-03.6)

Emite URLs pré-assinadas de `UploadPart` para as partes pedidas. Atualiza `last_activity_at`.

**Request headers:**
- Authorization: Bearer {access_token}
- Content-Type: application/json

**Request body:**
- partNumbers: integer[], required — 1 a 100 itens, cada um entre 1 e `partCount`

**Response 200:**
- parts: array de `{ partNumber: integer, url: string }` — `url` aponta para o endpoint público do storage; expira em `PRESIGN_TTL_SECONDS`

**Error responses:**
- 400 validation error: `partNumbers` inválido ou fora do intervalo
- 401 unauthorized
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 VIDEO_INVALID_STATE: vídeo não está em `DRAFT`

---

#### POST /videos/:id/upload/complete (SI-03.6)

Finaliza o multipart, confere o objeto no storage e enfileira o processamento (per `phase-03-videos/TD-04`, `phase-03-videos/TD-10`).

**Request headers:**
- Authorization: Bearer {access_token}
- Content-Type: application/json

**Request body:**
- parts: array, required, 1 a 10000 itens — cada item `{ partNumber: integer, etag: string }`

**Response 202:**
- id: string (uuid)
- publicId: string
- status: string — `PROCESSING`

**Error responses:**
- 400 validation error: `parts` inválido
- 401 unauthorized
- 404 VIDEO_NOT_FOUND
- 409 VIDEO_INVALID_STATE: vídeo não está em `DRAFT` (inclui `ERROR` por `upload_abandoned`)
- 422 UPLOAD_INCOMPLETE: o storage rejeitou as partes, ou o tamanho final difere de `sizeBytes`

---

#### DELETE /videos/:id/upload (SI-03.6)

Aborta o multipart e remove o rascunho do dono.

**Request headers:**
- Authorization: Bearer {access_token}

**Response 204:** No content.

**Error responses:**
- 401 unauthorized
- 404 VIDEO_NOT_FOUND
- 409 VIDEO_INVALID_STATE: vídeo não está em `DRAFT`

---

#### GET /videos/:publicId (SI-03.7)

Metadados e status do vídeo. Acesso por `phase-03-videos/TD-08` (revisão de 2026-12-19): dono em qualquer status; demais chamadores, inclusive anônimos, apenas `READY`. Rota `@Public()` com autenticação opcional.

**Request headers:**
- Authorization: Bearer {access_token} — opcional

**Response 200:**
- id: string (uuid) — somente quando o chamador é o dono; omitido nos demais casos
- publicId: string
- status: string
- originalFilename: string
- contentType: string
- sizeBytes: integer
- durationSeconds: number | null
- metadata: object | null
- thumbnailUrl: string | null — URL pré-assinada de GET da thumbnail; `null` até o `READY`
- errorReason: string | null — somente para o dono
- createdAt: string (ISO 8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: `publicId` inexistente, ou vídeo não `READY` para quem não é o dono

---

#### GET /videos/:publicId/stream (SI-03.7)

Responde `302` para uma URL pré-assinada de `GetObject`; o storage serve `Range`/`206` (per `phase-03-videos/TD-08`). Mesma regra de acesso do `GET /videos/:publicId`.

**Request headers:**
- Authorization: Bearer {access_token} — opcional

**Response 302:**
- Location: URL pré-assinada do objeto original (`ResponseContentType` = tipo do vídeo)

**Error responses:**
- 404 VIDEO_NOT_FOUND: inexistente, ou não `READY` para quem não é o dono
- 409 VIDEO_FILE_UNAVAILABLE: dono consultando vídeo ainda `DRAFT` (objeto não existe)

---

#### GET /videos/:publicId/download (SI-03.7)

Igual ao stream, com `ResponseContentDisposition: attachment; filename="{originalFilename}"` assinado na URL.

**Request headers:**
- Authorization: Bearer {access_token} — opcional

**Response 302:**
- Location: URL pré-assinada com `response-content-disposition=attachment`

**Error responses:**
- 404 VIDEO_NOT_FOUND
- 409 VIDEO_FILE_UNAVAILABLE

---

#### Validation Rules — vídeos

- `filename`: string, 1 a 255 caracteres, sem separadores de caminho (`/`, `\`)
- `contentType`: lista fechada de quatro tipos; define a extensão de `storage_key`
- `sizeBytes`: inteiro positivo, no máximo `VIDEO_MAX_SIZE_BYTES` (10GB)
- `partNumbers`: 1 a 100 inteiros distintos por chamada, entre 1 e `partCount`
- `parts[].etag`: string não vazia; `parts[].partNumber`: inteiro entre 1 e `partCount`, sem repetição
- `:id` é UUID; `:publicId` tem 11 caracteres base64url

### Authorization Matrix

Regra de acesso a leitura/stream/download fixada em `phase-03-videos/TD-08` (revisão de 2026-12-19). "Owner" = dono do canal ao qual o vídeo pertence. Endpoints de upload nunca são públicos.

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|---------------|-------|
| POST /videos | ✗ | ✓ (cria no próprio canal) | ✓ |
| POST /videos/:id/upload/parts | ✗ | ✗ | ✓ |
| POST /videos/:id/upload/complete | ✗ | ✗ | ✓ |
| DELETE /videos/:id/upload | ✗ | ✗ | ✓ |
| GET /videos/:publicId | ✓ somente `READY` | ✓ somente `READY` | ✓ qualquer status |
| GET /videos/:publicId/stream | ✓ somente `READY` | ✓ somente `READY` | ✓ qualquer status com objeto (`PROCESSING`, `READY`, `ERROR`) |
| GET /videos/:publicId/download | ✓ somente `READY` | ✓ somente `READY` | ✓ qualquer status com objeto (`PROCESSING`, `READY`, `ERROR`) |

Notas: para quem não é dono, vídeo não `READY` responde `404 VIDEO_NOT_FOUND` (não revela existência). Rotas de `:id` (uuid) retornam `404` também quando o vídeo é de outro canal. O worker e o sweeper não passam por HTTP.

### Error Catalog

Formato herdado: `DomainException(errorCode, httpStatus, message)` mapeado por `DomainExceptionFilter` para `{ statusCode, error, message }`. As novas exceções ficam em `src/common/exceptions/domain.exception.ts`, junto das existentes.

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | Vídeo inexistente, de outro canal, ou não `READY` para quem não é o dono |
| VIDEO_TOO_LARGE | 413 | `sizeBytes` acima de `VIDEO_MAX_SIZE_BYTES` (10GB) |
| UNSUPPORTED_VIDEO_TYPE | 415 | `contentType` fora da lista permitida |
| VIDEO_INVALID_STATE | 409 | Operação de upload em vídeo que não está em `DRAFT` |
| UPLOAD_INCOMPLETE | 422 | Storage rejeitou o `CompleteMultipartUpload`, ou o objeto final tem tamanho diferente do declarado |
| VIDEO_FILE_UNAVAILABLE | 409 | Dono pede stream/download de vídeo `DRAFT` (o objeto ainda não existe) |

Códigos internos do worker (`processing_failed`, `upload_abandoned`) não são códigos HTTP: ficam em `videos.error_reason` (per `phase-03-videos/TD-10` e `videos-abandoned-upload-cleanup/TD-03`).

### Events/Messages

Fila BullMQ sobre Redis (per `phase-03-videos/TD-01`). O produtor é a API; o consumidor é o worker, um segundo entrypoint Nest da mesma base de código (per `phase-03-videos/TD-05`).

#### video.uploaded

Fila `video-processing`, job `process-video`.

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` (per `phase-03-videos/TD-04`)
**Consumer:** `VideoProcessingProcessor` no worker (per `phase-03-videos/TD-05`, `phase-03-videos/TD-06`)
**Trigger:** `POST /videos/:id/upload/complete` bem-sucedido; o vídeo já está em `PROCESSING`.
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-10`). Idempotente: `jobId` = id do vídeo, saídas em chaves fixas (`videos/{id}/thumbnail.jpg`), e o processador ignora vídeo que não está em `PROCESSING`. Opções do job: `attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }`. Na última falha, o worker grava `status = ERROR` e `error_reason = processing_failed`.

#### video.upload.sweep

Fila `video-maintenance`, job `sweep-abandoned-uploads`.

**Payload:**

```json
{}
```

**Producer:** o worker, ao subir, com `upsertJobScheduler('abandoned-upload-sweeper', { every: SWEEP_INTERVAL_MS })` (per `videos-abandoned-upload-cleanup/TD-02`)
**Consumer:** `AbandonedUploadSweeperProcessor` no worker (per `videos-abandoned-upload-cleanup/TD-01`)
**Trigger:** agendador repetível; seleciona vídeos `DRAFT` com `last_activity_at` mais antigo que `UPLOAD_ABANDON_AFTER_HOURS` (padrão 48), chama `AbortMultipartUpload` e marca `ERROR` com `error_reason = upload_abandoned` (per `videos-abandoned-upload-cleanup/TD-03`).
**Delivery semantics:** at-least-once. Idempotente: o filtro por `status = DRAFT` e o abort tolerante a `NoSuchUpload` tornam a repetição inofensiva.

---

## Dependency Map

SI-03.1 (root — infraestrutura do Compose)
├── SI-03.4 — depende de SI-03.1 e SI-03.2 (o storage real precisa existir e a config estar tipada)
└── SI-03.8 — depende de SI-03.1 e SI-03.4 (ffmpeg na imagem e URL pré-assinada para ler o vídeo)
SI-03.2 (root, independente — configuração tipada)
├── SI-03.4 — storage lê `storageConfig`
└── SI-03.5 — fila lê `queueConfig`
SI-03.3 (root, independente — entidade e migration)
SI-03.6 — depende de SI-03.3, SI-03.4 e SI-03.5 (entidade, storage e fila precisam existir)
└── SI-03.7 — depende de SI-03.6 (reusa `VideosService`, `VideosController` e as exceções)
SI-03.9 — depende de SI-03.3, SI-03.4, SI-03.5 e SI-03.8 (consome a fila e usa storage, entidade e mídia)
└── SI-03.10 — depende de SI-03.9 (o sweeper roda no mesmo worker)
SI-03.11 — depende de SI-03.7, SI-03.9 e SI-03.10 (E2E completo exige API, worker e sweeper prontos)

---

## Deliverables

- [ ] SI-03.1 — Infra Compose: storage, Redis, bucket e worker
- [ ] SI-03.2 — Configuração tipada de storage, fila e vídeos
- [ ] SI-03.3 — Entidade Video e migration
- [ ] SI-03.4 — StorageModule: multipart, presign e objetos
- [ ] SI-03.5 — QueueModule: filas BullMQ
- [ ] SI-03.6 — Fluxo de upload: serviço, DTOs e endpoints
- [ ] SI-03.7 — Consulta, streaming e download
- [ ] SI-03.8 — MediaToolsService: ffprobe e thumbnail
- [ ] SI-03.9 — Worker de processamento de vídeo
- [ ] SI-03.10 — Sweeper de uploads abandonados
- [ ] SI-03.11 — Fluxo completo, documentação e CLAUDE.md

**Full test suites:**

- [ ] Infraestrutura sobe saudável (`cd nestjs-project && docker compose up -d && docker compose ps`)
- [ ] Migrations aplicam (`cd nestjs-project && docker compose exec nestjs-api npm run migration:run`)
- [ ] Backend tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes nos arquivos novos (`cd nestjs-project && docker compose exec nestjs-api npx eslint <arquivos novos da fase>` — o lint legado já falha e não faz parte desta fase)
