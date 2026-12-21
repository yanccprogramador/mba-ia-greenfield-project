# CLAUDE.md

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express). Contains modules for users, channels, videos, comments, etc.
- `docs/` — Project documentation, architecture diagrams, and planning.
- `next-frontend/` (Next.js) — not yet initialized

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams from Object Storage
- **API** (Nest.js) → business rules, auth, reads/writes DB, uploads to storage, publishes jobs to queue, sends emails
- **Video Worker** (FFmpeg) → consumes jobs from queue, processes videos, updates DB and storage
- **Database** (PostgreSQL) → users, channels, videos, comments, likes
- **Object Storage** (S3/MinIO) → video files and thumbnails (private bucket `streamtube-videos`)
- **Message Queue** (Redis + BullMQ) → `video-processing` job queue consumed by the video worker
- **Email Service** (SMTP) → account confirmation and password recovery

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `nestjs-api`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Videos Module (Phase 03)

Video upload, processing, playback and download live in `nestjs-project/src/videos/` (controller, service, repository, entity, DTOs, `VideoProcessorService`, `VideoProcessingWorker`) backed by `src/storage/` (S3/MinIO) and the standalone worker entrypoint `src/worker.ts`.

**HTTP endpoints** (all authenticated via the global JWT guard; no `@Public()`):

| Method | Path | Status code | Purpose |
|--------|------|-------------|---------|
| POST | `/videos` | 201 | Pre-register a `draft` tied to the user's channel and start a multipart upload |
| POST | `/videos/:publicId/upload-urls` | 200 | Get presigned `UploadPart` URLs (owner only) |
| POST | `/videos/:publicId/complete-upload` | 202 | Complete multipart upload, verify size, switch to `processing` and enqueue job (owner only) |
| GET | `/videos/:publicId` | 200 | Video metadata and processing status (owner only) |
| GET | `/videos/:publicId/stream` | 200 / 206 / 416 | Stream a `ready` video through the API with HTTP `Range` support (`Accept-Ranges: bytes`, `206 Partial Content`); any authenticated user |
| GET | `/videos/:publicId/download` | 200 | Download original bytes with `Content-Disposition: attachment`; any authenticated user |
| GET | `/videos/:publicId/thumbnail` | 200 | JPEG thumbnail generated during processing; any authenticated user |

**Upload protocol (up to 10GB):** file bytes never pass through the API. `POST /videos` calls S3 `CreateMultipartUpload`; the client PUTs each part directly to the presigned URL returned by `/upload-urls` (parts validated as contiguous/deduplicated `1..total_parts`, at most 100 URLs per request); `/complete-upload` calls `CompleteMultipartUpload`, verifies the real object size via `HeadObject` (deleting and marking `error` with `VIDEO_TOO_LARGE` if it exceeds `VIDEO_MAX_SIZE_BYTES`) and enqueues processing. Part size defaults to 100 MiB (`STORAGE_PART_SIZE_BYTES`), presign expiry 900s (`STORAGE_PRESIGN_EXPIRATION_SECONDS`).

**Status lifecycle:** `draft → processing → ready | error` (persisted in PostgreSQL enum `videos_status_enum`). Processing failures retry 3 attempts with exponential backoff starting at 1s; `error` and `error_message` are persisted only when the final attempt fails.

**Unique URLs:** every video has a 12-character URL-safe base62 `public_id` (column `UNIQUE`), generated with retry on PostgreSQL unique violation (`23505`). Public URLs are `/videos/:publicId`.

**Storage layout (TD-02):** single private bucket (`STORAGE_BUCKET`, default `streamtube-videos`); video source keys `videos/{channelId}/{videoId}/source`; thumbnails `thumbnails/{videoId}.jpg`. The bucket is created on startup (`HeadBucket` → `CreateBucket`) from `StorageModule`.

**Queue and worker:** BullMQ on Redis, queue name `VIDEO_QUEUE_NAME` (default `video-processing`), job name `process-video`, payload `{ videoId }`, deterministic job id `video-${videoId}`, 3 attempts with exponential backoff 1s, idempotent (skips videos no longer `processing` / already `ready`). Contract constants live in `src/videos/videos.constants.ts`. The dedicated `worker` Compose service runs `npm run start:worker` (`src/worker.ts` + `WorkerModule`, NestJS standalone context without HTTP); it downloads the source object to a temp dir, runs `ffprobe` for duration/stream metadata, extracts a JPEG thumbnail with `ffmpeg`, uploads it to storage, persists metadata + `thumbnail_key` + `ready`, and removes temp files. FFmpeg is installed in `Dockerfile.dev`.

**Docker Compose services:** `minio` (S3-compatible object storage, API `9000`, console `9001`, image `elestio/minio:latest`), `redis` (`redis:7-alpine`, `--maxmemory-policy noeviction`, port `6379`), and `worker` (same image/build as `nestjs-api`, command `npm run start:worker`, no exposed port). Integration/e2e tests use real Postgres, MinIO and Redis; `test/videos.e2e-spec.ts` requires the `worker` container to be running (`docker compose up -d`).

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.


## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code 
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, 
reviewing, etc.), decompose the request into its underlying subtasks and 
concerns, then identify which available skills match any of them and activate 
those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.