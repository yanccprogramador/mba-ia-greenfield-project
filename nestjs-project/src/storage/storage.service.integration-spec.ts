import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration with MinIO)', () => {
  let module: TestingModule;
  let storage: StorageService;
  const runId = `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();
    await module.init();
    storage = module.get(StorageService);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      try {
        await storage.deleteObject(key);
      } catch {
        // object may already be deleted by the test
      }
    }
    await module.close();
  });

  it('ensures the configured bucket idempotently', async () => {
    await expect(storage.ensureBucket()).resolves.toBeUndefined();
    await expect(storage.ensureBucket()).resolves.toBeUndefined();
    await expect(storage.headObject(`${runId}/missing`)).rejects.toBeDefined();
  });

  it('uploads directly to MinIO via presigned multipart part URL and completes the object', async () => {
    const key = `${runId}/multipart/source`;
    createdKeys.push(key);
    const payload = Buffer.from('hello multipart world');

    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    expect(uploadId).toBeTruthy();

    const url = await storage.getPresignedPartUrl(key, uploadId, 1);
    const response = await fetch(url, { method: 'PUT', body: payload });
    expect(response.status).toBe(200);
    const etag = response.headers.get('etag');
    expect(etag).toBeTruthy();

    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    const head = await storage.headObject(key);
    expect(head.contentLength).toBe(payload.length);

    const ranged = await storage.getObject(key, 'bytes=0-3');
    const rangedBytes = await readAll(ranged.body);
    expect(rangedBytes).toEqual(payload.subarray(0, 4));
    expect(ranged.contentRange).toContain(`bytes 0-3/${payload.length}`);

    const dir = await mkdtemp(join(tmpdir(), 'storage-it-'));
    const destination = join(dir, 'source');
    try {
      await storage.downloadToFile(key, destination);
      await expect(readFile(destination)).resolves.toEqual(payload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    await storage.deleteObject(key);
    await expect(storage.headObject(key)).rejects.toBeDefined();
  });

  it('stores and reads a thumbnail object', async () => {
    const key = `${runId}/thumbnail.jpg`;
    createdKeys.push(key);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    await storage.putObject(key, jpeg, 'image/jpeg');

    const head = await storage.headObject(key);
    expect(head.contentLength).toBe(jpeg.length);
    expect(head.contentType).toBe('image/jpeg');

    const object = await storage.getObject(key);
    await expect(readAll(object.body)).resolves.toEqual(jpeg);
  });
});
