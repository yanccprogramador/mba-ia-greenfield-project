---
libs:
  bullmq:
    version: "^5.x"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-21T12:15:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-21T12:15:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-21T12:15:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-21T12:05:00-03:00"
---

# phase-03-videos — Library References

Distilled official documentation for libraries decided in this phase. Pulled via Context7 and official docs. Re-fetch when the underlying TD changes.

## bullmq

**Source:** `/taskforcesh/bullmq` (Context7; docs.bullmq.io) — maps to `phase-03-videos/TD-04`, `TD-05`, `TD-08`, `TD-10`.

### Producer — Queue.add

```typescript
import { Queue } from 'bullmq';

const queue = new Queue('video-processing', {
  connection: { host: cfg.redisHost, port: cfg.redisPort },
});

await queue.add(
  'process-video',
  { videoId },
  {
    jobId: `video-${videoId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: 100,
    removeOnFail: 100,
  },
);
```

- `Queue` takes a queue name and `connection` options (ioredis-compatible `{ host, port }`). A new connection is created lazily; call `await queue.close()` on shutdown.
- Options on `add`: `jobId` (deduplication — adding while a job with the same id exists is ignored), `attempts` (retries after first failure), `backoff` (`{ type: 'exponential', delay }`), `removeOnComplete`/`removeOnFail` (number or boolean).
- Jobs are at-least-once: processor must be idempotent (TD-10).

### Worker — dedicated process

```typescript
import { Worker, type Job } from 'bullmq';

const worker = new Worker<{ videoId: string }>(
  'video-processing',
  async (job: Job<{ videoId: string }>) => {
    return processor.processVideo(job.data.videoId, {
      attempt: job.attemptsMade + 1,
      maxAttempts: job.opts.attempts ?? 1,
    });
  },
  { connection: { host: cfg.redisHost, port: cfg.redisPort }, concurrency: 1 },
);

worker.on('failed', (job, err) => {
  logger.error(`job ${job?.id} failed: ${err.message}`);
});
worker.on('error', (err) => {
  // Required: without an error listener an emitted error can stop the worker.
  logger.error(err);
});

// graceful shutdown
await worker.close();
```

- The processor function throws to fail a job; BullMQ retries while attempts remain, then moves it to failed.
- `job.attemptsMade` starts at 0 for the first execution. `job.opts.attempts` is the configured maximum.
- Always attach `worker.on('error', ...)` per BullMQ docs.
- `worker.close()` waits for active jobs to finish before resolving (graceful shutdown).

### Redis connection

BullMQ requires Redis ≥ 6.2 with `maxmemory-policy noeviction`. Local Compose uses `redis:7-alpine` (default noeviction-ish; set `--maxmemory-policy noeviction` in command to be explicit).

---

## @aws-sdk/client-s3

**Source:** `/aws/aws-sdk-js-v3` (Context7; official AWS SDK v3 docs) — maps to `phase-03-videos/TD-01`, `TD-02`, `TD-03`, `TD-09`.

### Client setup for S3-compatible MinIO

```typescript
import { S3Client } from '@aws-sdk/client-s3';

const client = new S3Client({
  region: region,                       // e.g. 'us-east-1'
  endpoint: endpoint,                   // e.g. 'http://minio:9000'
  forcePathStyle: true,                 // required for MinIO path-style addressing
  credentials: { accessKeyId, secretAccessKey },
});
```

`forcePathStyle: true` makes requests go to `endpoint/bucket/key` instead of `bucket.endpoint/key` — required for local MinIO. For production S3, drop the custom `endpoint`/`forcePathStyle` and use IAM credentials; the same commands work.

### Bucket bootstrap

```typescript
import { HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';

try {
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
} catch {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
}
```

`HeadBucketCommand` throws NotFound (404) when missing; treat only NotFound as create signal (rethrow other errors such as auth failures).

### Multipart upload lifecycle

```typescript
import {
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  UploadPartCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// 1. Initiate
const created = await client.send(new CreateMultipartUploadCommand({
  Bucket: bucket,
  Key: key,
  ContentType: contentType,
}));
const uploadId = created.UploadId!;

// 2. Presign each part for direct client upload (UploadPart is signed with the part number)
const url = await getSignedUrl(
  client,
  new UploadPartCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  }),
  { expiresIn: 900 },
);

// 3. Complete with ETags returned by storage for every part
await client.send(new CompleteMultipartUploadCommand({
  Bucket: bucket,
  Key: key,
  UploadId: uploadId,
  MultipartUpload: {
    Parts: parts.map((p) => ({ ETag: p.etag, PartNumber: p.part_number })),
  },
}));

// Abort (cleanup abandoned upload)
await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
```

- S3 multipart part numbers are `1..10000`; non-final parts must be ≥5MB (MinIO enforces S3 minimum). A 100MB part size yields 103 parts for 10GB.
- `CompleteMultipartUpload` requires parts ordered by `PartNumber` with the `ETag` values returned by each `UploadPart` response.
- Presigned URL expiration is configured per URL via `expiresIn` (seconds).

### Reading, ranged streaming, writing

```typescript
import { HeadObjectCommand } from '@aws-sdk/client-s3';

const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
// head.ContentLength, head.ContentType, head.ETag

const obj = await client.send(new GetObjectCommand({
  Bucket: bucket,
  Key: key,
  Range: `bytes=${start}-${end}`, // optional; omit for full object
}));
// obj.Body is a Node Readable stream; obj.ContentRange, obj.ContentLength, obj.ContentType
await pipeline(obj.Body as Readable, response); // stream to HTTP response or file

await client.send(new PutObjectCommand({
  Bucket: bucket,
  Key: thumbnailKey,
  Body: buffer,
  ContentType: 'image/jpeg',
}));
```

- `GetObjectCommand` with `Range` returns `206` semantics (`ContentRange`, partial `ContentLength`) — forward these headers to clients for seeking.
- `Body` is an async-iterable/Node stream; pipe directly to Express response or `fs.createWriteStream` to keep memory constant for 10GB files.
- AWS SDK v3 commands are tree-shakeable classes; error names are available via `error.name` (`NoSuchKey`, `NotFound`, `NoSuchUpload`).

---

## ffmpeg / ffprobe (system binaries)

**Source:** FFmpeg official documentation (Context7 `/websites/ffmpeg_documentation`) — maps to `phase-03-videos/TD-06`.

### Probe metadata

```bash
ffprobe -v error -print_format json -show_format -show_streams /tmp/.../source
```

- `format.duration` (seconds, string) and `format.bit_rate`; `streams[]` entries with `codec_type: 'video' | 'audio'`, `codec_name`, `width`, `height`, `r_frame_rate`, etc.
- Parse JSON; pick the first video stream for width/height/codec; convert duration/bit rates to numbers.

### Extract thumbnail frame

```bash
ffmpeg -y -v error -ss <seconds> -i /tmp/.../source \
  -frames:v 1 -vf "scale='min(640,iw)':-2" -q:v 2 /tmp/.../thumbnail.jpg
```

- `-ss` before `-i` seeks quickly; use a timestamp within the video (e.g., `min(1, duration * 0.1)` for durations > 0, else 0).
- `-frames:v 1` extracts one video frame; `-vf scale=...:-2` preserves aspect ratio with even height; `-q:v 2` good JPEG quality.
- Invoke via `child_process.execFile('ffmpeg', args)` (argument array, no shell) to avoid injection and quoting issues; `maxBuffer` raised for ffprobe JSON if needed.
- FFmpeg and ffprobe must be installed in the Docker image (`apt-get install -y ffmpeg` in `Dockerfile.dev`).
