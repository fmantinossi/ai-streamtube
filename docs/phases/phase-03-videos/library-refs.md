---
libs:
  "@nestjs/bullmq":
    version: "^11.0.5"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-19T11:04:29-03:00"
  "bullmq":
    version: "^6.9.0"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-19T11:04:29-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1194.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-19T11:04:29-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1194.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-19T11:04:29-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T11:00:10-03:00"
  docs/decisions/technical-decisions-videos-abandoned-upload-cleanup.md: "2026-12-19T11:00:10-03:00"
---

# Library references — Phase 03 (Videos)

Distilled from Context7 for the surfaces the Phase 03 TDs use. Versions follow what `npm view` reported for Nest 11 compatibility (`@nestjs/bullmq` 11.x; 12.x targets Nest 12).

### @nestjs/bullmq

Used by `phase-03-videos/TD-01` (queue) and `TD-05` (worker entrypoint).

- Producer: inject a queue by the name given to `BullModule.registerQueue({ name: 'video-processing' })` with `@InjectQueue('video-processing') private queue: Queue` (`Queue` is imported from `bullmq`).
- Consumer: a class decorated with `@Processor('video-processing')` that extends `WorkerHost` and implements `async process(job: Job)`. The return value is stored on the job; `job.updateProgress(n)` reports progress.
- Connection is configured once with `BullModule.forRoot({ connection: { host, port } })`; in Compose the host is the Redis service name, never localhost.

### bullmq

Used by `TD-01`, `TD-10` (retry policy) and `videos-abandoned-upload-cleanup/TD-02` (repeatable sweeper).

- Retries: `queue.add(name, data, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } })`. Without `attempts` a failed job is not retried; without `backoff` it retries immediately. After the last attempt the job is failed — the worker's `failed` event is where the video is marked `ERROR`.
- Idempotency: pass `jobId` in the options (use the video id) so a repeated `complete` call does not enqueue a duplicate job.
- Repeatable job: in BullMQ 6 use job schedulers, `queue.upsertJobScheduler('abandoned-upload-sweeper', { every: 3600000 }, { name: 'sweep', data: {}, opts: {} })`. `upsertJobScheduler` is idempotent, so calling it on every worker boot is safe. The legacy `repeat` option is migrated to this API.

### @aws-sdk/client-s3

Used by `TD-02` (endpoint contract), `TD-03` (multipart) and `TD-11` (keys).

- Client for an S3-compatible server: `new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })`. `forcePathStyle` is the v3 name of v2's `s3ForcePathStyle`; it keeps the bucket in the URL path, which S3-compatible servers on a Compose hostname need.
- Multipart commands: `CreateMultipartUploadCommand` (returns `UploadId`), `UploadPartCommand` (presigned, client side), `ListPartsCommand`, `CompleteMultipartUploadCommand` (parts with `ETag` + `PartNumber`), `AbortMultipartUploadCommand`.
- `HeadObjectCommand` returns `ContentLength`/`ContentType` and is the server-side check of the final object size/type after `complete`.
- Presigned URLs embed the host they were signed for: sign with a client whose `endpoint` is the browser-reachable public one, not the Compose-internal one (TD-02 endpoint contract).

### @aws-sdk/s3-request-presigner

Used by `TD-03` (part URLs), `TD-06` (ranged read URL for ffprobe/ffmpeg) and `TD-08` (stream/download redirect).

- `getSignedUrl(client, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn })`. `expiresIn` is in seconds and defaults to 900 when omitted.
- `getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), { expiresIn })` serves streaming with HTTP `Range`/206 handled by the storage.
- Download: pass `ResponseContentDisposition: 'attachment; filename="..."'` on the `GetObjectCommand`. Response-header overrides only work on signed requests, which a presigned URL is.
