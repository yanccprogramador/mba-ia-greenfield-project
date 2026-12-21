---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-21T12:00:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-21T12:05:00-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-21T12:10:00-03:00"
  docs/phases/phase-03-videos/validation.md: "2026-12-21T12:10:00-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-21T12:15:00-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-21T12:05:00-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend video ingestion pipeline: video drafts owned by a channel with a unique public URL id, direct-to-MinIO presigned multipart upload for files up to 10GB, asynchronous FFmpeg processing through a Redis/BullMQ queue and a dedicated worker (duration/metadata extraction + automatic thumbnail), polling of processing status, HTTP Range streaming (206 Partial Content) and file download. All new infrastructure (MinIO, Redis, worker) runs via Docker Compose and is exercised by unit, integration and e2e tests.

---

## Step Implementations

### SI-03.1 — Dependencies, Config Namespaces, and Docker Compose Infrastructure

**Description:** Add the Phase 03 production dependencies (AWS SDK v3 S3 client + presigner, BullMQ), create `storage` and `queue` configuration namespaces following `registerAs`, extend the Joi env schema and `.env.example`, add MinIO, Redis and the worker service to Docker Compose, and install FFmpeg in the dev image. All connections use Compose service names (`minio`, `redis`, `db`).

**Technical actions:**

- Install in `nestjs-project`: `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `bullmq` (TD-01, TD-04). `ioredis` arrives transitively with BullMQ; do not add `@nestjs/bullmq` (native `Queue`/`Worker` classes are used directly).
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading: `STORAGE_ENDPOINT` (default `http://minio:9000`), `STORAGE_REGION` (default `us-east-1`), `STORAGE_ACCESS_KEY` (required), `STORAGE_SECRET_KEY` (required), `STORAGE_BUCKET` (default `streamtube-videos`), `STORAGE_PRESIGN_EXPIRATION_SECONDS` (number, default 900), `STORAGE_PART_SIZE_BYTES` (number, default 104857600 — 100MB), `VIDEO_MAX_SIZE_BYTES` (number, default 10737418240 — 10GB).
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading: `REDIS_HOST` (default `redis`), `REDIS_PORT` (number, default 6379), `VIDEO_QUEUE_NAME` (default `video-processing`).
- Update `src/config/env.validation.ts` with every new variable (`STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY` required; others typed with defaults). Update `.env.example` with Compose-ready values (`STORAGE_ENDPOINT=http://minio:9000`, `REDIS_HOST=redis`, etc.) and fix `MAIL_FROM` quoting so Docker Compose can parse it (`MAIL_FROM="StreamTube <noreply@streamtube.com>"`).
- Update `src/app.module.ts` to load `storageConfig` and `queueConfig` in `ConfigModule.forRoot({ load: [...] })`.
- Update `Dockerfile.dev` to install `ffmpeg` (provides `ffmpeg` and `ffprobe`) alongside `procps`/`curl`.
- Update `compose.yaml`:
  - `minio` — `minio/minio`, `command: server /data --console-address ":9001"`, ports `9000:9000` and `9001:9001`, `MINIO_ROOT_USER=streamtube`, `MINIO_ROOT_PASSWORD=streamtube123`, named volume `minio-data:/data`, healthcheck hitting `http://localhost:9000/minio/health/live`.
  - `redis` — `redis:7-alpine`, command with `--maxmemory-policy noeviction`, port `6379:6379`, healthcheck `redis-cli ping`.
  - `worker` — same build/volume as `nestjs-api`, `command: npm run start:worker`, depends_on `db` (healthy), `redis` (healthy), `minio` (healthy).
  - `nestjs-api` depends_on `minio` and `redis` (healthy) in addition to `db` and `mailpit`.
  - Add `volumes: minio-data`.
- Add npm script `start:worker` in `package.json`: `ts-node -r tsconfig-paths/register src/worker.ts` (the worker entrypoint file is created in SI-03.7; script can be added now).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | New storage/queue variables validate with defaults; missing `STORAGE_ACCESS_KEY`/`STORAGE_SECRET_KEY` rejected; numeric env values coerced |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose config` renders MinIO, Redis, worker and the updated API dependencies without errors (`nestjs-project/compose.yaml`).
- `docker compose up -d` starts `db`, `mailpit`, `minio`, `redis`, `nestjs-api` and `worker`; MinIO health endpoint responds and Redis `PING` returns `PONG` (exercises TD-04, TD-05, TD-02 infra).
- `docker compose exec nestjs-api ffmpeg -version` and `ffprobe -version` succeed (TD-06).
- Existing env validation tests still pass, plus the new variable cases (`STORAGE_*`, `REDIS_*`).
- No new `localhost` host appears in `.env.example` or config defaults (`minio`, `redis`, `db` are used).

---

### SI-03.2 — Video Entity, Channel Relation, and CreateVideos Migration

**Description:** Create the `videos` table entity owned by `Channel`, with unique `public_id`, storage keys, lifecycle status, media metadata, upload id and error message. Define the inverse relation on `Channel`, generate the migration with the TypeORM CLI, and update test infrastructure/migration tests (including a pre-existing enum cleanup flake).

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with columns: `id` uuid PK generated; `public_id` varchar(12) unique not null; `channel_id` uuid FK → channels.id not null; `title` varchar(255) not null; `description` text nullable; `status` Postgres enum (`draft`, `processing`, `ready`, `error`) default `draft` not null (`VideoStatus` enum exported from `src/videos/videos.constants.ts`); `storage_key` varchar(512) not null; `thumbnail_key` varchar(512) nullable; `upload_id` varchar(255) nullable; `mime_type` varchar(127) not null; `size_bytes` bigint not null with a transformer to JS number; `duration_seconds` double precision nullable; `width` integer nullable; `height` integer nullable; `metadata` jsonb nullable; `error_message` text nullable; `created_at` / `updated_at` timestamps. `@ManyToOne(() => Channel, (channel) => channel.videos, { nullable: false })` + `@JoinColumn({ name: 'channel_id' })`.
- Add `@OneToMany(() => Video, (video) => video.channel) videos: Video[]` to `Channel`.
- Add `Video` to the entity arrays of all existing test suites that call `createTestDataSource` / `TypeOrmModule.forFeature` (channel/user/auth/video tests) and update `cleanAllTables` in `src/test/create-test-data-source.ts` to delete `videos` before `channels` (also add `DELETE FROM "videos"` first in order).
- Generate migration via `docker compose exec nestjs-api npm run migration:generate -- src/database/migrations/CreateVideos`; review SQL (enum creation, unique `public_id`, FK, indexes). Add index on `channel_id` and `status` in the entity/migration.
- Update `src/database/migrations.integration-spec.ts`: include `Video` and the new migration class explicitly; drop the leftover PostgreSQL enum types (`DROP TYPE IF EXISTS "public"."verification_tokens_type_enum" CASCADE`, `DROP TYPE IF EXISTS "public"."videos_status_enum" CASCADE`) and `videos` table in `beforeAll`; update expected table list/count to include `videos`; keep re-apply in `afterAll`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Persists video with channel FK, defaults `status='draft'`, rejects duplicate `public_id`, enforces NOT NULL/FK, bigint `size_bytes` round-trips as number, nullable fields default null |
| `src/database/migrations.integration-spec.ts` | Integration | Applies all 3 migrations creating 5 tables including `videos`; undoes the last migration (`CreateVideos`) removing `videos`; restores schema afterwards |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with `public_id` UNIQUE, `channel_id` FK, status enum default `draft`, and `size_bytes` bigint.
- Inserting two videos with the same `public_id` fails with unique violation; inserting a video with an unknown `channel_id` fails FK violation.
- Migration integration test passes repeatedly on a database that already ran migrations (enum cleanup works).
- All pre-existing unit/integration suites still pass after adding the relation (`--runInBand`).

---

### SI-03.3 — Storage Module (S3/MinIO Client and Multipart/Range Operations)

**Description:** Implement the shared `StorageModule`/`StorageService` wrapping AWS SDK v3 against S3-compatible MinIO: bucket bootstrap, multipart upload initiation, presigned part URLs, completion, object head/stream/range read, byte upload, temp-file download, and delete. The service is reused by both API and worker.

**Technical actions:**

- Create `src/storage/storage.constants.ts` with injection token `STORAGE_CLIENT` and key-builder helpers `videoSourceKey(channelId, videoId)` → `videos/${channelId}/${videoId}/source`, `videoThumbnailKey(videoId)` → `thumbnails/${videoId}.jpg` (TD-02).
- Create `src/storage/storage.service.ts` — injects `STORAGE_CLIENT` (S3Client) and `storageConfig`:
  - `onModuleInit()` → `ensureBucket()` (`HeadBucketCommand`, on NotFound `CreateBucketCommand`; rethrow other errors).
  - `createMultipartUpload(key, contentType): Promise<string>` (`CreateMultipartUploadCommand` → `UploadId`).
  - `getPresignedPartUrl(key, uploadId, partNumber): Promise<string>` (`UploadPartCommand` + `getSignedUrl` with configured expiry).
  - `completeMultipartUpload(key, uploadId, parts: { partNumber: number; etag: string }[]): Promise<void>` (sorts parts by `partNumber`, maps `{ ETag, PartNumber }`).
  - `abortMultipartUpload(key, uploadId): Promise<void>`.
  - `headObject(key): Promise<{ contentLength: number; contentType?: string; etag?: string }>`.
  - `getObject(key, range?: string): Promise<{ body: Readable; contentLength?: number; contentRange?: string; contentType?: string; etag?: string }>` (`GetObjectCommand` with optional `Range`).
  - `putObject(key, body: Buffer, contentType): Promise<void>`.
  - `deleteObject(key): Promise<void>`.
  - `downloadToFile(key, destinationPath): Promise<void>` using `stream/promises.pipeline(readable, createWriteStream(destinationPath))` (constant memory for 10GB).
- Create `src/storage/storage.module.ts` — registers `STORAGE_CLIENT` via `useFactory` with `storageConfig` (`new S3Client({ region, endpoint, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })`), provides/exports `StorageService`, imports `ConfigModule`.
- Create `src/storage/storage.service.spec.ts` (unit with mocked S3 client/config) and `src/storage/storage.service.integration-spec.ts` (real MinIO via `StorageModule` in a Nest testing module; bucket cleanup before/after).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | Key builders, sorted complete-multipart parts, range forwarded to `GetObjectCommand`, HeadBucket NotFound triggers CreateBucket while other errors rethrow |
| `src/storage/storage.service.integration-spec.ts` | Integration (real MinIO) | Bucket ensured; multipart create → presigned UploadPart HTTP PUT → complete → HeadObject size/content type; ranged GetObject returns partial body/ContentRange; PutObject thumbnail readable; downloadToFile writes identical bytes; DeleteObject removes key |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Presigned part URL uploads a part via plain HTTP `PUT` directly to MinIO and `completeMultipartUpload` assembles an object whose `HeadObject` size equals uploaded bytes.
- `getObject` with `Range: bytes=0-3` returns exactly 4 bytes and a `ContentRange` header (`TD-09`).
- `downloadToFile` writes the object to disk using streaming (no full buffer in memory) and rejects on missing key.
- `ensureBucket` is idempotent (running it twice succeeds).

---

### SI-03.4 — Video Queue Module (BullMQ Producer and Processing Job Contract)

**Description:** Implement the BullMQ producer service and shared job contract for video processing on Redis, following TD-04, TD-10 and the Events/Messages specification.

**Technical actions:**

- Create `src/videos/videos.constants.ts` (extend if created in SI-03.2) with: `VIDEO_PROCESSING_JOB = 'process-video'`, default queue name fallback, `VIDEO_PROCESSING_ATTEMPTS = 3`, `VIDEO_PROCESSING_BACKOFF_MS = 1000`, `VIDEO_PROCESSING_REMOVE_ON_COMPLETE = 100`, `VIDEO_PROCESSING_REMOVE_ON_FAIL = 100`, `VideoProcessingJobData` interface `{ videoId: string }`.
- Create `src/videos/videos-queue.service.ts` — `@Injectable()` implements `OnModuleDestroy`; constructs a BullMQ `Queue<VideoProcessingJobData>` with `queueConfig.videoQueueName` and `{ host: queueConfig.redisHost, port: queueConfig.redisPort }`; method `enqueueVideoProcessing(videoId: string): Promise<void>` calling `queue.add(VIDEO_PROCESSING_JOB, { videoId }, { jobId: \`video-${videoId}\`, attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: 100, removeOnFail: 100 })`; `onModuleDestroy()` closes the queue.
- Register `VideosQueueService` in `VideosModule` (created in SI-03.5) and export it for tests.
- Add `src/videos/videos-queue.service.spec.ts` (unit, mock bullmq Queue) and `src/videos/videos-queue.service.integration-spec.ts` (real Redis with a unique test queue name; verifies add options, `jobId` dedup, worker receives payload, cleanup with `obliterate`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos-queue.service.spec.ts` | Unit | Adds job on `video-processing` with payload `{ videoId }`, deterministic jobId, attempts 3, exponential backoff 1000, remove policies; closes queue on destroy |
| `src/videos/videos-queue.service.integration-spec.ts` | Integration (real Redis) | Job persisted in Redis with expected data/options; duplicate `enqueueVideoProcessing` with same videoId does not create a second job; BullMQ Worker consumes job and receives `{ videoId }`; `onModuleDestroy` closes cleanly |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Enqueueing a video adds exactly one job named `process-video` with the processing options from TD-10.
- Enqueueing the same video twice while the job exists does not duplicate it (`jobId` dedup).
- Redis is the real Compose `redis` service in integration tests (no in-memory mock).
- Queue closes without leaving open handles that hang Jest.

---

### SI-03.5 — Videos Module: Repository, Draft Creation, Presigned Upload Flow, and Metadata

**Description:** Implement the videos domain: constants/util for unique public URLs, DTOs, domain exceptions, `VideosRepository`, `VideosService` (draft pre-registration, ownership, presigned part URLs, multipart completion → `processing` + enqueue), and the non-streaming HTTP endpoints. Implements TD-02, TD-03, TD-07, TD-08 and the API contracts below.

**Technical actions:**

- Add a `ChannelsService.findByUserId(userId: string): Promise<Channel | null>` (using its injected repository; add `@InjectRepository(Channel)` to `ChannelsService` alongside `DataSource`, or inject repository via module already exports `TypeOrmModule`). Update `ChannelsService` tests accordingly.
- Create `src/videos/public-id.util.ts` — `generatePublicId(): string` producing 12 URL-safe base62 characters via `crypto.randomBytes` (rejection-free mapping or slice of base64url with charset normalization; ensure exactly 12 chars from `[A-Za-z0-9]`). Unit tests.
- Create `src/videos/videos.constants.ts` if not already: `VideoStatus` enum (`draft`, `processing`, `ready`, `error`), processing constants, `MAX_PART_NUMBER = 10000`, `MAX_PART_URLS_PER_REQUEST = 100`.
- Create DTOs in `src/videos/dto/`: `create-video.dto.ts` (`title` string 1..255; `filename` string 1..255; `mime_type` string 1..127; `size_bytes` int > 0), `request-upload-urls.dto.ts` (`part_numbers`: int array, non-empty, each 1..10000, max 100 items), `complete-upload.dto.ts` (`parts`: non-empty array of nested `UploadPartDto { part_number int 1..10000; etag string non-empty }`), with `class-validator` + `@ApiProperty` where helpful.
- Add domain exceptions to `src/common/exceptions/domain.exception.ts` (and optional `headers` map on `DomainException` for 416 `Content-Range`):
  - `ChannelNotFoundException` 404 `CHANNEL_NOT_FOUND`
  - `VideoNotFoundException` 404 `VIDEO_NOT_FOUND`
  - `VideoForbiddenException` 403 `VIDEO_FORBIDDEN`
  - `VideoInvalidStateException` 409 `VIDEO_INVALID_STATE`
  - `VideoNotReadyException` 409 `VIDEO_NOT_READY`
  - `InvalidVideoTypeException` 400 `INVALID_VIDEO_TYPE`
  - `InvalidUploadPartsException` 400 `INVALID_UPLOAD_PARTS`
  - `VideoTooLargeException` 413 `VIDEO_TOO_LARGE`
  - `UploadNotInitializedException` 409 `VIDEO_UPLOAD_NOT_INITIALIZED`
  - `RangeNotSatisfiableException` 416 `RANGE_NOT_SATISFIABLE` (with `Content-Range: bytes */<size>` header)
- Update `src/common/filters/domain-exception.filter.ts` to apply `exception.headers` if present. Update/extend its unit spec.
- Create `src/videos/videos.repository.ts` — wraps `Repository<Video>` with methods: `create(data)`, `save(video)`, `findByPublicId(publicId)`, `findById(id)`, `updateStatus(...)`, `existsByPublicId(publicId)`, respecting repository pattern.
- Create `src/videos/videos.service.ts` — injects `VideosRepository`, `ChannelsService`, `StorageService`, `VideosQueueService`, `storageConfig`:
  - `createDraft(userId, dto)` — resolve channel (`ChannelNotFoundException`); validate `mime_type` starts with `video/` (`InvalidVideoTypeException`) and `size_bytes <= VIDEO_MAX_SIZE_BYTES` (`VideoTooLargeException`); compute `storageKey` from `videoId` (generate uuid up front via `crypto.randomUUID()` or save first then key — key needs video id/channel id, use `randomUUID()` as entity id assigned explicitly so key is available before `CreateMultipartUpload`); generate `public_id` with bounded retry on unique violation (`23505` on `public_id`, max 5 attempts); call `storageService.createMultipartUpload(storageKey, mime_type)`; persist row `status: draft`, `upload_id`; return draft response with upload info (`upload_id`, `part_size_bytes`, `total_parts = ceil(size_bytes / partSize)`, `expires_in_seconds`).
  - `requestUploadUrls(userId, publicId, partNumbers)` — find by `public_id` (`VideoNotFoundException`), assert channel owner (`VideoForbiddenException`), assert `status === draft` and `upload_id` present (`VideoInvalidStateException` / `UploadNotInitializedException`), assert part numbers unique/within `1..total_parts` (`InvalidUploadPartsException`), map to presigned URLs.
  - `completeUpload(userId, publicId, parts)` — ownership/state checks (`draft`, upload_id present); sort parts; validate contiguous 1..N where `N = total_parts` (or at minimum unique + consecutive from 1 and equals total_parts) → `InvalidUploadPartsException`; `storageService.completeMultipartUpload`; `headObject` to verify object exists and get actual `ContentLength`; if actual > max → `deleteObject`, mark status `error` with message, throw `VideoTooLargeException`; otherwise transition video to `processing` (clear `upload_id`? Keep upload_id null after completion; update size_bytes to actual), save, then enqueue processing job (`enqueueVideoProcessing(video.id)`); return `{ id, public_id, status: 'processing', url }`. If enqueue fails, still propagate error; record? (document state remains processing; acceptable).
  - `findByPublicIdForOwner(userId, publicId)` — returns video metadata; 404 if absent, 403 if not owner.
  - Helper `assertOwner(userId, video)` resolving channel via `ChannelsService.findByUserId`.
  - Response mapper `toVideoResponse(video)` including `id`, `public_id`, `title`, `description`, `status`, `url: /videos/${public_id}`, `stream_url`, `download_url`, `thumbnail_url`, `mime_type`, `size_bytes`, `duration_seconds`, `width`, `height`, `metadata`, `error_message`, `created_at`, `updated_at`.
- Create `src/videos/videos.controller.ts` with OpenAPI annotations for `POST /videos`, `POST /videos/:publicId/upload-urls`, `POST /videos/:publicId/complete-upload` (@HttpCode 202), `GET /videos/:publicId` (plus streaming endpoints implemented in SI-03.6 in same controller or added later). All protected (`@ApiBearerAuth('access-token')`, `@CurrentUser()`); controller delegates to service only.
- Create `src/videos/videos.module.ts` — imports `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`; controllers `[VideosController]`; providers `[VideosService, VideosRepository, VideosQueueService]`; exports `[VideosService, VideosRepository, VideosQueueService]` as needed. Register `VideosModule` in `AppModule`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/public-id.util.spec.ts` | Unit | Length 12, only `[A-Za-z0-9]`, different calls produce different ids (statistical sanity) |
| `src/videos/videos.service.spec.ts` | Unit | Draft creation validations (type, size), ownership 403, not found 404, invalid state 409, parts validation, complete transitions to processing + enqueues, retry on public_id collision |
| `src/common/filters/domain-exception.filter.spec.ts` | Unit | Existing mappings plus custom headers (416 Content-Range) applied |
| `src/videos/videos.service.integration-spec.ts` | Integration (real DB + MinIO + Redis) | Creates draft row with unique public_id and multipart upload id; presigned part URLs upload real bytes; complete persists `processing`, updates size, enqueues one job; duplicate public_id retry; owner isolation; get metadata |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos` persists a `draft` row tied to the authenticated user's channel, returns unique `public_id` and a `url`, and starts an S3 multipart upload; a >10GB `size_bytes` returns 413 `VIDEO_TOO_LARGE`; non-`video/*` mime returns 400 `INVALID_VIDEO_TYPE`.
- Two drafts never share a `public_id` (DB unique + retry).
- Presigned part upload goes directly to MinIO; `complete-upload` returns 202 with status `processing` and enqueues `{ videoId }` on `video-processing`.
- Complete-upload in non-draft state returns 409 `VIDEO_INVALID_STATE`; non-owner returns 403 `VIDEO_FORBIDDEN`.
- `GET /videos/:publicId` returns metadata/status for the owner and 404/403 otherwise.

---

### SI-03.6 — Streaming, Download, and Thumbnail Endpoints

**Description:** Implement the read endpoints backed by ranged storage reads: video streaming with HTTP `Range`/`206 Partial Content`, download with `Content-Disposition: attachment`, and thumbnail serving. Implements TD-09 and the API contracts.

**Technical actions:**

- Create `src/videos/range.util.ts` — `parseRangeHeader(header: string | undefined, sizeBytes: number): { start: number; end: number } | null` supporting `bytes=start-end`, `bytes=start-`, `bytes=-suffix`; returns `null` when header absent; throws `RangeNotSatisfiableException(sizeBytes)` for malformed/out-of-bounds/zero-size ranges; clamps `end` to `size - 1`; unit tests.
- Implement in `VideosService`:
  - `getStream(userId, publicId, rangeHeader)` — find video (`VideoNotFoundException`), require `status === ready` (`VideoNotReadyException`), compute range via `parseRangeHeader(rangeHeader, video.size_bytes)`, call `storageService.getObject(video.storage_key, range ? \`bytes=${start}-${end}\` : undefined)`; return `{ stream, contentType: video.mime_type, sizeBytes: video.size_bytes, range: { start, end } | null, contentLength, contentRange, etag }`.
  - `getDownload(userId, publicId)` — require ready; return storage read stream full object plus `mime_type`, sanitized original filename derived from title (or `filename`? title sanitized + extension guessed from mime type e.g. `.mp4`; use `video.title` sanitized to safe characters + extension from mime map, fallback `video.mp4`).
  - `getThumbnail(userId, publicId)` — require ready and `thumbnail_key` present (`VideoNotReadyException` if missing), `storageService.getObject(thumbnail_key)` returning `image/jpeg` stream.
- Add controller routes (same `VideosController`): `GET /videos/:publicId/stream`, `GET /videos/:publicId/download`, `GET /videos/:publicId/thumbnail`. Use `@Res({ passthrough: true })` response for `stream`/`download` to set status/headers, then return/pipeline the stream? Prefer `@Res()` and `stream.pipe(response)`? To stay thin, controller can set status/headers from service result and `stream.pipe(res)`. For 206 set status 206, `Content-Range: bytes ${start}-${end}/${size}`, `Content-Length`, `Accept-Ranges: bytes`, `Content-Type`; for 200 set `Content-Length`, `Accept-Ranges: bytes`, `Content-Type`. Download sets `Content-Disposition: attachment; filename="..."`, `Content-Type`, `Content-Length`. Thumbnail sets `Content-Type: image/jpeg`, `Content-Length`, pipes. On stream errors emitted, destroy response (log). Keep controller thin (no business logic). OpenAPI annotations for every route (`@ApiResponse` 200/206/401/403/404/409/416 as applicable, `ApiErrorEnvelope` for errors, binary content for success). Ensure `GET` routes protected (authenticated any user) per Authorization Matrix; document `@ApiResponse` 401 etc.
- Add unit tests for range util and service streaming branches; add `VideosService` unit coverage for `getStream`/`getDownload`/`getThumbnail`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/range.util.spec.ts` | Unit | Absent header → null; `bytes=0-3`; open-ended `bytes=5-`; suffix `bytes=-4`; clamp end beyond size; malformed/out-of-range/zero-size throws `RangeNotSatisfiableException` with `Content-Range: bytes */<size>` |
| `src/videos/videos.service.spec.ts` | Unit | `getStream` returns range info + passes Range to storage; 409 when not ready; `getDownload` builds attachment filename; `getThumbnail` requires thumbnail key and returns jpeg |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- `GET /videos/:publicId/stream` without Range returns 200 with `Accept-Ranges: bytes`, `Content-Type: video/*`, `Content-Length` equal to size, full body; with `Range: bytes=0-3` returns 206 with `Content-Range: bytes 0-3/<size>`, `Content-Length: 4`, exactly 4 bytes (TD-09).
- Invalid range returns 416 `RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */<size>` envelope `{ statusCode, error, message }`.
- `GET /videos/:publicId/download` returns 200 with `Content-Disposition: attachment; filename="..."` and full file bytes.
- Stream/download/thumbnail on a `draft` or `processing` video returns 409 `VIDEO_NOT_READY`; unknown `publicId` returns 404 `VIDEO_NOT_FOUND`; unauthenticated returns 401.

---

### SI-03.7 — Video Processor, FFmpeg Media Tools, and Worker Entrypoint

**Description:** Implement the background processing pipeline consumed by the worker: streamed download from storage to a temp file, ffprobe metadata extraction (duration, width, height, codec, bitrate, fps), thumbnail generation via ffmpeg, upload thumbnail, DB status updates to `ready`/`error`, retry-aware failure handling, idempotency, cleanup; plus the standalone NestJS worker entrypoint and Compose worker script. Implements TD-05, TD-06, TD-08, TD-10.

**Technical actions:**

- Create `src/videos/media-tools.ts` — promisified `execFile` wrappers:
  - `probeVideo(filePath): Promise<{ durationSeconds: number | null; width: number | null; height: number | null; metadata: Record<string, unknown> }>` runs `ffprobe -v error -print_format json -show_format -show_streams <file>`; parses JSON; picks first video stream (`codec_type === 'video'`) for width/height/codec/fps; duration from `format.duration` (fallback video stream duration) parsed float; metadata includes `format_name`, `bit_rate`, `codec_name`, `r_frame_rate`, `nb_streams`, audio presence; throws descriptive error on nonzero exit/invalid JSON.
  - `generateThumbnail(filePath, outputPath, durationSeconds): Promise<void>` runs `ffmpeg -y -v error -ss <min(1, duration*0.1)> -i <file> -frames:v 1 -vf scale='min(640,iw)':-2 -q:v 2 <outputPath>` (for duration null/0 use `-ss 0`); throws on failure.
- Create `src/videos/video-processor.service.ts` — injects `VideosRepository`, `StorageService`; `processVideo(videoId: string, context: { attempt: number; maxAttempts: number }): Promise<void>`:
  1. Load video by id; if missing log warning and return (job for deleted video is a no-op).
  2. Idempotency: if `status === 'ready'` return immediately; if `status !== 'processing'` log and return (stale/duplicate job).
  3. Create temp dir `mkdtemp(join(tmpdir(), 'streamtube-'))`; download source via `storageService.downloadToFile(storage_key, sourcePath)`; probe metadata; generate thumbnail at `thumbPath`; upload thumbnail via `putObject(thumbnailKey, buffer, 'image/jpeg')`.
  4. Update video: `status: ready`, `thumbnail_key`, `duration_seconds`, `width`, `height`, `metadata`, `error_message: null`; save.
  5. On any error: if `context.attempt >= context.maxAttempts`, update video `status: error`, `error_message` (truncate to 1000 chars), save; log error; rethrow so BullMQ marks attempt failed (on final attempt job fails). Before final attempt, rethrow without changing status (stays `processing` for retry). Always remove temp dir recursively in `finally`.
- Create `src/videos/video-processing.worker.ts` — `@Injectable()` implements `OnApplicationBootstrap`, `OnApplicationShutdown`; injects `VideoProcessorService`, `queueConfig`, `StorageService` (to ensure bucket); on bootstrap creates `new Worker<VideoProcessingJobData>(queueConfig.videoQueueName, async (job) => processor.processVideo(job.data.videoId, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1 }), { connection: { host, port }, concurrency: 1 })`; attaches `error` and `failed` logging listeners; `onApplicationShutdown()` awaits `worker.close()`.
- Create `src/worker/worker.module.ts` — imports `ConfigModule.forRoot({ isGlobal: true, load: [databaseConfig, storageConfig, queueConfig], validationSchema: envValidationSchema ... })`, `TypeOrmModule.forRootAsync` (same config as AppModule), `TypeOrmModule.forFeature([Video])`, `StorageModule`; providers `[VideosRepository, VideoProcessorService, VideoProcessingWorker]` (no HTTP controller).
- Create `src/worker.ts` — `NestFactory.createApplicationContext(WorkerModule)`; logs boot; registers SIGTERM/SIGINT to `app.close()` and exit; keeps process alive. Add `start:worker` script (if not already from SI-03.1).
- Create `test/fixtures/sample.mp4` — a small real MP4 (e.g., 1–2s, 64x64, generated with ffmpeg during development and committed) used by integration/e2e tests.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/media-tools.spec.ts` | Unit | (mock execFile) ffprobe JSON parsing (duration/width/height/video stream selection, missing duration), ffmpeg thumbnail args computed with safe seek, errors propagate |
| `src/videos/video-processor.service.spec.ts` | Unit | Missing video no-op; already ready no-op; non-processing no-op; success updates ready fields; failure below max attempts rethrows without error status; failure at final attempt sets error + truncated message; temp dir cleanup |
| `src/videos/video-processor.service.integration-spec.ts` | Integration (real DB + MinIO + real ffmpeg/ffprobe) | Processing fixture video produces `ready` with duration ≈1s, width/height, metadata and thumbnail object in MinIO (JPEG magic bytes); corrupt/missing object at final attempt sets `error` + `error_message`; already-ready skip leaves data untouched |
| `src/worker/worker.module.spec.ts` | Unit/Module | WorkerModule compiles with TypeORM/Config/Storage and exposes processor/worker providers (no HTTP server) |

**Dependencies:** SI-03.3, SI-03.5 (repository/entity); SI-03.4 shared contract

**Acceptance criteria:**

- Worker process boots with `npm run start:worker` inside the `worker` container, connects to Redis/db/MinIO and consumes the queue.
- A completed upload is processed automatically without API involvement: video moves `processing → ready`, `duration_seconds`, `width`, `height`, `metadata` are persisted, and `thumbnail_key` points to an existing JPEG object in MinIO (TD-06, TD-08).
- A corrupt/unreadable uploaded file ends in `status: error` with non-empty `error_message` after the final attempt (not stuck in `processing`).
- Duplicate delivery of a job for an already `ready` video does not reprocess or corrupt it (TD-10).
- Temp files/directories are removed after both success and failure.

---

### SI-03.8 — End-to-End Video Flow Tests

**Description:** Exercise the full HTTP + storage + queue + worker pipeline end to end via supertest against the real Nest app and real Compose infrastructure. Verifies every Phase 03 deliverable from the outside, including the running worker container.

**Technical actions:**

- Create `test/videos.e2e-spec.ts` using `AppModule`, global `ValidationPipe` and exception filters like `auth.e2e-spec.ts`; register/confirm/login helper (reuse pattern from auth e2e: spy `MailService.sendConfirmationEmail` to capture token or register and fetch via `AuthService`).
- Flow tests:
  - Unauthenticated `POST /videos` → 401; validation errors → 400 `VALIDATION_ERROR`; oversized `size_bytes` (`10GB + 1`) → 413 `VIDEO_TOO_LARGE`; non-video mime → 400 `INVALID_VIDEO_TYPE`.
  - Create draft returns 201 `{ id, public_id, status: 'draft', url, upload: { upload_id, part_size_bytes, total_parts } }`; DB row exists with `channel_id` = user's channel, `status='draft'`.
  - Request presigned URLs (bounds/duplicate validation 400 `INVALID_UPLOAD_PARTS`; non-owner 403 `VIDEO_FORBIDDEN`); upload fixture `test/fixtures/sample.mp4` bytes to MinIO via HTTP `PUT` to presigned URL; collect `ETag`; complete-upload returns 202 `status: 'processing'`; completing again returns 409 `VIDEO_INVALID_STATE`.
  - Poll `GET /videos/:publicId` (owner) until `status === 'ready'` (timeout ~20s) — the real `worker` container consumes the job; assert `duration_seconds > 0`, `width`/`height` set, `metadata` non-null, `thumbnail_url` set.
  - Unique URLs: creating two drafts yields different `public_id` values; fetching each resolves its own video.
  - Streaming: `GET /videos/:publicId/stream` (any authenticated user) returns 200 with `Accept-Ranges: bytes`, full bytes; with `Range: bytes=0-3` returns 206, `Content-Range: bytes 0-3/<size>`, length 4, body equals first 4 bytes; invalid range returns 416 `RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */<size>`; non-ready video returns 409 `VIDEO_NOT_READY`; unknown id 404.
  - Download: returns 200, `Content-Disposition: attachment; filename="..."`, body equals uploaded fixture.
  - Thumbnail: `GET /videos/:publicId/thumbnail` returns 200 `image/jpeg` (starts with JPEG SOI `FF D8`).
  - Authorization: non-owner cannot request upload URLs / complete upload / read metadata (403/404 as specified); another authenticated user can stream/download ready video.
  - Failure path: upload corrupt bytes, complete, poll until `status === 'error'` (wait ~10s for 3 attempts exponential 1s+2s) and assert `error_message` non-empty; streaming error video returns 409 `VIDEO_NOT_READY`.
- Update `src/test/create-test-data-source.ts` `cleanAllTables` to clear `videos` first (already in SI-03.2) and ensure queue jobs don't leak between e2e suites (use unique users/video rows; clean DB before each). Ensure test closes app and Redis queue cleanly (no hanging handles).
- Update `src/openapi-export.integration-spec.ts` / `test/swagger.e2e-spec.ts` to assert `/videos` paths are documented (or add assertions in SI-03.9).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Full upload → worker processing → ready flow, unique URLs, streaming 200/206/416, download, thumbnail, authorization, validation errors, failure → error lifecycle |

**Dependencies:** SI-03.5, SI-03.6, SI-03.7

**Acceptance criteria:**

- `docker compose exec nestjs-api npm run test:e2e` passes including `videos.e2e-spec.ts` against real Postgres, MinIO, Redis and the running `worker` container.
- Uploading a real video via presigned multipart yields a `ready` video with duration, metadata and thumbnail without the API receiving the file bytes.
- Streaming returns 206 for byte ranges and download returns the exact uploaded bytes with attachment header.
- A corrupt upload transitions to `error` with `error_message` (no infinite `processing`).

---

### SI-03.9 — OpenAPI Export and Documentation Update

**Description:** Finalize the public API contract (regenerate `openapi.json` and Swagger metadata) and update the root and backend `CLAUDE.md` files with an accurate Videos section covering the new module, endpoints, queue/worker, storage, Compose services and env vars.

**Technical actions:**

- Run `docker compose exec nestjs-api npm run build` (refreshes `src/metadata.ts` via Swagger plugin) and `docker compose exec nestjs-api npm run openapi:export` to regenerate `nestjs-project/openapi.json` with `/videos` endpoints and schemas.
- Inspect `openapi.json` for all `/videos` paths, bearer security on protected routes, and `ApiErrorEnvelope` error responses.
- Extend `src/openapi-export.integration-spec.ts` and/or `test/swagger.e2e-spec.ts` to assert the videos paths exist and have summaries/security/error refs.
- Update root `CLAUDE.md`:
  - Architecture section: Message Queue now `Redis + BullMQ` (replace `TBD` reference in docs text); note Video Worker (FFmpeg) container, MinIO object storage, worker entrypoint.
  - Add a **Videos Module (Phase 03)** section describing: `nestjs-project/src/videos/` (controller/service/repository/entities/dtos/processor/worker), endpoints, upload protocol (presigned multipart up to 10GB), status lifecycle (`draft → processing → ready | error`), unique `public_id` URLs, streaming (Range/206) and download, storage layout/bucket, queue name/job contract (source of truth: `videos.constants.ts`), worker process (`src/worker.ts`, `npm run start:worker`), and Docker Compose services (`minio`, `redis`, `worker`).
  - Update Repository Structure mention (already has videos module).
- Update `nestjs-project/CLAUDE.md`:
  - Services list: add `minio` (9000/9001), `redis` (6379), `worker` (no exposed port).
  - Add commands: `npm run start:worker`, ffmpeg/ffprobe availability in image, migration references; note worker shares DB/storage/Redis env and uses Compose service names.
  - Add Videos module conventions/notes if needed (e.g., e2e requires worker container running).
- Ensure documentation only references files/behaviors that actually exist.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/openapi-export.integration-spec.ts` | Integration | Exported OpenAPI includes all `/videos` paths, protected endpoints carry `access-token` security, summaries non-empty, error responses reference `ApiErrorEnvelope` |
| `test/swagger.e2e-spec.ts` | E2E | Swagger UI/doc routes still work with the new controller |

**Dependencies:** SI-03.6, SI-03.7, SI-03.8

**Acceptance criteria:**

- `nestjs-project/openapi.json` contains every Phase 03 endpoint with documented success and error responses; `npm run openapi:export` is reproducible.
- Root `CLAUDE.md` and `nestjs-project/CLAUDE.md` describe only existing files/services/endpoints and match the implementation (no `TBD` for queue, no stale hostnames).
- Final Definition of Done commands pass inside containers: `npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint`, `npm run build`.

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | Internal identifier; used in storage keys and queue job data |
| public_id | varchar(12) | unique, not null | Base62 URL-safe id generated with bounded retry (TD-07) |
| channel_id | uuid | FK → channels.id, not null | Owner channel (1 user ↔ 1 channel, inherited phase-02-auth/TD-10) |
| title | varchar(255) | not null | Provided at draft creation |
| description | text | nullable | Reserved for Phase 04 |
| status | enum `videos_status_enum` | not null, default `'draft'` | `draft`, `processing`, `ready`, `error` (TD-08) |
| storage_key | varchar(512) | not null | `videos/{channel_id}/{video_id}/source` (TD-02) |
| thumbnail_key | varchar(512) | nullable | `thumbnails/{video_id}.jpg` after worker success (TD-02, TD-06) |
| upload_id | varchar(255) | nullable | S3 multipart upload id; set on draft, cleared on completion |
| mime_type | varchar(127) | not null | Must start with `video/` |
| size_bytes | bigint | not null | Declared at draft, reconciled with `HeadObject` on completion; transformed to JS number (max 10GB = 10,737,418,240) |
| duration_seconds | double precision | nullable | Extracted by worker via ffprobe |
| width | integer | nullable | Video stream width |
| height | integer | nullable | Video stream height |
| metadata | jsonb | nullable | Extracted ffprobe metadata (format/stream summary) |
| error_message | text | nullable | Set when worker exhausts retries |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one, owning side via `channel_id`); Channel → Video (one-to-many inverse).
**Indexes:** `(public_id)` unique, `(channel_id)`, `(status)`.

**State transitions:**

| From | To | Trigger |
|------|----|---------|
| — | `draft` | `POST /videos` (pre-registration + multipart initiation) |
| `draft` | `processing` | `POST /videos/:publicId/complete-upload` (after multipart complete + HeadObject, job enqueued) |
| `processing` | `ready` | Worker processed metadata + thumbnail successfully |
| `processing` | `error` | Worker failed on final BullMQ attempt (3/3) |
| `draft` / `processing` / `ready` / `error` | invalid | Any other transition rejected with `VIDEO_INVALID_STATE` |

---

### API Contracts

#### POST /videos (SI-03.5)

**Auth:** Bearer access token (authenticated).

**Request body:**
- `title`: string, required, 1–255 chars
- `filename`: string, required, 1–255 chars
- `mime_type`: string, required, 1–127 chars, must start with `video/`
- `size_bytes`: integer, required, positive, `<= VIDEO_MAX_SIZE_BYTES` (default 10GB)

**Response 201:**
```json
{
  "id": "uuid",
  "public_id": "aB3dE5fG7hI9",
  "title": "My video",
  "status": "draft",
  "url": "/videos/aB3dE5fG7hI9",
  "upload": {
    "upload_id": "s3-multipart-upload-id",
    "part_size_bytes": 104857600,
    "total_parts": 103,
    "expires_in_seconds": 900
  },
  "created_at": "ISO-8601",
  "updated_at": "ISO-8601"
}
```

**Error responses:**
- 400 `VALIDATION_ERROR` — DTO validation failed
- 400 `INVALID_VIDEO_TYPE` — `mime_type` does not start with `video/`
- 401 — missing/invalid access token
- 404 `CHANNEL_NOT_FOUND` — authenticated user has no channel
- 413 `VIDEO_TOO_LARGE` — `size_bytes` exceeds configured maximum

---

#### POST /videos/:publicId/upload-urls (SI-03.5)

**Auth:** Bearer access token; must own the video's channel.

**Request body:**
- `part_numbers`: array of integers, required, 1–100 items, each 1..10000, unique

**Response 200:**
```json
{
  "public_id": "aB3dE5fG7hI9",
  "upload_id": "s3-multipart-upload-id",
  "part_size_bytes": 104857600,
  "urls": [
    { "part_number": 1, "url": "http://minio:9000/streamtube-videos/...&partNumber=1&uploadId=...", "expires_in_seconds": 900 }
  ]
}
```

**Error responses:**
- 400 `VALIDATION_ERROR`
- 400 `INVALID_UPLOAD_PARTS` — duplicate part numbers or out of `1..total_parts` range
- 401; 403 `VIDEO_FORBIDDEN` (not owner); 404 `VIDEO_NOT_FOUND`
- 409 `VIDEO_INVALID_STATE` — video is not `draft`
- 409 `VIDEO_UPLOAD_NOT_INITIALIZED` — missing `upload_id`

---

#### POST /videos/:publicId/complete-upload (SI-03.5)

**Auth:** Bearer access token; must own the video's channel.

**Request body:**
- `parts`: array, required, non-empty; each `{ part_number: integer 1..10000, etag: string non-empty }`

**Response 202:**
```json
{
  "id": "uuid",
  "public_id": "aB3dE5fG7hI9",
  "status": "processing",
  "url": "/videos/aB3dE5fG7hI9"
}
```

**Error responses:**
- 400 `VALIDATION_ERROR`
- 400 `INVALID_UPLOAD_PARTS` — parts not unique/contiguous or count does not match expected `total_parts`
- 401; 403 `VIDEO_FORBIDDEN`; 404 `VIDEO_NOT_FOUND`
- 409 `VIDEO_INVALID_STATE` — video is not `draft`
- 409 `VIDEO_UPLOAD_NOT_INITIALIZED`
- 413 `VIDEO_TOO_LARGE` — completed object exceeds configured maximum (object deleted, video marked `error`)

---

#### GET /videos/:publicId (SI-03.5)

**Auth:** Bearer access token; owner only.

**Response 200:**
```json
{
  "id": "uuid",
  "public_id": "aB3dE5fG7hI9",
  "title": "My video",
  "description": null,
  "status": "ready",
  "url": "/videos/aB3dE5fG7hI9",
  "stream_url": "/videos/aB3dE5fG7hI9/stream",
  "download_url": "/videos/aB3dE5fG7hI9/download",
  "thumbnail_url": "/videos/aB3dE5fG7hI9/thumbnail",
  "mime_type": "video/mp4",
  "size_bytes": 123456,
  "duration_seconds": 1.0,
  "width": 64,
  "height": 64,
  "metadata": { "...": "..." },
  "error_message": null,
  "created_at": "ISO-8601",
  "updated_at": "ISO-8601"
}
```

(`thumbnail_url` is `null` until thumbnail exists; `metadata`/`duration_seconds`/`width`/`height` are `null` until `ready`; `error_message` non-null when `error`.)

**Error responses:** 401; 403 `VIDEO_FORBIDDEN`; 404 `VIDEO_NOT_FOUND`.

---

#### GET /videos/:publicId/stream (SI-03.6)

**Auth:** Bearer access token (any authenticated user); video must be `ready`.

**Request headers:** optional `Range: bytes=<start>-<end>` | `bytes=<start>-` | `bytes=-<suffix>`

**Response 200 (full):**
- Headers: `Content-Type: <video mime_type>`, `Content-Length: <size>`, `Accept-Ranges: bytes`
- Body: full video stream

**Response 206 (partial):**
- Headers: `Content-Type: <mime_type>`, `Content-Length: <end-start+1>`, `Content-Range: bytes <start>-<end>/<size>`, `Accept-Ranges: bytes`
- Body: requested byte range

**Error responses:**
- 401
- 404 `VIDEO_NOT_FOUND`
- 409 `VIDEO_NOT_READY` — status is not `ready`
- 416 `RANGE_NOT_SATISFIABLE` — malformed/unsatisfiable range, with `Content-Range: bytes */<size>` and body `{ statusCode, error, message }`

---

#### GET /videos/:publicId/download (SI-03.6)

**Auth:** Bearer access token (any authenticated user); video must be `ready`.

**Response 200:**
- Headers: `Content-Type: <mime_type>`, `Content-Length: <size>`, `Content-Disposition: attachment; filename="<sanitized-title>.<ext>"`
- Body: full video bytes

**Error responses:** 401; 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`.

---

#### GET /videos/:publicId/thumbnail (SI-03.6)

**Auth:** Bearer access token (any authenticated user); video must be `ready` with a thumbnail.

**Response 200:**
- Headers: `Content-Type: image/jpeg`, `Content-Length: <thumbnail size>`
- Body: JPEG bytes

**Error responses:** 401; 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`.

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Owner only | Requires status `ready` |
|----------|--------|---------------|------------|-------------------------|
| POST /videos | | ✓ | | |
| POST /videos/:publicId/upload-urls | | ✓ | ✓ | |
| POST /videos/:publicId/complete-upload | | ✓ | ✓ | (requires `draft`) |
| GET /videos/:publicId | | ✓ | ✓ | |
| GET /videos/:publicId/stream | | ✓ | | ✓ |
| GET /videos/:publicId/download | | ✓ | | ✓ |
| GET /videos/:publicId/thumbnail | | ✓ | | ✓ |

All endpoints are protected by the global `JwtAuthGuard` (inherited phase-02-auth/TD-02); no `@Public()` routes are added in Phase 03.

---

### Error Catalog

**Error response format:** `{ statusCode: number, error: string, message: string }` (inherited phase-02-auth/TD-07). Validation errors use `error: "VALIDATION_ERROR"` with `message` as an array of strings. Authentication failures from the JWT guard return NestJS default 401.

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VALIDATION_ERROR | 400 | array of validation messages | Any DTO validation failure (global ValidationPipe) |
| CHANNEL_NOT_FOUND | 404 | Channel not found for authenticated user | `POST /videos` when user has no channel row |
| INVALID_VIDEO_TYPE | 400 | Video mime type must start with video/ | `POST /videos` with non-video `mime_type` |
| VIDEO_TOO_LARGE | 413 | Video exceeds the maximum allowed size | `POST /videos` size above `VIDEO_MAX_SIZE_BYTES`, or completed object above limit |
| VIDEO_NOT_FOUND | 404 | Video not found | Unknown `publicId` on any `/videos/:publicId` route |
| VIDEO_FORBIDDEN | 403 | You do not own this video | Owner-only endpoint called by a different channel |
| VIDEO_INVALID_STATE | 409 | Video is not in a valid state for this operation | Upload URLs / complete-upload when status ≠ `draft` |
| VIDEO_UPLOAD_NOT_INITIALIZED | 409 | Video upload has not been initialized | Draft row missing `upload_id` |
| INVALID_UPLOAD_PARTS | 400 | Invalid upload parts | Duplicate/out-of-range part numbers, or completion parts not contiguous 1..N / wrong count |
| VIDEO_NOT_READY | 409 | Video is not ready | Stream/download/thumbnail while status ≠ `ready` (or thumbnail missing) |
| RANGE_NOT_SATISFIABLE | 416 | Requested range not satisfiable | Malformed or out-of-bounds `Range` header (response includes `Content-Range: bytes */<size>`) |

---

### Events/Messages

#### Queue: `video-processing` (BullMQ on Redis)

| Field | Value |
|-------|-------|
| Queue name | `video-processing` (`VIDEO_QUEUE_NAME` env, default) |
| Job name | `process-video` (`VIDEO_PROCESSING_JOB`) |
| Job data | `{ videoId: string }` — internal UUID of the `videos` row |
| Job id | `video-${videoId}` (deduplication) |
| Attempts | 3 |
| Backoff | exponential, base delay 1000 ms |
| removeOnComplete | 100 |
| removeOnFail | 100 |
| Concurrency (worker) | 1 |
| Producer | `VideosQueueService.enqueueVideoProcessing(videoId)` called by `VideosService.completeUpload` after status → `processing` |
| Consumer | `VideoProcessingWorker` in `worker` container (`src/worker.ts`), delegating to `VideoProcessorService.processVideo(videoId, { attempt, maxAttempts })` |
| Idempotency | Processor exits without changes if video missing, already `ready`, or not `processing`; temp dir always removed |
| Retry/failure | Processor rethrows on error; BullMQ retries until attempts exhausted; on final attempt (`attempt >= maxAttempts`) processor sets `status: 'error'` + `error_message` before rethrowing |
| Success side effect | `status: 'ready'`, `thumbnail_key`, `duration_seconds`, `width`, `height`, `metadata`, `error_message: null` persisted in `videos` |

**Environment variables introduced (`.env.example`):**

| Variable | Default | Purpose |
|----------|---------|---------|
| `STORAGE_ENDPOINT` | `http://minio:9000` | S3-compatible endpoint (Compose service name) |
| `STORAGE_REGION` | `us-east-1` | Signing region |
| `STORAGE_ACCESS_KEY` | required | MinIO/S3 access key |
| `STORAGE_SECRET_KEY` | required | MinIO/S3 secret key |
| `STORAGE_BUCKET` | `streamtube-videos` | Private bucket |
| `STORAGE_PRESIGN_EXPIRATION_SECONDS` | `900` | Presigned part URL TTL |
| `STORAGE_PART_SIZE_BYTES` | `104857600` | Multipart part size (100MB) |
| `VIDEO_MAX_SIZE_BYTES` | `10737418240` | Maximum video size (10GB) |
| `REDIS_HOST` | `redis` | Redis Compose service |
| `REDIS_PORT` | `6379` | Redis port |
| `VIDEO_QUEUE_NAME` | `video-processing` | BullMQ queue name |

---

## Dependency Map

```
SI-03.1 (infra/config/deps — no deps)
├── SI-03.2 (entity/migration)
├── SI-03.3 (storage module)
├── SI-03.4 (queue module)
└── SI-03.7 (needs SI-03.3/SI-03.5 too)

SI-03.2 + SI-03.3 + SI-03.4
└── SI-03.5 (videos module: repository/service/upload endpoints/controller)

SI-03.5
└── SI-03.6 (streaming/download/thumbnail)

SI-03.5 + SI-03.3 + SI-03.4 (contract) + SI-03.1 (worker infra)
└── SI-03.7 (processor/media tools/worker entrypoint)

SI-03.5 + SI-03.6 + SI-03.7
└── SI-03.8 (e2e full flow)

SI-03.6 + SI-03.7 + SI-03.8
└── SI-03.9 (OpenAPI export + CLAUDE.md docs)
```

Linearized implementation order: SI-03.1 → SI-03.2 → SI-03.3 → SI-03.4 → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9.

## Deliverables

- [ ] Upload of videos up to 10GB functional via presigned S3/MinIO multipart upload — file bytes never pass through the API (TD-03)
- [ ] Draft pre-registration on upload start (`POST /videos` creates `draft` row tied to the user's channel) (TD-03, TD-08)
- [ ] Unique URL per video (`public_id` 12-char base62 UNIQUE + retry) with no conflicts (TD-07)
- [ ] Object storage service (MinIO in Compose, S3-compatible AWS SDK v3 client) with private bucket/key layout (TD-01, TD-02)
- [ ] Background processing queue (Redis + BullMQ) with real Redis service in Compose (TD-04, TD-10)
- [ ] Dedicated video worker container consuming the queue (NestJS standalone context + BullMQ Worker) (TD-05)
- [ ] Automatic processing after upload: duration and metadata extraction via ffprobe, thumbnail generation via ffmpeg (TD-06)
- [ ] Status lifecycle persisted in DB: `draft → processing → ready | error`, with `error_message` on final failure (TD-08)
- [ ] Streaming endpoint with HTTP Range / 206 Partial Content (no full download required) (TD-09)
- [ ] Download endpoint with `Content-Disposition: attachment` returning original bytes (TD-09)
- [ ] Thumbnail serving endpoint for ready videos (TD-06, TD-09)
- [ ] Migration `CreateVideos` creating `videos` table (enum, FK, unique public_id, indexes) and migration test bidirectional apply/revert (SI-03.2)
- [ ] Docker Compose brings up `minio`, `redis`, `worker` alongside `db`, `mailpit`, `nestjs-api`; FFmpeg available in image (SI-03.1)
- [ ] Unit, integration and e2e tests for videos/storage/queue/processor/streaming all passing (`npm test -- --runInBand` and `npm run test:e2e`) (SI-03.3–03.8)
- [ ] `npx tsc --noEmit` exits with code 0; `npm run lint` passes; `npm run build` succeeds (root CLAUDE.md Definition of Done)
- [ ] `openapi.json` regenerated with all `/videos` endpoints and error envelopes (SI-03.9)
- [ ] Root `CLAUDE.md` and `nestjs-project/CLAUDE.md` updated with the Videos section, endpoints, queue/worker, storage and Compose services matching the real code (SI-03.9)
- [ ] Planning artifacts complete in `docs/phases/phase-03-videos/` (context, validation clean, library-refs, plan, progress) and decisions in `docs/decisions/technical-decisions-phase-03-videos.md`
- [ ] Work committed on `feature/phase-03-videos` (branched from `dev`, never direct to `main`)
