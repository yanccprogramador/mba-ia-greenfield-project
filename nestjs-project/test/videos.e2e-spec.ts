import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { Channel } from '../src/channels/entities/channel.entity';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/videos.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';

jest.setTimeout(90000);

const FIXTURE = readFileSync(
  join(process.cwd(), 'test', 'fixtures', 'sample.mp4'),
);

function binaryParser(
  res: any,
  callback: (err: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let storageService: StorageService;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storageService = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function registerConfirmAndLogin(
    email: string,
    password = 'password123',
  ): Promise<{ access_token: string; refresh_token: string }> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (authService as any).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken })
      .expect(204);
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return {
      access_token: res.body.access_token,
      refresh_token: res.body.refresh_token,
    };
  }

  function createDraft(
    token: string,
    overrides: Partial<{
      title: string;
      filename: string;
      mime_type: string;
      size_bytes: number;
    }> = {},
  ) {
    return request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Fixture Clip',
        filename: 'sample.mp4',
        mime_type: 'video/mp4',
        size_bytes: FIXTURE.length,
        ...overrides,
      });
  }

  async function uploadAndComplete(
    token: string,
    publicId: string,
    bytes: Buffer,
    etagOverride?: string,
  ): Promise<string> {
    const urlsRes = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_numbers: [1] })
      .expect(200);

    const putResponse = await fetch(urlsRes.body.urls[0].url, {
      method: 'PUT',
      body: new Uint8Array(bytes),
    });
    expect(putResponse.status).toBe(200);
    const etag = etagOverride ?? putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await request(app.getHttpServer())
      .post(`/videos/${publicId}/complete-upload`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(202);
    return etag!;
  }

  async function pollStatus(
    token: string,
    publicId: string,
    target: VideoStatus,
    timeoutMs = 30000,
  ): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    let lastBody: Record<string, any> = {};
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${publicId}`)
        .set('Authorization', `Bearer ${token}`);
      if (res.status === 429) {
        throttlerStorage.storage.clear();
        await sleep(300);
        continue;
      }
      expect(res.status).toBe(200);
      lastBody = res.body as Record<string, any>;
      if (lastBody.status === target) {
        return lastBody;
      }
      if (
        target !== VideoStatus.ERROR &&
        lastBody.status === VideoStatus.ERROR
      ) {
        throw new Error(`Video entered error: ${JSON.stringify(lastBody)}`);
      }
      await sleep(300);
    }
    throw new Error(
      `Timed out waiting for status ${target}; last status: ${JSON.stringify(lastBody)}`,
    );
  }

  it('requires authentication and validates draft creation input', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send({
        title: 'No auth',
        filename: 'a.mp4',
        mime_type: 'video/mp4',
        size_bytes: 100,
      })
      .expect(401);

    const owner = await registerConfirmAndLogin('validation@example.com');

    const missingTitle = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({
        filename: 'a.mp4',
        mime_type: 'video/mp4',
        size_bytes: 100,
      })
      .expect(400);
    expect(missingTitle.body.error).toBe('VALIDATION_ERROR');

    const extraField = await createDraft(owner.access_token, {
      extra: 'nope',
    } as any).expect(400);
    expect(extraField.body.error).toBe('VALIDATION_ERROR');

    const invalidMime = await createDraft(owner.access_token, {
      mime_type: 'text/plain',
    }).expect(400);
    expect(invalidMime.body.error).toBe('INVALID_VIDEO_TYPE');

    const tooLarge = await createDraft(owner.access_token, {
      size_bytes: 10737418241,
    }).expect(413);
    expect(tooLarge.body.error).toBe('VIDEO_TOO_LARGE');
  });

  it('runs the complete upload, worker processing, playback, download and thumbnail flow', async () => {
    const owner = await registerConfirmAndLogin('owner@example.com');
    const viewer = await registerConfirmAndLogin('viewer@example.com');

    const draftRes = await createDraft(owner.access_token).expect(201);
    const publicId = draftRes.body.public_id as string;
    expect(publicId).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(draftRes.body.status).toBe(VideoStatus.DRAFT);
    expect(draftRes.body.url).toBe(`/videos/${publicId}`);
    expect(draftRes.body.upload).toEqual({
      upload_id: expect.any(String),
      part_size_bytes: 104857600,
      total_parts: 1,
      expires_in_seconds: 900,
    });

    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email: 'owner@example.com' });
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: user.id });
    const row = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ public_id: publicId });
    expect(row.status).toBe(VideoStatus.DRAFT);
    expect(row.channel_id).toBe(channel.id);

    const ownerMeta = await request(app.getHttpServer())
      .get(`/videos/${publicId}`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(200);
    expect(ownerMeta.body.title).toBe('Fixture Clip');
    expect(ownerMeta.body.thumbnail_url).toBeNull();

    const forbiddenMeta = await request(app.getHttpServer())
      .get(`/videos/${publicId}`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .expect(403);
    expect(forbiddenMeta.body.error).toBe('VIDEO_FORBIDDEN');

    const unknownMeta = await request(app.getHttpServer())
      .get('/videos/Unknown12345')
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(404);
    expect(unknownMeta.body.error).toBe('VIDEO_NOT_FOUND');

    const duplicateParts = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ part_numbers: [1, 1] })
      .expect(400);
    expect(duplicateParts.body.error).toBe('INVALID_UPLOAD_PARTS');

    const outOfRangeParts = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ part_numbers: [2] })
      .expect(400);
    expect(outOfRangeParts.body.error).toBe('INVALID_UPLOAD_PARTS');

    const forbiddenUrls = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .send({ part_numbers: [1] })
      .expect(403);
    expect(forbiddenUrls.body.error).toBe('VIDEO_FORBIDDEN');

    const urlsRes = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ part_numbers: [1] })
      .expect(200);
    expect(urlsRes.body.urls).toHaveLength(1);
    expect(urlsRes.body.urls[0].part_number).toBe(1);

    const putResponse = await fetch(urlsRes.body.urls[0].url, {
      method: 'PUT',
      body: new Uint8Array(FIXTURE),
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const forbiddenComplete = await request(app.getHttpServer())
      .post(`/videos/${publicId}/complete-upload`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(403);
    expect(forbiddenComplete.body.error).toBe('VIDEO_FORBIDDEN');

    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${publicId}/complete-upload`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(202);
    expect(completeRes.body).toEqual({
      id: row.id,
      public_id: publicId,
      status: VideoStatus.PROCESSING,
      url: `/videos/${publicId}`,
    });

    const completeAgain = await request(app.getHttpServer())
      .post(`/videos/${publicId}/complete-upload`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(409);
    expect(completeAgain.body.error).toBe('VIDEO_INVALID_STATE');

    const urlsAfterComplete = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload-urls`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .send({ part_numbers: [1] })
      .expect(409);
    expect(urlsAfterComplete.body.error).toBe('VIDEO_INVALID_STATE');

    const ready = await pollStatus(
      owner.access_token,
      publicId,
      VideoStatus.READY,
    );
    expect(ready.duration_seconds).toBeGreaterThan(0);
    expect(ready.width).toBe(64);
    expect(ready.height).toBe(64);
    expect(ready.metadata).toBeTruthy();
    expect(ready.thumbnail_url).toBe(`/videos/${publicId}/thumbnail`);
    expect(ready.error_message).toBeNull();

    const streamUnauth = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .expect(401);
    expect(streamUnauth.status).toBe(401);

    const fullStream = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(fullStream.headers['accept-ranges']).toBe('bytes');
    expect(fullStream.headers['content-type']).toContain('video/mp4');
    expect(fullStream.headers['content-length']).toBe(String(FIXTURE.length));
    expect(Buffer.compare(fullStream.body as Buffer, FIXTURE)).toBe(0);

    const partial = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .set('Range', 'bytes=0-3')
      .buffer(true)
      .parse(binaryParser)
      .expect(206);
    expect(partial.headers['content-range']).toBe(
      `bytes 0-3/${FIXTURE.length}`,
    );
    expect(partial.headers['content-length']).toBe('4');
    expect(Buffer.compare(partial.body as Buffer, FIXTURE.subarray(0, 4))).toBe(
      0,
    );

    const openRange = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .set('Range', 'bytes=4-')
      .buffer(true)
      .parse(binaryParser)
      .expect(206);
    expect(openRange.headers['content-range']).toBe(
      `bytes 4-${FIXTURE.length - 1}/${FIXTURE.length}`,
    );
    expect(Buffer.compare(openRange.body as Buffer, FIXTURE.subarray(4))).toBe(
      0,
    );

    const invalidRange = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .set('Range', 'bytes=999999-')
      .expect(416);
    expect(invalidRange.body.error).toBe('RANGE_NOT_SATISFIABLE');
    expect(invalidRange.headers['content-range']).toBe(
      `bytes */${FIXTURE.length}`,
    );

    const download = await request(app.getHttpServer())
      .get(`/videos/${publicId}/download`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(download.headers['content-type']).toContain('video/mp4');
    expect(download.headers['content-disposition']).toBe(
      'attachment; filename="Fixture_Clip.mp4"',
    );
    expect(download.headers['content-length']).toBe(String(FIXTURE.length));
    expect(Buffer.compare(download.body as Buffer, FIXTURE)).toBe(0);

    const thumbnail = await request(app.getHttpServer())
      .get(`/videos/${publicId}/thumbnail`)
      .set('Authorization', `Bearer ${viewer.access_token}`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(thumbnail.headers['content-type']).toContain('image/jpeg');
    const thumbBody = thumbnail.body as Buffer;
    expect(thumbBody.length).toBeGreaterThan(0);
    expect(thumbBody[0]).toBe(0xff);
    expect(thumbBody[1]).toBe(0xd8);

    const missingStream = await request(app.getHttpServer())
      .get('/videos/Unknown12345/stream')
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(404);
    expect(missingStream.body.error).toBe('VIDEO_NOT_FOUND');
  });

  it('returns VIDEO_NOT_READY for draft videos on stream, download and thumbnail', async () => {
    const owner = await registerConfirmAndLogin('draft@example.com');
    const draftRes = await createDraft(owner.access_token).expect(201);
    const publicId = draftRes.body.public_id as string;

    for (const route of ['stream', 'download', 'thumbnail']) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${publicId}/${route}`)
        .set('Authorization', `Bearer ${owner.access_token}`)
        .expect(409);
      expect(res.body.error).toBe('VIDEO_NOT_READY');
    }
  });

  it('generates distinct public URLs and resolves each video independently', async () => {
    const owner = await registerConfirmAndLogin('unique@example.com');
    const first = await createDraft(owner.access_token, {
      title: 'First Video',
      size_bytes: 1024,
    }).expect(201);
    const second = await createDraft(owner.access_token, {
      title: 'Second Video',
      size_bytes: 2048,
    }).expect(201);

    expect(first.body.public_id).not.toBe(second.body.public_id);

    const firstMeta = await request(app.getHttpServer())
      .get(`/videos/${first.body.public_id}`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(200);
    const secondMeta = await request(app.getHttpServer())
      .get(`/videos/${second.body.public_id}`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(200);
    expect(firstMeta.body.title).toBe('First Video');
    expect(secondMeta.body.title).toBe('Second Video');
    expect(firstMeta.body.id).not.toBe(secondMeta.body.id);

    const repo = dataSource.getRepository(Video);
    for (const publicId of [first.body.public_id, second.body.public_id]) {
      const row = await repo.findOneByOrFail({ public_id: publicId });
      if (row.upload_id) {
        await storageService
          .abortMultipartUpload(row.storage_key, row.upload_id)
          .catch(() => undefined);
      }
    }
  });

  it('marks a corrupt upload as error after worker retries are exhausted', async () => {
    const owner = await registerConfirmAndLogin('corrupt@example.com');
    const corrupt = Buffer.from('this is not a valid video file');
    const draftRes = await createDraft(owner.access_token, {
      title: 'Corrupt Video',
      filename: 'corrupt.mp4',
      size_bytes: corrupt.length,
    }).expect(201);
    const publicId = draftRes.body.public_id as string;

    await uploadAndComplete(owner.access_token, publicId, corrupt);

    const errored = await pollStatus(
      owner.access_token,
      publicId,
      VideoStatus.ERROR,
      30000,
    );
    expect(errored.error_message).toBeTruthy();

    const stream = await request(app.getHttpServer())
      .get(`/videos/${publicId}/stream`)
      .set('Authorization', `Bearer ${owner.access_token}`)
      .expect(409);
    expect(stream.body.error).toBe('VIDEO_NOT_READY');
  });
});
