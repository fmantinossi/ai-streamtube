---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-19
scope_description: "Video upload and background processing: S3-compatible object storage, processing queue and worker, 10GB upload strategy, metadata/thumbnail extraction, unique URL, streaming/download delivery, status lifecycle and failure handling."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — video module, storage/queue integration, migration, worker and new Compose services.
- `next-frontend/` — no open decision: the video UI is explicitly out of scope for this phase (`description.md`). Cross-layer TDs below fix the HTTP contract the frontend will consume in later phases.

_Inherited (not reopened):_ config via `@nestjs/config` + Joi + namespaced `registerAs` (phase-01 TD-01..04); class-validator DTOs, domain exception filter, `@nestjs/throttler`, guard-based JWT auth (phase-02). Object storage is already given by the project as S3-compatible (`docs/diagrams/software-arch.mermaid`); only the *server image* and *usage* are decided here.

_Verified on 2026-12-19:_ `@nestjs/bullmq@11.0.5` peers `@nestjs/common|core ^10 || ^11` and `bullmq ^3..^6` (`@nestjs/bullmq@12` targets the Nest 12 line); `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` are on 3.x; the backend runs on `node:25.6.0-slim` (no ffmpeg).

---

## TD-01: Message queue technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The project plan leaves the queue as "TBD" (`software-arch.mermaid`). The API publishes a job when an upload completes and a separate worker consumes it. It needs retries with backoff and idempotent redelivery (TD-10). This is the main stack decision of the phase; it adds a container to Compose and a config contract (host/port) in Joi, `compose.yaml` and `.env.example`.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- Redis-backed queue with a first-party Nest module (`BullModule.registerQueue`, `@Processor` + `WorkerHost`). `attempts`, `backoff`, `jobId` and failed-job inspection are built in.
- **Pros:** official Nest integration for Nest 11 (`@nestjs/bullmq@11`); retry/backoff without custom topology; custom `jobId` gives idempotent enqueue; small image.
- **Cons:** adds Redis; durability depends on Redis persistence (AOF) configuration; enqueue is not transactional with PostgreSQL.

### Option B: RabbitMQ (`@nestjs/microservices` RMQ transport)
- AMQP broker with durable queues, acks and dead-letter exchanges.
- **Pros:** strong delivery guarantees; DLX is native; broker-grade routing for future consumers.
- **Cons:** heavier broker; retry with delay needs hand-built DLX + TTL topology; Nest's RMQ transport is oriented to message patterns rather than job semantics.

### Option C: pg-boss (queue on the existing PostgreSQL)
- Job table + `SKIP LOCKED` polling inside the database already in the stack.
- **Pros:** no new infrastructure; enqueue can share a DB transaction with the video row; retries/expiry built in.
- **Cons:** no first-party Nest module (custom provider); polling load on the primary DB; diverges from the C4 diagram, where the queue is its own container.

**Recommendation:** Option A — it is the only option with an official Nest 11 module that gives retries, backoff and `jobId` idempotency out of the box, at the cost of one small Redis container that the Compose-based stack absorbs easily; C is credible but trades a Nest-native integration for transactional enqueue the phase does not require.

**Decision:** A (BullMQ + Redis)
**Libraries:** `@nestjs/bullmq`, `bullmq`

---

## TD-02: S3-compatible storage server (image) and endpoint contract

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The project mandates S3-compatible storage, locally via MinIO. Checked on 2026-12-19 with `docker manifest inspect`: `minio/minio` and `quay.io/minio/minio` no longer resolve (MinIO Community Edition was archived; images removed). Resolving: `pgsty/silo`, `pgsty/minio`, `rustfs/rustfs`, `chrislusf/seaweedfs`, `cgr.dev/chainguard/minio`. The server must support multipart upload, presigned URLs and `Range` GET — TD-03 and TD-08 depend on it. Also a contract: presigned URLs embed the host in the signature, so the API needs an **internal** endpoint (Compose service name, used for server-side calls) and a **public** endpoint (host reachable by the client, used only to presign); both must be consistent across Joi, `compose.yaml` and `.env.example`.

**Options:**

### Option A: `pgsty/silo` (community MinIO fork), pinned tag
- Drop-in continuation of MinIO with the same S3 behaviour, env vars and console.
- **Pros:** closest to what the enunciado and `CLAUDE.md` describe; minimal change vs. MinIO docs.
- **Cons:** third-party fork (AGPL) with uncertain long-term maintenance; must pin a tag, never `latest`.

### Option B: RustFS (`rustfs/rustfs`)
- Actively developed S3-compatible server written in Rust.
- **Pros:** open-source, maintained, positioned as a MinIO replacement.
- **Cons:** young project; multipart/presign/Range parity must be proven by our integration tests.

### Option C: SeaweedFS (`chrislusf/seaweedfs`) with S3 gateway
- Distributed store exposing an S3 API through a gateway process.
- **Pros:** mature and widely used.
- **Cons:** several processes (master, volume, filer, S3) for a dev stack; more Compose surface than the phase needs.

### Option D: Chainguard MinIO image (`cgr.dev/chainguard/minio`)
- Rebuilt image of the last upstream MinIO source.
- **Pros:** original MinIO code, free to pull.
- **Cons:** upstream is archived, so no upstream security fixes; relies on a vendor's continued builds.

**Recommendation:** Option A, pinned by tag — it preserves the MinIO semantics the project already assumes with the least change; because every candidate is only "S3-compatible" in claim, the integration tests (multipart, presign, ranged GET against the real container) are the acceptance gate, with B as the fallback if A fails them. Production keeps real S3 behind the same env-driven endpoints.

**Decision:** A (pgsty/silo, pinned tag)

---

## TD-03: Large-file upload strategy (10GB)

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** The file must not pass through the API (automatic fail criterion). The client-facing handshake (what endpoints, what the client PUTs) is a contract the frontend will implement later; the backend and storage sides are decided now. A single S3 `PUT` is capped at 5GB, so 10GB requires multipart or chunking.

**Options:**

### Option A: S3 multipart upload with presigned part URLs
- API starts the multipart upload and returns presigned `UploadPart` URLs (parts ~100MB, well under the 10,000-part limit); the client PUTs parts straight to storage and sends back the ETags; the API completes the upload.
- **Pros:** zero bytes through the API; parallel and resumable per part; native S3 semantics, same in production S3.
- **Cons:** client must implement part orchestration; total size cannot be enforced by presigning, so the API must validate declared size at init and the real size (`HeadObject`/`ListParts`) at completion; abandoned uploads need an abort path.

### Option B: tus resumable protocol server (`@tus/server` with S3 store)
- API hosts a tus endpoint; bytes flow client → API → storage.
- **Pros:** standard resumable protocol with ready client libraries.
- **Cons:** bytes traverse the API process, contradicting the requirement; extra server component to scale.

### Option C: Streaming multipart through the API (`@aws-sdk/lib-storage` `Upload`)
- API accepts the request stream and pipes it to S3 in parts.
- **Pros:** simple client (one request); size enforceable server-side.
- **Cons:** holds an API connection for the whole transfer (10GB) and consumes API bandwidth/sockets — the "travar" scenario the challenge forbids.

**Recommendation:** Option A — it is the only option that keeps the API out of the data path while supporting 10GB; its cost (client-side orchestration, server-side size validation) is acceptable because the frontend is out of scope and the contract is documented in the plan's API Contracts.

**Decision:** A (S3 multipart with presigned part URLs)
**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`

---

## TD-04: Draft pre-registration and upload-completion trigger

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The video row must exist as a draft when the upload starts, and processing must start only when the object is fully assembled. This decides who tells the system "the upload is done", which couples the API, storage and queue. Depends on TD-01 and TD-03.

**Options:**

### Option A: Explicit "initiate" and "complete" endpoints
- `POST` initiate creates the draft row and the multipart upload; `POST` complete (with part ETags) finalizes the object in storage, validates size/type, moves the video to processing and enqueues the job.
- **Pros:** deterministic and testable end to end with the real stack; no dependency on storage-server features; completion and enqueue happen in one place.
- **Cons:** relies on the client calling complete; abandoned drafts remain until cleaned (abort + expiry policy).

### Option B: Storage bucket event notifications
- Storage emits an event on object creation; a consumer enqueues the job.
- **Pros:** completion is observed server-side, independent of the client.
- **Cons:** notification support and config differ across MinIO forks/RustFS/S3 (SNS/SQS/EventBridge); harder to test locally; adds moving parts.

**Recommendation:** Option A — explicit endpoints keep the whole flow inside code we own and test, and avoid coupling the design to notification features that vary across the storage candidates in TD-02.

**Decision:** A (Explicit initiate/complete endpoints)

---

## TD-05: Worker execution model

**Scope:** Repo-wide

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The C4 diagram shows the Video Worker as its own container ("FFmpeg"), consuming the queue and updating DB and storage. The worker needs ffmpeg/ffprobe binaries, DB entity access and the queue/storage clients; the dev image (`node:25.6.0-slim`) has no ffmpeg. Affects `compose.yaml`, Dockerfile(s) and module layout.

**Options:**

### Option A: Same codebase, second Nest entrypoint (standalone application context)
- A `worker` service built from the existing project image plus `ffmpeg`, started with a different command that boots only the modules the worker needs (config, database, storage, queue, video processing).
- **Pros:** reuses entities, config and tests; one dependency set; consistent with "add a phase, don't rewrite".
- **Cons:** API and worker share a dependency/image lifecycle; the worker image carries API-only code unless the entrypoint is kept lean.

### Option B: Separate Node package/project for the worker
- Its own `package.json` and Dockerfile under the repo, duplicating or publishing shared types.
- **Pros:** hard isolation; independent deployment and dependencies.
- **Cons:** duplicates entities/config or needs a shared package; more tooling for a single-consumer worker.

**Recommendation:** Option A — it reuses the TypeORM entities, Joi config and Nest testing setup already in the repo, and the Compose `worker` service differs from the API only by image packages and command; a split (B) can be done later if deployment isolation becomes necessary.

**Decision:** A (Same codebase, second Nest entrypoint)

---

## TD-06: Metadata extraction and thumbnail strategy

**Scope:** Backend

**Capability:** Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker must obtain duration/metadata (ffprobe) and one frame as thumbnail without choking on files up to 10GB. Covers also "Processamento automático do vídeo após upload (extração de duração e metadados)".

**Options:**

### Option A: Spawn `ffprobe`/`ffmpeg` CLI reading the object through a presigned GET URL
- ffprobe reads metadata over HTTP range requests; ffmpeg seeks to a timestamp (e.g. 10% of the duration) and extracts one JPEG, uploaded to the thumbnail key.
- **Pros:** no full download of a 10GB file and no local disk pressure; no wrapper dependency; same tools on every environment.
- **Cons:** needs the internal (non-public) presign endpoint reachable from the worker; behaviour depends on container formats being seekable over HTTP.

### Option B: Download the object to temporary disk, then process locally
- Worker streams the object to a temp file, runs the CLIs, deletes the file.
- **Pros:** simplest, format-agnostic.
- **Cons:** up to 10GB of temp disk and transfer time per job; slow and risky under concurrency.

### Option C: `fluent-ffmpeg` wrapper over either input mode
- Fluent API around the CLI.
- **Pros:** friendlier API.
- **Cons:** extra dependency over a thin CLI contract; wrapper maintenance status must be confirmed in `library-refs.md` before adoption.

**Recommendation:** Option A — reading through ranged HTTP avoids copying 10GB per job; using the CLI directly keeps the contract at the process boundary, which is easy to integration-test with a small real video. Fall back to B only per-job if probing over HTTP fails.

**Decision:** A (ffprobe/ffmpeg CLI over presigned ranged URL)

---

## TD-07: Unique video URL identifier

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a stable, collision-free identifier for its URL. Titles do not exist yet at upload time (editing is Phase 04), so the identifier cannot derive from them. Affects the data model (column + unique index) and every later phase that links to videos.

**Options:**

### Option A: Separate short random public id (e.g. 11 chars, base64url from a CSPRNG) with a UNIQUE index
- Internal primary key stays a UUID; `public_id` is what appears in URLs; insert retries on the (rare) unique violation.
- **Pros:** short, non-enumerable URLs; internal PK not exposed; collision handled by the database constraint.
- **Cons:** extra column and a retry path.

### Option B: Expose the UUID primary key in the URL
- **Pros:** no extra column; uniqueness inherent.
- **Cons:** long URLs; couples the public contract to the internal key.

### Option C: Title-derived slug plus suffix
- **Pros:** readable URLs.
- **Cons:** no title at upload; renames break links; collision logic is complex.

**Recommendation:** Option A — it gives short, non-guessable URLs and enforces uniqueness in the database rather than in application logic, without depending on titles that do not exist yet.

**Decision:** A (Short random public id, UNIQUE)

---

## TD-08: Streaming and download delivery

**Scope:** Cross-layer

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Playback needs `Range` support (`206 Partial Content`); download needs an attachment response. The C4 diagram shows the frontend streaming from object storage. Anonymous playback is a project requirement (later phases), so the resolving endpoint must work without auth. Depends on TD-02 (public vs internal endpoint).

**Options:**

### Option A: API resolves the video and redirects (302) to a short-lived presigned GET URL
- Storage serves bytes and handles `Range`/`206`; download uses a presigned URL with `ResponseContentDisposition: attachment`.
- **Pros:** API never sits in the data path; reuses storage's Range implementation; matches the C4 "frontend streams from storage" edge.
- **Cons:** URL expires (client must re-request); redirect behaviour varies slightly across players; requires the public presign endpoint of TD-02.

### Option B: API proxies the stream with `Range` → `206`
- API issues ranged `GetObject` calls and pipes bytes to the client.
- **Pros:** stable URL; full control over auth and headers.
- **Cons:** API carries all playback traffic and holds sockets — scales poorly and contradicts the "don't tie up the API" goal.

### Option C: Public bucket / CDN direct URLs
- **Pros:** simplest and fastest.
- **Cons:** no access control (unlisted/visibility rules in Phase 04 become impossible); not acceptable beyond a prototype.

**Recommendation:** Option A — it keeps the API out of the data path and leaves access control in the API (it decides whether to issue the presigned URL), which is what later visibility rules need; proxying (B) is the fallback if a target player cannot follow redirects.

**Decision:** A (302 to presigned GET)
**Libraries:** —

**Revisions:**
- 2026-12-19 — Access rule for Phase 03 fixed: the channel owner may obtain stream/download URLs for a video in any status; any other caller (including anonymous) only for `READY` videos. Rationale: resolves validation AMB-1 (Authorization Matrix needs an explicit rule; aligns with Phase 04 visibility and Phase 05 anonymous viewing).

---

## TD-09: Video status model

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The enunciado asks for a lifecycle "rascunho → processando → pronto/erro" persisted in the database. Phase 04 later introduces "rascunho → publicação" and visibility, so the meaning of "draft" must not be overloaded.

**Options:**

### Option A: Single `status` enum: `DRAFT → PROCESSING → READY | ERROR`
- `DRAFT` = row created, upload in progress or awaiting completion; `PROCESSING` = job enqueued/running; `READY`/`ERROR` are terminal.
- **Pros:** matches the enunciado and plan literally; one column; simple transitions to test.
- **Cons:** Phase 04's publication state would need a separate column or a Revision of this TD.

### Option B: Two orthogonal columns: `processing_status` and (Phase 04) `publication_status`
- **Pros:** avoids overloading "draft"; publication added without touching processing.
- **Cons:** deviates from the described lifecycle; adds a column whose values this phase barely uses.

**Recommendation:** Option A — it is exactly the lifecycle the phase specifies and is the smallest model that satisfies it; Phase 04 can introduce publication as a new column without changing these states.

**Decision:** A (Single status enum)

---

## TD-10: Processing failure and retry policy

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** ffmpeg can fail (corrupt/unsupported file) or the worker can crash mid-job. The status must end in `ERROR` with a reason rather than stay in `PROCESSING` forever. Depends on TD-01 (retry features differ by queue) and TD-09.

**Options:**

### Option A: Queue-level retries with exponential backoff, then `ERROR` with stored reason
- Job attempts (e.g. 3) with backoff; processing is idempotent (job id = video id, outputs at fixed keys); after the last attempt the worker marks the video `ERROR` and records the message.
- **Pros:** transient failures self-heal; no manual intervention; uses queue built-ins.
- **Cons:** definitively bad files burn all attempts before surfacing the error.

### Option B: No retries; first failure marks `ERROR`
- **Pros:** simplest, immediate feedback.
- **Cons:** transient failures (storage hiccup) become permanent errors.

### Option C: Retries plus dead-letter queue and manual reprocess endpoint
- **Pros:** full operability.
- **Cons:** reprocessing and ops tooling are beyond this phase's capabilities.

**Recommendation:** Option A — retries with backoff plus a terminal `ERROR` state cover transient and permanent failures with queue built-ins and no extra endpoints; C's tooling has no capability backing in this phase.

**Decision:** A (Retries with backoff, then ERROR)

---

## TD-11: Bucket and object-key layout

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Bucket name and key scheme are a cross-component contract: the API (presign), the worker (read original, write thumbnail), `compose.yaml` (bucket creation) and the database (stored keys) must agree.

**Options:**

### Option A: One bucket, per-video prefix: `videos/{videoId}/original.<ext>` and `videos/{videoId}/thumbnail.jpg`
- **Pros:** one bucket to provision; all assets of a video share a prefix (easy cleanup); keys derive from the internal id and are never user-controlled.
- **Cons:** a single bucket policy for both asset kinds.

### Option B: Two buckets (`videos`, `thumbnails`)
- **Pros:** independent policies/lifecycles per asset type.
- **Cons:** two buckets to provision and configure; no policy difference is needed in this phase.

**Recommendation:** Option A — a single bucket with a per-video prefix is the minimum provisioning, makes cleanup of an abandoned video a prefix delete, and the key scheme stays derivable from the video id.

**Decision:** A (One bucket, per-video prefix)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message queue technology | A — BullMQ + Redis | A (BullMQ + Redis) |
| TD-02 | Repo-wide | S3-compatible storage server image and endpoint contract | A — pgsty/silo (pinned), B as fallback | A (pgsty/silo, pinned tag) |
| TD-03 | Cross-layer | Large-file upload strategy (10GB) | A — S3 multipart with presigned parts | A (S3 multipart with presigned part URLs) |
| TD-04 | Backend | Draft pre-registration and completion trigger | A — explicit initiate/complete endpoints | A (Explicit initiate/complete endpoints) |
| TD-05 | Repo-wide | Worker execution model | A — same codebase, second Nest entrypoint | A (Same codebase, second Nest entrypoint) |
| TD-06 | Backend | Metadata extraction and thumbnail strategy | A — CLI over presigned ranged URL | A (ffprobe/ffmpeg CLI over presigned ranged URL) |
| TD-07 | Backend | Unique video URL identifier | A — short random public id, UNIQUE | A (Short random public id, UNIQUE) |
| TD-08 | Cross-layer | Streaming and download delivery | A — 302 to presigned GET | A (302 to presigned GET) |
| TD-09 | Backend | Video status model | A — single status enum | A (Single status enum) |
| TD-10 | Backend | Failure and retry policy | A — retries with backoff, then ERROR | A (Retries with backoff, then ERROR) |
| TD-11 | Backend | Bucket and object-key layout | A — one bucket, per-video prefix | A (One bucket, per-video prefix) |
