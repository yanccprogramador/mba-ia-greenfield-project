---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-21T12:00:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-21T12:05:00-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-21T12:05:00-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-21T12:05:00-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-21T12:05:00-03:00"
  docs/phases/phase-01-configuracao-base/phase-01-configuracao-base.md: "2026-12-21T12:05:00-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Telas de upload/player no frontend (`next-frontend/`), edição de informações/categoria/visibilidade (Fase 04), comentários/likes/inscrições (Fase 06), busca/home (Fase 07).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — interface de vídeo explicitamente fora do escopo da Fase 03.

**Sequencing notes:** Depende de Fase 01 (Docker/banco/config) e Fase 02 (usuários, canais, auth JWT global).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior); Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | S3-Compatible Object Storage Client Library | decided | A (AWS SDK v3 S3 + presigner) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Bucket and Object Key Layout | decided | A (single private bucket, channel-scoped keys) | — |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Cross-layer | Upload Protocol for Files up to 10GB | decided | A (presigned S3 multipart upload) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Background Job Queue Technology | decided | A (BullMQ + Redis) | bullmq, ioredis (transitive via bullmq) |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Video Worker Execution Model | decided | A (separate Compose worker, Nest standalone context) | bullmq |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | Media Metadata Extraction and Thumbnail Generation | decided | A (ffmpeg/ffprobe CLI via execFile + temp file) | ffmpeg / ffprobe (system binaries) |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Unique Video URL Identifier | decided | A (12-char base62 `public_id` + UNIQUE + retry) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle and Processing Failure Handling | decided | A (draft → processing → ready \| error, 3 retries) | bullmq |
| phase-03-videos/TD-09 | technical-decisions-phase-03-videos.md | Backend | Streaming and Download Strategy | decided | A (API proxy with Range → 206, download attachment) | @aws-sdk/client-s3 |
| phase-03-videos/TD-10 | technical-decisions-phase-03-videos.md | Backend | Processing Job Contract and Idempotency | decided | A (`{ videoId }`, deterministic jobId, skip-if-ready) | bullmq |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-01, phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-10 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-03, phase-03-videos/TD-08 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-05, phase-03-videos/TD-06, phase-03-videos/TD-10 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-06 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-07 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-09 |
| Download do vídeo pelo usuário | phase-03-videos/TD-09 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner) — S3 is the production contract and MinIO implements the same API. The official SDK covers presigned multipart and ranged reads with well-documented commands, and the local/production switch is purely configuration.

**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`

### phase-03-videos/TD-02

**Recommendation:** Option A — a single private bucket with channel-scoped source keys and a dedicated thumbnail prefix. UUID-based keys prevent collisions, and the storage service guarantees bucket creation in every environment.

**Libraries:** —

### phase-03-videos/TD-03

**Recommendation:** Option A (presigned multipart upload) — the only option that satisfies 10GB, zero API data-path traffic, resumable parts, and explicit completion into the `processing` state. The API stays a control plane; MinIO/S3 carries the bytes.

**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`

### phase-03-videos/TD-04

**Recommendation:** Option A (BullMQ + Redis) — smallest operational footprint with the richest job semantics (retry, exponential backoff, jobId deduplication) and the most idiomatic NestJS integration. A dedicated `redis` service in Compose satisfies the real-queue requirement.

**Libraries:** `bullmq`

### phase-03-videos/TD-05

**Recommendation:** Option A — a dedicated `worker` Compose service booting a standalone NestJS context from the same codebase. It isolates CPU/IO from the API while maximizing reuse and keeping local/production parity.

**Libraries:** `bullmq`

### phase-03-videos/TD-06

**Recommendation:** Option A — official FFmpeg/ffprobe binaries invoked directly with `execFile`, combined with a streamed download to a temp file and guaranteed cleanup in `finally`. Minimal dependencies, full format support, constant memory.

**Libraries:** `ffmpeg`, `ffprobe` (system binaries in Docker image)

### phase-03-videos/TD-07

**Recommendation:** Option A — a 12-char random base62 `public_id` backed by a UNIQUE index and bounded retry. It gives short stable URLs while the database constraint guarantees uniqueness under concurrency.

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Option A — four states matching the project vocabulary, automatic retries for transient processing errors, and `error` with message only when retries are exhausted. `error` rows remain inspectable through the API.

**Libraries:** `bullmq`

### phase-03-videos/TD-09

**Recommendation:** Option A — API-mediated streaming with real `Range`/206 support and a download endpoint with `Content-Disposition`, backed by ranged S3 reads. It keeps the bucket private, enforces status/authorization, and satisfies "streaming sem download completo".

**Libraries:** `@aws-sdk/client-s3`

### phase-03-videos/TD-10

**Recommendation:** Option A — thin `{ videoId }` message, deterministic `jobId`, bounded retries with exponential backoff, and a skip-if-ready idempotent processor. Documented in the plan's `Events/Messages` specification.

**Libraries:** `bullmq`

## Inherited Decisions Detail

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — but implemented as B (Custom guards with @nestjs/jwt only). The global `JwtAuthGuard` is registered as `APP_GUARD` in `AuthModule`; every new endpoint is protected by default and public routes must declare `@Public()`. `@CurrentUser()` exposes the JWT payload `{ sub, email }`.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — DTO validation via the global `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`). Validation errors normalize to `{ statusCode: 400, error: 'VALIDATION_ERROR', message: [...] }`.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — services throw `DomainException` subclasses carrying `errorCode` + `httpStatus`; `DomainExceptionFilter` maps them to `{ statusCode, error, message }`. Phase 03 adds video domain exceptions to `src/common/exceptions/domain.exception.ts`.

**Libraries:** —

### phase-02-auth/TD-10

**Recommendation:** Option A — each user has exactly one `Channel` (`channels.user_id` unique). Videos belong to the user's channel (`videos.channel_id` FK → channels.id); ownership checks resolve the video's `channel_id` against the authenticated user's channel.

**Libraries:** —

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — `registerAs()` namespaces loaded in `AppModule`; new `storage` and `queue` namespaces must follow the same pattern.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — every new environment variable must be declared in `src/config/env.validation.ts` and documented in `.env.example`.

**Libraries:** `joi@^18.x`

## Inherited Conventions

- Backend NestJS 11 + TypeORM + PostgreSQL 17; all commands/tests run inside the `nestjs-api` container (`docker compose exec nestjs-api ...`).
- Docker Compose service names are the only valid hosts (`db`, `mailpit`, plus new `minio`, `redis`); never `localhost` in `.env`.
- Error envelope `{ statusCode, error, message }`; domain exceptions extend `DomainException` in `src/common/exceptions/domain.exception.ts`; services never throw Nest HTTP exceptions.
- Global `JwtAuthGuard` via `APP_GUARD`; new controllers are authenticated by default and use `@CurrentUser()`; `@Public()` only when explicitly intended (none in Phase 03).
- Controllers are thin, RESTful, plural resource names, fully annotated with `@nestjs/swagger` (`@ApiTags`, `@ApiOperation`, `@ApiResponse` with `ApiErrorEnvelope`, `@ApiBearerAuth('access-token')` on protected routes).
- Entities use explicit `@Entity('table_name')`, UUID PKs, `created_at`/`updated_at`, explicit relations; migrations generated by TypeORM CLI and never hand-edited after execution; tests use `createTestDataSource` with explicit entity arrays and `cleanAllTables`.
- Tests: `*.spec.ts` unit (mocked collaborators, no DB), `*.integration-spec.ts` real DB/storage/queue, `*.e2e-spec.ts` HTTP via supertest; must run with `--runInBand`; Jest `setupFiles: ["dotenv/config"]`.
- OpenAPI contract exported to `nestjs-project/openapi.json` via `npm run openapi:export`; `src/metadata.ts` generated by the Swagger plugin during build.
- Build assets (`.hbs`) declared in `nest-cli.json`; keep `nest build` clean.
- Phase 02 left a pre-existing flakiness in `migrations.integration-spec.ts` (Postgres enum type left behind on reruns). The new migration SI must update that test to reset the enum and include the videos migration.
