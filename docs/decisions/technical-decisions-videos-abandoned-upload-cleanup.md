---
scope_type: ad-hoc
related_phases: [3]
status: decided
date: 2026-12-19
scope_description: "Policy for abandoned video uploads in Phase 03: expiry of DRAFT videos that never complete and cleanup of incomplete multipart uploads left in object storage."
---

# Technical Decisions — Abandoned Upload Cleanup (Phase 03)

_Subprojects in scope:_

- `nestjs-project/` — video module (sweeper), storage client (`AbortMultipartUpload`), queue/worker, Joi config and `compose.yaml` if a scheduler is added.
- `next-frontend/` — no open decision: the video UI is out of scope for this phase.

_Depends on (Phase 03, not reopened here):_ `phase-03-videos/TD-01` (queue), `phase-03-videos/TD-02` (storage server image), `phase-03-videos/TD-03` (multipart presigned upload), `phase-03-videos/TD-04` (explicit initiate/complete endpoints), `phase-03-videos/TD-09` (status enum `DRAFT → PROCESSING → READY | ERROR`). Opened by validation issue `MD-1` (`docs/phases/phase-03-videos/validation.md`).

_Verified on 2026-12-19:_ MinIO documents a server-side sweep of stale multipart uploads (default expiry 24h, checked every 6h), but sources disagree on whether an S3 `AbortIncompleteMultipartUpload` lifecycle rule is accepted by the open-source MinIO server (reports of the rule not being saved vs. guides showing it working); real S3 supports the lifecycle rule. Which behavior applies depends on the image chosen in `phase-03-videos/TD-02` and must be tested, not assumed. `@nestjs/schedule@12.0.4` declares peers `@nestjs/core|common ^11 || ^12`.

---

## TD-01: Abandoned-upload cleanup mechanism

**Scope:** Backend

**Capability:** Transversal — covers: Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Initiating an upload creates a `DRAFT` row and an open S3 multipart upload (`phase-03-videos/TD-03`, `TD-04`). If the client never calls complete, both remain: the row stays `DRAFT` forever and the uploaded parts keep consuming storage (up to 10GB each) with no object visible to list. Two independent leaks need a policy: database rows and storage parts.

**Options:**

### Option A: Application sweeper (periodic job)
- A recurring job selects `DRAFT` videos with no activity past a TTL, calls `AbortMultipartUpload` for the stored upload id, and moves the row to its terminal state (TD-03).
- **Pros:** works identically on any S3-compatible server and on real S3; keeps database and storage consistent in one place; testable against the real stack.
- **Cons:** needs a scheduler (TD-02) and the upload id persisted on the row; a failed abort call must be retried on the next run.

### Option B: Storage-side expiry only
- Rely on the server's stale-multipart sweep or an S3 lifecycle rule `AbortIncompleteMultipartUpload`.
- **Pros:** no application code for the storage leak.
- **Cons:** behavior varies by server and is unconfirmed for the candidate images; does nothing for `DRAFT` rows, which stay in the database; the expiry clock (e.g. 24h from write start on MinIO) is not tied to application activity and could abort a legitimately slow 10GB upload.

### Option C: Both — application sweeper plus storage-side expiry as a safety net
- Option A as the authority; a storage lifecycle/stale-upload setting catches anything the sweeper missed.
- **Pros:** defense in depth for crashed sweepers or lost upload ids.
- **Cons:** two mechanisms to configure and keep consistent (TTL values must be coordinated); the storage-side half is only available where the chosen server supports it.

**Recommendation:** Option A — it is the only option that fixes both leaks (rows and parts) portably across the storage candidates of `phase-03-videos/TD-02`; the storage-side setting of C can be added later as a safety net once the chosen image is proven to support it, without changing the application contract.

**Decision:** A (Application sweeper)

---

## TD-02: Sweeper scheduling mechanism

**Scope:** Backend

**Capability:** Transversal — covers: Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Serviço de processamento em segundo plano (filas)

**Context:** The sweeper from TD-01 must run periodically in exactly one place; running it from several API replicas would duplicate work (harmless only if idempotent). Depends on `phase-03-videos/TD-01` (queue technology) and `phase-03-videos/TD-05` (worker model): if the queue is not BullMQ, Option A below does not apply.

**Options:**

### Option A: Queue-native repeatable job executed by the worker
- The existing queue registers a repeatable job (e.g. every hour); the worker, which already holds storage and DB access, runs the sweep. With BullMQ, repeatable jobs are deduplicated by their key.
- **Pros:** no new dependency; a single executor regardless of API replicas; reuses retries/backoff of the queue.
- **Cons:** only valid if the queue choice supports repeatable jobs; the sweep logic must be reachable from the worker entrypoint.

### Option B: `@nestjs/schedule` cron inside the API
- A `@Cron` provider in the video module.
- **Pros:** simple and well documented for Nest; no dependency on the queue choice.
- **Cons:** new dependency; runs in every API instance, so it needs a lock or must be idempotent; ties background work to the API process that the architecture keeps free of heavy work.

### Option C: External scheduler (host cron / separate container)
- **Pros:** fully decoupled from the application.
- **Cons:** extra container and a trigger endpoint or CLI to secure; more Compose surface than the phase needs.

**Recommendation:** Option A — the worker and queue are already part of the phase, so a repeatable job adds no dependency and gives a single executor; Option B is the fallback only if `phase-03-videos/TD-01` selects a queue without repeatable jobs.

**Decision:** A (Repeatable queue job run by the worker)

---

## TD-03: Abandonment threshold and terminal state of expired drafts

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The sweeper needs a threshold and a defined outcome for the row. The threshold must exceed the worst-case duration of a legitimate 10GB upload (about 22 hours at 1 Mbps), so it should be measured from the last activity of the upload (the last time the API issued part URLs or updated the row), not from creation. The outcome interacts with `phase-03-videos/TD-09`, whose enum has no "expired" state. The threshold value is a cross-component key (Joi schema, `compose.yaml`, `.env.example`).

**Options:**

### Option A: Mark the row `ERROR` with a reason (`upload_abandoned`), keep it
- Reuses the existing status enum; the client gets a deterministic error if it later calls complete; the row is kept for audit.
- **Pros:** no new status; no data loss; consistent with the failure model of `phase-03-videos/TD-10`.
- **Cons:** abandoned rows accumulate until a later purge policy exists.

### Option B: Delete the row after aborting the upload
- **Pros:** no accumulation; simplest steady state.
- **Cons:** a late complete call returns "not found", indistinguishable from a wrong id; no audit trail.

### Option C: Add a dedicated `EXPIRED` status
- **Pros:** the most explicit state.
- **Cons:** changes the enum of `phase-03-videos/TD-09`, which the project plan describes as `DRAFT → PROCESSING → READY | ERROR`; adds a state this phase otherwise does not need.

**Recommendation:** Option A, with the threshold configurable through Joi and defaulting to 48h of inactivity — it keeps the status model of `phase-03-videos/TD-09` intact and leaves a deterministic error for late clients, while the 48h default clears the worst-case 10GB transfer window; purging old `ERROR` rows can be revisited when Phase 04 introduces channel video management.

**Decision:** A (Mark ERROR upload_abandoned, 48h inactivity)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Abandoned-upload cleanup mechanism | A — application sweeper | A (Application sweeper) |
| TD-02 | Backend | Sweeper scheduling mechanism | A — repeatable queue job run by the worker | A (Repeatable queue job run by the worker) |
| TD-03 | Backend | Abandonment threshold and terminal state | A — mark `ERROR` (`upload_abandoned`), 48h inactivity default | A (Mark ERROR upload_abandoned, 48h inactivity) |
