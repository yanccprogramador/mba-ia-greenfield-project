# phase-03-videos — Progress

**Status:** completed
**SIs:** 9/9 completed

### SI-03.1 — Dependencies, Config Namespaces, and Docker Compose Infrastructure
- **Status:** completed
- **Tests:** env validation integration suite updated (storage/queue env vars; `src/config/env.validation.integration-spec.ts`)
- **Observations:** Docker Hub `minio/minio` is unavailable (pull access denied / 401 on quay.io); used `elestio/minio:latest` (real MinIO with curl healthcheck) in Compose with volume `minio-data` and API/console ports `9000`/`9001`. Redis uses `redis:7-alpine` with `--maxmemory-policy noeviction`. `worker` service shares `Dockerfile.dev` (now installs `ffmpeg`, providing `ffmpeg` and `ffprobe`) and runs `npm run start:worker`. Added `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `bullmq` and `ioredis` (BullMQ v6 requires an explicit `ioredis` install; worker initially failed with "could not load the optional 'ioredis' package"). `MAIL_FROM` in `.env.example` is quoted for shell safety.

### SI-03.2 — Video Entity, Channel Relation, and CreateVideos Migration
- **Status:** completed
- **Tests:** `src/videos/entities/video.entity.integration-spec.ts` (3 tests), `src/database/migrations.integration-spec.ts` (2 tests)
- **Observations:** Added `Video` entity (`bigint` transformer for `size_bytes`, unique `public_id`, indexes on `channel_id`/`status`, FK to channels) with `VideoStatus` enum and `Channel.videos` relation. Generated migration `1797866375082-CreateVideos`. Updated `cleanAllTables` to delete `videos` first and all existing test entity lists to include `Video`. Fixed migration integration test teardown to drop tables/enums sequentially (parallel drops caused PostgreSQL deadlocks and leftover tables).

### SI-03.3 — Storage Module (S3/MinIO Client and Multipart/Range Operations)
- **Status:** completed
- **Tests:** `src/storage/storage.service.spec.ts` (unit, 11 tests), `src/storage/storage.service.integration-spec.ts` (integration against MinIO, 3 tests)
- **Observations:** `StorageService` wraps `CreateMultipartUpload`, presigned `UploadPart` URLs, `CompleteMultipartUpload` (sorted parts), `HeadObject`, `GetObject` with Range, streamed `downloadToFile`, `putObject`, `deleteObject`, `abortMultipartUpload`, and idempotent `ensureBucket` called on module init. Single private bucket + channel-scoped keys per TD-02.

### SI-03.4 — Video Queue Module (BullMQ Producer and Processing Job Contract)
- **Status:** completed
- **Tests:** `src/videos/videos-queue.service.spec.ts` (unit), `src/videos/videos-queue.service.integration-spec.ts` (real Redis, 2 tests)
- **Observations:** Queue `VIDEO_QUEUE_NAME` (default `video-processing`), job `process-video`, payload `{ videoId }`, deterministic `jobId: video-${videoId}`, 3 attempts with exponential backoff 1s, `removeOnComplete/removeOnFail: 100`. Contract constants centralized in `src/videos/videos.constants.ts`. `ioredis` was required explicitly as a dependency for BullMQ v6.

### SI-03.5 — Videos Module: Repository, Draft Creation, Presigned Upload Flow, and Metadata
- **Status:** completed
- **Tests:** `src/videos/videos.service.spec.ts` (unit, 24 tests), `src/videos/videos.service.integration-spec.ts` (real DB/MinIO/Redis, 2 tests), `src/videos/public-id.util.spec.ts` (2 tests), `src/channels/channels.service.spec.ts` (`findByUserId`), `src/common/filters/domain-exception.filter.spec.ts` (custom headers/416)
- **Observations:** `POST /videos` validates mime type (`INVALID_VIDEO_TYPE`), max size 10GB (`VIDEO_TOO_LARGE` 413) and user channel (`CHANNEL_NOT_FOUND`), generates a 12-char base62 `public_id` with retry on PostgreSQL `23505`, starts multipart upload and saves the draft. `upload-urls` validates owner, draft state, initialized upload, deduplicated contiguous part numbers and max 100 URLs per request, then returns presigned URLs. `complete-upload` validates contiguous `1..total_parts` parts, completes the multipart, checks real size via `HeadObject` (deletes oversized object and marks `error` + 413 `VIDEO_TOO_LARGE`), transitions to `processing`, clears `upload_id`, persists and enqueues the job. Metadata/upload/complete are owner-only (`VIDEO_FORBIDDEN` for other channels); metadata returns `null` `thumbnail_url` until ready.

### SI-03.6 — Streaming, Download, and Thumbnail Endpoints
- **Status:** completed
- **Tests:** `src/videos/range.util.spec.ts` (unit), `src/videos/videos.service.spec.ts` (stream/download/thumbnail cases), covered end to end in `test/videos.e2e-spec.ts`
- **Observations:** `GET /videos/:publicId/stream` proxies `GetObject` with optional `Range`, returning `200` with `Accept-Ranges: bytes` or `206 Partial Content` with `Content-Range`; invalid/unsatisfiable ranges return `416 RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */<size>` (custom headers applied by `DomainExceptionFilter`). `download` streams original bytes with sanitized `attachment; filename="..."`. `thumbnail` streams the JPEG object. Non-ready videos return `409 VIDEO_NOT_READY`; all three endpoints require authentication and are readable by any authenticated user.

### SI-03.7 — Video Processor, FFmpeg Media Tools, and Worker Entrypoint
- **Status:** completed
- **Tests:** `src/videos/media-tools.spec.ts` (unit), `src/videos/video-processor.service.spec.ts` (unit), `src/videos/video-processor.service.integration-spec.ts` (real DB/MinIO/ffmpeg, 3 tests), `src/worker/worker.module.spec.ts` (module compilation), `test/fixtures/sample.mp4` (real 64x64 H.264 MP4 generated with ffmpeg)
- **Observations:** `probeVideo`/`generateThumbnail` wrap `ffprobe`/`ffmpeg` via `execFile`; processor downloads source to a temp dir, probes duration/stream metadata, generates JPEG thumbnail, uploads it, persists `ready` fields, truncates `error_message` to 1000 chars only on the final attempt, and always removes temp dirs. Idempotent for non-`processing`/already-`ready` videos. Worker boots via `NestFactory.createApplicationContext(WorkerModule)` in `src/worker.ts`, creates a BullMQ `Worker` with concurrency 1 on bootstrap and closes it on shutdown. Note: `worker.module.spec.ts` compiles the real module (requires running DB/MinIO/Redis), matching the existing module-spec pattern in the repo.

### SI-03.8 — End-to-End Video Flow Tests
- **Status:** completed
- **Tests:** `test/videos.e2e-spec.ts` (5 e2e tests: auth/validation, full upload → real worker → ready → stream 200/206/416 → download → thumbnail, non-ready 409, unique URLs, corrupt upload → error)
- **Observations:** E2E suite polls the worker while respecting the auth rate limiter (clears throttler storage on 429 during polling). `npm run test:e2e` previously ran suites in parallel despite docs requiring sequential execution, causing shared-table cleanup races; script now runs `jest --config ./test/jest-e2e.json --runInBand`.

### SI-03.9 — OpenAPI Export and Documentation Update
- **Status:** completed
- **Tests:** `src/openapi-export.integration-spec.ts` (extended with `/videos` paths, summaries, bearer security and `ApiErrorEnvelope` error assertions), `test/swagger.e2e-spec.ts` (asserts `/videos` paths in served docs)
- **Observations:** Regenerated `openapi.json` via `npm run build` + `npm run openapi:export`; replaced `@ApiProduces` on stream/download/thumbnail so success responses keep binary `video/*`/`image/jpeg` content while error responses are documented as `application/json` referencing `ApiErrorEnvelope`. Updated root `CLAUDE.md` (Message Queue now Redis + BullMQ, new Videos Module section, endpoints, upload protocol, status lifecycle, storage layout, queue contract, worker, Compose services) and `nestjs-project/CLAUDE.md` (services `worker`/`mailpit`/`minio`/`redis`, worker/openapi/migration commands, Videos module conventions). Added ESLint overrides relaxing unsafe-* rules only for test files (existing test files already failed these strict rules); fixed production lint issues in `channels.service.ts` (`QueryFailedError` details typing) and `create-test-data-source.ts` (entity constructor type).
