---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-21
scope_description: "Backend foundation for video upload and processing: S3-compatible object storage layout, presigned multipart upload for 10GB files, Redis-backed BullMQ queue, dedicated FFmpeg worker, unique video URLs, status lifecycle, streaming with HTTP ranges, and download."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers video draft creation, presigned multipart upload, queue-based processing, thumbnail generation, unique URLs, streaming and download, plus the new Docker Compose services (MinIO, Redis, worker).
- `next-frontend/` — Frontend deferred: the video upload/player interface is explicitly out of scope for this phase (`docs/project-plan.md`, Fase 03 deliverables). No open decision in this document.

---

## TD-01: S3-Compatible Object Storage Client Library

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The architecture diagram already fixes Object Storage as S3/MinIO (`docs/diagrams/software-arch.mermaid`). The open choice is which Node.js client the API and worker use to talk to the S3-compatible endpoint (MinIO locally, S3 in production), including presigned multipart URLs and streaming reads.

**Options:**

### Option A: @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner
- Official AWS SDK for JavaScript v3, modular packages. Works against MinIO with `forcePathStyle: true` and a custom `endpoint`.
- **Pros:** Official S3 API implementation and documentation; supports every multipart operation (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`), presigned URLs, `GetObject` with `Range`, and streaming bodies. Switching from MinIO to real S3 is a configuration change only. Actively maintained modular packages keep the dependency surface small.
- **Cons:** Presigned upload part URLs require `UploadPartCommand` + `getSignedUrl`; slightly more verbose client setup (`endpoint`, `region`, `forcePathStyle`, credentials). Two packages to install.

### Option B: minio (official MinIO JS client)
- MinIO's own Node.js SDK.
- **Pros:** API tailored to MinIO; includes `presignedPutObject` and multipart helpers; simple client constructor.
- **Cons:** MinIO-specific surface — production target is S3-compatible but the plan mentions S3; switching drivers later is extra work. Multipart presigned `uploadPart` support exists but is less standard than the AWS SDK. Documentation is narrower than AWS SDK.

**Recommendation:** **Option A (@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner)** — S3 is the production contract and MinIO implements the same API. The official SDK covers presigned multipart and ranged reads with well-documented commands, and the local/production switch is purely configuration.

**Decision:** A (@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner)

---

## TD-02: Bucket and Object Key Layout

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Videos can be up to 10GB and thumbnails are derived artifacts. The bucket must stay private (uploads and playback go through signed URLs or the API), and keys must avoid collisions while keeping objects addressable by video and channel.

**Options:**

### Option A: Single private bucket with channel-scoped keys
- One bucket `streamtube-videos` (configurable via `STORAGE_BUCKET`). Source keys: `videos/{channelId}/{videoId}/source`; thumbnails: `thumbnails/{videoId}.jpg`. The API ensures the bucket exists at startup (`HeadBucket` → `CreateBucket`).
- **Pros:** One bucket per environment simplifies provisioning and lifecycle policies. Channel prefix groups objects per owner. The internal UUID `videoId` cannot collide and is decoupled from the public URL id. Private bucket + API-mediated streaming/presigning keeps access control in one place.
- **Cons:** Per-object permissions cannot be set at bucket level — must be enforced by API and signed URLs. Deleting a channel requires prefix cleanup later.

### Option B: One bucket per channel
- Create a bucket named after each channel's id/nickname.
- **Pros:** Physical isolation per channel; easy per-channel retention.
- **Cons:** Bucket-per-channel is an anti-pattern for high channel counts (bucket quotas, slow creation, credentials/policies complexity). MinIO/S3 bucket creation is heavyweight compared with key prefixes.

### Option C: Separate buckets for videos and thumbnails
- `streamtube-videos` and `streamtube-thumbnails`.
- **Pros:** Different retention/serving policies for large files vs small images.
- **Cons:** Two buckets to provision and configure; thumbnails are small and naturally co-located with their video; the requirement treats both as one storage service.

**Recommendation:** **Option A** — a single private bucket with channel-scoped source keys and a dedicated thumbnail prefix. UUID-based keys prevent collisions, and the storage service guarantees bucket creation in every environment.

**Decision:** A (single private bucket; `videos/{channelId}/{videoId}/source` and `thumbnails/{videoId}.jpg`)

---

## TD-03: Upload Protocol for Files up to 10GB

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** Sending a 10GB body through the NestJS API ties up memory/disk and request timeouts and blocks the platform. The upload must go directly to object storage. S3 single-PUT presigned URLs are limited to 5GB, and a failed single PUT restarts from zero. The client also needs to resume/replace failed parts and must know when the upload is complete so processing can start.

**Options:**

### Option A: S3 multipart upload with presigned part URLs (API orchestrates)
- `POST /videos` creates the video row as `draft`, registers the uploader's channel as owner, generates the unique public URL id, calls `CreateMultipartUpload`, stores the `upload_id`, and returns the video + part size. The client computes part numbers and requests presigned `UploadPart` URLs in batches (`POST /videos/:publicId/upload-urls`), PUTs each part directly to MinIO, then calls `POST /videos/:publicId/complete-upload` with `{ part_number, etag }[]`. The API calls `CompleteMultipartUpload`, verifies the final object via `HeadObject`, moves the status to `processing`, and enqueues the processing job.
- **Pros:** Handles >5GB and up to 10GB (S3 multipart max 10,000 parts; 100MB parts → 103 parts for 10GB). File bytes never traverse the API. Parts can be uploaded in parallel and retried individually, so a failure does not restart the whole upload. Completion is an explicit state transition that can validate ownership, size and ETags before enqueueing.
- **Cons:** More endpoints and client-side orchestration (split file into parts, collect ETags). API holds `upload_id`; abandoned uploads need an abort path/lifecycle rule.

### Option B: Single presigned PUT URL
- API returns one presigned `PutObject` URL; client uploads the entire file in one request, then calls complete.
- **Pros:** Simplest client flow (one PUT + one complete).
- **Cons:** S3 single PUT is capped at 5GB — fails the 10GB requirement. No resume/retry per chunk. A network failure restarts the upload.

### Option C: Proxy upload through the API (multipart form / streaming)
- Client streams the file to the NestJS API, which tees it to storage.
- **Pros:** Single endpoint; API can inspect bytes immediately.
- **Cons:** Rejected by the phase constraints — 10GB flows through the API, holding connections/resources and making the API the throughput bottleneck. Fails the "sem travar o sistema" requirement.

### Option D: tus resumable upload protocol
- Implement a tus server or tusd daemon in front of storage.
- **Pros:** Standard resumable uploads with offset queries; strong resume story.
- **Cons:** Adds a new protocol server/component not in the architecture; tus stores/uploads to local disk then needs a hook to move into S3. Duplicates multipart semantics already provided by S3/MinIO. Heavier for this phase.

**Recommendation:** **Option A (presigned multipart upload)** — the only option that satisfies 10GB, zero API data-path traffic, resumable parts, and explicit completion into the `processing` state. The API stays a control plane; MinIO/S3 carries the bytes.

**Decision:** A (S3 multipart with presigned UploadPart URLs; API creates draft and completes upload)

---

## TD-04: Background Job Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/project-plan.md` leaves the message queue as TBD (architecture diagram shows "Message Queue (TBD)"). Video processing must be asynchronous, survive API restarts, support retries/backoff and be consumable by a separate worker container. The stack already runs PostgreSQL, and the Compose environment can add one more lightweight service.

**Options:**

### Option A: BullMQ + Redis
- `bullmq` (Node.js) backed by a Redis container (`redis:7-alpine`). API publishes jobs through `Queue.add`; worker consumes through `Worker` with retry, exponential backoff, delayed retries, job ids for deduplication, and job events.
- **Pros:** De facto Node.js/NestJS queue standard; first-class TypeScript; atomic job state in Redis; built-in attempts/backoff/jobId/deduplication and graceful worker close; tiny operational footprint (single Redis service in Compose); mature docs and active maintenance.
- **Cons:** New infrastructure component (Redis). Redis persistence/HA must be considered in production (out of scope locally). Jobs are at-least-once, so the processor must be idempotent.

### Option B: RabbitMQ (amqplib)
- Dedicated AMQP broker container; API publishes messages, worker consumes with manual ack/retry via dead-letter queues.
- **Pros:** Robust routing/exchanges, mature protocol, strong delivery semantics with acks and DLX.
- **Cons:** Heavier container and operational surface; no native job scheduling/backoff utilities — retry/delay/dead-letter must be hand-built; lower-level API with manual ack logic; more code for the same outcome.

### Option C: pg-boss (PostgreSQL-backed queue)
- Queue tables inside PostgreSQL; no extra container.
- **Pros:** Reuses existing PostgreSQL; no Redis; transactional enqueue with DB writes possible.
- **Cons:** No dedicated queue service in Compose — violates the phase's explicit expectation of a real queue service alongside storage/worker. Polling-based load on the main database; throughput lower for heavy queues.

### Option D: Kafka / cloud queue (SQS)
- Event streaming / managed queue.
- **Pros:** High throughput and durability at scale.
- **Cons:** Massive overkill for one job type in a local Docker Compose environment; SQS breaks fully local/offline dev; Kafka operational cost is unjustified.

**Recommendation:** **Option A (BullMQ + Redis)** — smallest operational footprint with the richest job semantics (retry, exponential backoff, jobId deduplication) and the most idiomatic NestJS integration. A dedicated `redis` service in Compose satisfies the real-queue requirement.

**Decision:** A (BullMQ + Redis)

---

## TD-05: Video Worker Execution Model

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload

**Context:** Video processing (download of up to 10GB, ffprobe, thumbnail extraction) is CPU/disk-heavy. It must not run inside the API's HTTP process, and it must be deployable/restartable independently. The worker needs database access, storage access and FFmpeg binaries.

**Options:**

### Option A: Separate Compose service running a NestJS standalone application context
- Same repository/image as the API; a dedicated entrypoint `src/worker.ts` boots `WorkerModule` with `NestFactory.createApplicationContext` (no HTTP server), creates a BullMQ `Worker` for the queue, and handles SIGTERM/SIGINT gracefully. Compose adds a `worker` service (same build context and volume, `command: npm run start:worker`) depending on `db`, `redis`, `minio`. FFmpeg is installed in the shared Docker image.
- **Pros:** Independent scaling and restarts; reuses NestJS DI, config namespaces, TypeORM entities and `StorageService` without duplicating code; no API process CPU starvation; one Docker image to maintain; testable business logic via `VideoProcessorService` directly.
- **Cons:** Shared `node_modules` volume in dev (same pattern as API). Both services use the same image so API also carries FFmpeg binaries (small image-size cost).

### Option B: In-process consumer inside the API
- API application creates the BullMQ `Worker` on bootstrap.
- **Pros:** No extra container or entrypoint.
- **Cons:** Heavy FFmpeg/IO competes with HTTP requests for memory/CPU; scaling workers scales the API; a processing crash/restart affects the API process. Fails the "sem impacto na performance" requirement.

### Option C: Separate worker project/package
- A new subproject with its own package.json, image and build.
- **Pros:** Complete isolation of dependencies.
- **Cons:** Duplicates config, entity models and storage client; monorepo tooling not set up for shared packages; higher maintenance for one queue.

### Option D: Serverless function per job
- Cloud function triggered by storage/queue.
- **Pros:** Elastic scaling, no worker container.
- **Cons:** Breaks local Docker Compose parity; requires cloud infra not present; FFmpeg layer packaging burden; not aligned with the architecture diagram's Video Worker container.

**Recommendation:** **Option A** — a dedicated `worker` Compose service booting a standalone NestJS context from the same codebase. It isolates CPU/IO from the API while maximizing reuse and keeping local/production parity.

**Decision:** A (separate `worker` container, NestJS application context, BullMQ `Worker`, shared codebase/image with FFmpeg)

---

## TD-06: Media Metadata Extraction and Thumbnail Generation

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker must extract duration and video metadata and generate a thumbnail from a frame. Options differ in dependency weight, control over exact ffmpeg arguments, and how the up-to-10GB source is accessed (streaming from S3 vs local temp file).

**Options:**

### Option A: ffmpeg + ffprobe installed in the image, invoked with child_process.execFile
- Worker streams the S3 object to a temporary local file (`/tmp/streamtube/{videoId}/source`) using `stream/promises.pipeline`. Runs `ffprobe -v error -print_format json -show_format -show_streams <file>` to extract duration, width, height, codec, bitrate and fps into JSON metadata. Runs `ffmpeg -y -ss <timestamp> -i <file> -frames:v 1 -vf scale='min(640,iw)':-2 -q:v 2 <thumb>.jpg` to extract one frame, uploads the thumbnail via S3 `PutObject`, then removes the temp directory.
- **Pros:** Zero media npm dependencies; exact control over flags and output; apt `ffmpeg` package is well-maintained and includes ffprobe; `execFile` with argument arrays avoids shell injection; streamed download keeps memory usage constant; works with the 10GB limit because disk (not RAM) holds the source; easiest to debug/reproduce locally.
- **Cons:** Requires ffmpeg in the Docker image (adds image size). Temp disk must accommodate the largest video (documented operational requirement). Parsing ffprobe JSON needs a small mapping layer.

### Option B: fluent-ffmpeg wrapper
- npm package wrapping ffmpeg/ffprobe command building.
- **Pros:** Fluent chain API; progress events; still requires ffmpeg binary installed.
- **Cons:** Package is in maintenance mode/deprecated; hides arguments and complicates error diagnostics; another dependency for little value over `execFile`. Still needs the system binaries.

### Option C: Pure-JS/WASM media libraries (ffmpeg.wasm, mp4box, sharp for frames)
- Run parsers/decoders in Node or WASM.
- **Pros:** No system binaries; portable.
- **Cons:** WASM ffmpeg memory limits make large/high-bitrate videos unreliable; mp4box only parses containers and cannot decode arbitrary formats; frame extraction for thumbnail needs a real decoder. Not suitable for diverse video formats.

**Recommendation:** **Option A** — official FFmpeg/ffprobe binaries invoked directly with `execFile`, combined with a streamed download to a temp file and guaranteed cleanup in `finally`. Minimal dependencies, full format support, constant memory.

**Decision:** A (ffmpeg/ffprobe CLI via `execFile`, streamed download to temp file, JSON metadata + single JPEG frame thumbnail)

---

## TD-07: Unique Video URL Identifier

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a stable public URL identifier that never collides with another video and is safe in URLs. Internal UUIDs are guaranteed unique but long; sequential IDs are guessable and leak volume. Collisions must be handled deterministically at the database boundary.

**Options:**

### Option A: Short random URL-safe id (`public_id`) with UNIQUE constraint and retry
- Generate a 12-character base62 id with `crypto.randomBytes` (≈71 bits of entropy; `generatePublicId` utility). Store in `videos.public_id varchar(12) UNIQUE NOT NULL`. On PostgreSQL unique violation (`23505` on `public_id`), regenerate and retry (bounded attempts). External routes use `public_id` (`/videos/:publicId`), while internal FK/keys use UUID `id`.
- **Pros:** Short, unguessable, URL-safe external URL; database UNIQUE constraint is the hard guarantee against conflicts even under concurrency; retry loop is tiny; no external dependency; decoupled from internal PK and storage keys.
- **Cons:** Retry logic needed for the astronomically rare collision; id is not derivable from content/title.

### Option B: Use UUID as the public identifier
- Expose `videos.id` (uuid v4) in URLs.
- **Pros:** Zero extra column; universally unique; no collision handling.
- **Cons:** 36-character URLs; no separation between internal PK and public handle; harder to shorten later without breaking links.

### Option C: Title-derived slug with numeric suffix
- Slugify title, append `-2`, `-3` on conflict.
- **Pros:** Human-readable/SEO friendly.
- **Cons:** Requires an extra uniqueness query; race conditions; titles change later (phase 04) and URLs would need updating or redirects; can reveal content; user could create confusing handles.

### Option D: UUID/ULID library dependency (e.g., nanoid)
- Add `nanoid` (ESM-only in v5) or `ulid` for id generation.
- **Pros:** Battle-tested generator helpers.
- **Cons:** nanoid v5 is ESM-only and conflicts with CommonJS Nest build; adding a dependency for ~10 lines of `crypto` code is unnecessary; still needs DB retry on collision.

**Recommendation:** **Option A** — a 12-char random base62 `public_id` backed by a UNIQUE index and bounded retry. It gives short stable URLs while the database constraint guarantees uniqueness under concurrency.

**Decision:** A (`public_id` base62 12 chars + UNIQUE constraint + retry on 23505)

---

## TD-08: Video Status Lifecycle and Processing Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The video record is created before the file exists, transitions when the upload completes, and ends in success or failure. The client polls status to know when streaming is available. Failures (corrupt file, unsupported codec, ffmpeg/ffprobe error, storage error) must be visible and must not leave the video stuck in `processing` after retries are exhausted.

**Options:**

### Option A: `draft → processing → ready | error`, BullMQ retries (3 attempts, exponential backoff), error only after final attempt
- On `POST /videos` → `draft`. On complete upload (object verified via `HeadObject`) → `processing` + enqueue job. Worker on success → `ready` (duration, metadata, thumbnail key, `error_message = null`). Worker on failure: rethrow so BullMQ retries (attempts: 3, backoff exponential starting 1s); on the final attempt (`attempt >= attempts`) set status `error` and persist `error_message` before rethrowing. Invalid state transitions throw domain errors (e.g., complete-upload only in `draft`).
- **Pros:** Explicit, observable lifecycle; transient failures recover automatically; permanent failures surface as `error` with reason; worker is idempotent by skipping if already `ready`; matches requirements exactly (`rascunho → processando → pronto/erro`).
- **Cons:** Client must poll `GET /videos/:publicId` for status; requires storing retry attempt/maxAttempts data.

### Option B: `draft → processing → ready | error` with immediate error on first failure (no retry)
- Set `error` on the first exception.
- **Pros:** Simpler; faster error feedback.
- **Cons:** A transient MinIO/network hiccup permanently fails the video; poor robustness for 10GB processing.

### Option C: Separate `uploading` and `uploaded` intermediate states
- `draft → uploading → uploaded → processing → ready | error`.
- **Pros:** More granular visibility of client upload progress.
- **Cons:** Server cannot reliably observe client part uploads; extra states add API surface beyond the phase's requirement; statuses listed by the project are draft/processing/ready/error.

**Recommendation:** **Option A** — four states matching the project vocabulary, automatic retries for transient processing errors, and `error` with message only when retries are exhausted. `error` rows remain inspectable through the API.

**Decision:** A (`draft → processing → ready | error`, 3 attempts with exponential backoff, error persisted after final attempt)

---

## TD-09: Streaming and Download Strategy

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Players need byte-range requests to seek and start playing before the full file downloads. Storage is private, so the API must mediate access or issue signed URLs. The download must return the original file as an attachment.

**Options:**

### Option A: API proxies storage reads with HTTP Range support and Content-Disposition
- `GET /videos/:publicId/stream`: reads optional `Range: bytes=start-end`, forwards `Range` to S3 `GetObjectCommand`, returns `206 Partial Content` with `Content-Range: bytes start-end/size`, `Accept-Ranges: bytes`, `Content-Length`, `Content-Type`, and pipes the S3 body to the Express response. Without `Range` returns `200` with full stream. Invalid/unsatisfiable ranges return `416` with `Content-Range: bytes */size` via domain error filter. `GET /videos/:publicId/download` streams with `Content-Disposition: attachment; filename="..."` and `Content-Type` from stored mime type. Both require the video to be `ready`.
- **Pros:** Private bucket never exposed; authorization enforced per request; seeking works via 206; constant memory (pipes); works identically with MinIO and S3; download uses same storage client; testable with supertest.
- **Cons:** Byte traffic passes through the API (proxy bandwidth). For very large scale, frontend could later use presigned GET redirects, but that is not needed for this phase.

### Option B: Presigned GET URL redirect
- API returns a presigned S3 URL (302) for playback; client fetches storage directly.
- **Pros:** Offloads bandwidth to storage; simple server.
- **Cons:** Presigned URLs have fixed expiry and cannot be revoked; browser/player range behavior depends on storage CORS; download filename headers become storage/CDN responsibility; harder to test end-to-end through the API; local MinIO endpoint host must be browser-reachable.

### Option C: Direct storage streaming from frontend
- Frontend accesses storage with signed GET URLs it signs itself or receives.
- **Pros:** Eliminates API from media path.
- **Cons:** Out of scope (frontend not part of phase); signing credentials/client logic in frontend would be insecure; authorization/visibility rules belong to backend.

**Recommendation:** **Option A** — API-mediated streaming with real `Range`/206 support and a download endpoint with `Content-Disposition`, backed by ranged S3 reads. It keeps the bucket private, enforces status/authorization, and satisfies "streaming sem download completo".

**Decision:** A (API proxies `GetObject` with Range → 206 Partial Content; download via `Content-Disposition: attachment`)

---

## TD-10: Processing Job Contract and Idempotency

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** API and worker exchange jobs through Redis. The message contract, queue name, job parameters and idempotency semantics must be shared between producer and consumer so retries or duplicate completion calls do not corrupt state or process a video twice.

**Options:**

### Option A: Single named job `process-video` on queue `video-processing` with `{ videoId }` data, deterministic `jobId` and skip-if-ready processor
- Queue `video-processing`; job name `process-video`; data `{ videoId: string }` (UUID; worker loads row). Options: `jobId: video-${videoId}`, `attempts: 3`, `backoff: { type: 'exponential', delay: 1000 }`, `removeOnComplete: 100`, `removeOnFail: 100`. Processor loads the video, returns immediately if status is `ready` (idempotent), only transitions `processing` jobs, updates status atomically on completion.
- **Pros:** One queue/job for one use case; deterministic jobId prevents duplicate active jobs per video; retries/backoff centralized in producer options and respected by worker; idempotent processor handles at-least-once delivery; `videoId` payload small and avoids stale metadata.
- **Cons:** Adding future job types reuses same queue or adds new queue (acceptable).

### Option B: Multiple job types/stages (probe, thumbnail) chained
- Separate jobs for metadata and thumbnail generation.
- **Pros:** Independent retries per stage; parallelizable.
- **Cons:** More queues/events/state to coordinate; thumbnail needs metadata (duration) or probe first; overkill for a single worker task that shares one downloaded source file.

### Option C: Event payload contains full metadata and storage keys (fat message)
- Producer sends keys, mime type, title, channel in job.
- **Pros:** Worker avoids initial DB read.
- **Cons:** Stale data if record changes; duplicates state across DB and Redis; larger payload; still needs DB read to update status. Prefer thin message + DB as source of truth.

**Recommendation:** **Option A** — thin `{ videoId }` message, deterministic `jobId`, bounded retries with exponential backoff, and a skip-if-ready idempotent processor. Documented in the plan's `Events/Messages` specification.

**Decision:** A (queue `video-processing`, job `process-video`, payload `{ videoId }`, jobId `video-${videoId}`, 3 attempts exponential backoff 1s, removeOnComplete/Fail 100, idempotent processor)

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | S3-Compatible Object Storage Client Library | @aws-sdk/client-s3 + presigner | A (@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner) |
| TD-02 | Bucket and Object Key Layout | Single private bucket, channel-scoped keys | A (`streamtube-videos`, `videos/{channelId}/{videoId}/source`, `thumbnails/{videoId}.jpg`) |
| TD-03 | Upload Protocol for Files up to 10GB | Presigned multipart upload | A (S3 multipart + presigned UploadPart URLs) |
| TD-04 | Background Job Queue Technology | BullMQ + Redis | A (BullMQ + Redis) |
| TD-05 | Video Worker Execution Model | Separate Compose worker, Nest standalone context | A (`worker` service, `src/worker.ts`) |
| TD-06 | Media Metadata Extraction and Thumbnail Generation | ffmpeg/ffprobe CLI via execFile + temp file | A |
| TD-07 | Unique Video URL Identifier | 12-char base62 `public_id` + UNIQUE + retry | A |
| TD-08 | Video Status Lifecycle and Processing Failure Handling | draft → processing → ready \| error, 3 retries | A |
| TD-09 | Streaming and Download Strategy | API proxy with Range → 206, download attachment | A |
| TD-10 | Processing Job Contract and Idempotency | `{ videoId }` job, deterministic jobId, skip-if-ready | A |
