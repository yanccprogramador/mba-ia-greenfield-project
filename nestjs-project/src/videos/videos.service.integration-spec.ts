import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Queue } from 'bullmq';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import {
  InvalidUploadPartsException,
  VideoForbiddenException,
  VideoInvalidStateException,
} from '../common/exceptions/domain.exception';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoStatus } from './videos.constants';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

jest.setTimeout(60000);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const FIXTURE = Buffer.from('integration video content for upload');

describe('VideosService (integration with DB, MinIO and Redis)', () => {
  const connection = {
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
  };
  const testQueueName = `video-processing-videos-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let module: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let storageService: StorageService;
  let queue: Queue;
  let ownerId: string;
  let ownerChannelId: string;
  const createdStorageKeys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
      ],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue({
        redisHost: connection.host,
        redisPort: connection.port,
        videoQueueName: testQueueName,
      })
      .compile();
    await module.init();

    dataSource = module.get(DataSource);
    videosService = module.get(VideosService);
    storageService = module.get(StorageService);
    queue = new Queue(testQueueName, { connection });
    await queue.obliterate({ force: true }).catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const owner = await createUserWithChannel();
    ownerId = owner.userId;
    ownerChannelId = owner.channelId;
  });

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      try {
        await storageService.deleteObject(key);
      } catch {
        // already deleted
      }
    }
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    await cleanAllTables(dataSource);
    await module.close();
  });

  async function createUserWithChannel(): Promise<{
    userId: string;
    channelId: string;
  }> {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const user = await dataSource.getRepository(User).save(
      dataSource.getRepository(User).create({
        email: `videos-int-${suffix}@example.com`,
        password: 'hashed',
        is_confirmed: true,
      }),
    );
    const channel = await dataSource.getRepository(Channel).save(
      dataSource.getRepository(Channel).create({
        name: `Videos Channel ${suffix}`,
        nickname: `vid_${suffix}`,
        user_id: user.id,
        description: null,
      }),
    );
    return { userId: user.id, channelId: channel.id };
  }

  it('creates a draft, uploads via presigned URL, completes and enqueues processing', async () => {
    const draft = await videosService.createDraft(ownerId, {
      title: 'Integration Video',
      filename: 'integration.mp4',
      mime_type: 'video/mp4',
      size_bytes: FIXTURE.length,
    });

    expect(draft.status).toBe(VideoStatus.DRAFT);
    expect(draft.public_id).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(draft.upload.total_parts).toBe(1);

    const repo = dataSource.getRepository(Video);
    const row = await repo.findOneByOrFail({ public_id: draft.public_id });
    expect(row.channel_id).toBe(ownerChannelId);
    expect(row.status).toBe(VideoStatus.DRAFT);
    expect(row.upload_id).toBeTruthy();
    createdStorageKeys.push(row.storage_key);
    expect(row.storage_key).toBe(`videos/${ownerChannelId}/${row.id}/source`);

    const other = await createUserWithChannel();
    await expect(
      videosService.requestUploadUrls(other.userId, draft.public_id, [1]),
    ).rejects.toBeInstanceOf(VideoForbiddenException);
    await expect(
      videosService.findByPublicIdForOwner(other.userId, draft.public_id),
    ).rejects.toBeInstanceOf(VideoForbiddenException);

    await expect(
      videosService.requestUploadUrls(ownerId, draft.public_id, [1, 1]),
    ).rejects.toBeInstanceOf(InvalidUploadPartsException);
    await expect(
      videosService.requestUploadUrls(ownerId, draft.public_id, [2]),
    ).rejects.toBeInstanceOf(InvalidUploadPartsException);

    const urls = await videosService.requestUploadUrls(
      ownerId,
      draft.public_id,
      [1],
    );
    expect(urls.urls).toHaveLength(1);
    expect(urls.urls[0].url).toContain('X-Amz-Signature');

    const putResponse = await fetch(urls.urls[0].url, {
      method: 'PUT',
      body: FIXTURE,
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const completed = await videosService.completeUpload(
      ownerId,
      draft.public_id,
      { parts: [{ part_number: 1, etag: etag! }] },
    );
    expect(completed).toEqual({
      id: row.id,
      public_id: draft.public_id,
      status: VideoStatus.PROCESSING,
      url: `/videos/${draft.public_id}`,
    });

    const updated = await repo.findOneByOrFail({ id: row.id });
    expect(updated.status).toBe(VideoStatus.PROCESSING);
    expect(updated.upload_id).toBeNull();
    expect(updated.size_bytes).toBe(FIXTURE.length);

    const job = await queue.getJob(`video-${row.id}`);
    expect(job).toBeDefined();
    expect(job?.name).toBe('process-video');
    expect(job?.data).toEqual({ videoId: row.id });
    expect(job?.opts.attempts).toBe(3);

    await expect(
      videosService.completeUpload(ownerId, draft.public_id, {
        parts: [{ part_number: 1, etag: etag! }],
      }),
    ).rejects.toBeInstanceOf(VideoInvalidStateException);
    await expect(
      videosService.requestUploadUrls(ownerId, draft.public_id, [1]),
    ).rejects.toBeInstanceOf(VideoInvalidStateException);

    const metadata = await videosService.findByPublicIdForOwner(
      ownerId,
      draft.public_id,
    );
    expect(metadata.status).toBe(VideoStatus.PROCESSING);
    expect(metadata.title).toBe('Integration Video');
    expect(metadata.size_bytes).toBe(FIXTURE.length);
  });

  it('generates a distinct public URL for every video', async () => {
    const first = await videosService.createDraft(ownerId, {
      title: 'First Video',
      filename: 'first.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1024,
    });
    const second = await videosService.createDraft(ownerId, {
      title: 'Second Video',
      filename: 'second.mp4',
      mime_type: 'video/mp4',
      size_bytes: 2048,
    });

    expect(first.public_id).not.toBe(second.public_id);

    const firstResponse = await videosService.findByPublicIdForOwner(
      ownerId,
      first.public_id,
    );
    const secondResponse = await videosService.findByPublicIdForOwner(
      ownerId,
      second.public_id,
    );
    expect(firstResponse.title).toBe('First Video');
    expect(secondResponse.title).toBe('Second Video');
    expect(firstResponse.id).not.toBe(secondResponse.id);

    const repo = dataSource.getRepository(Video);
    for (const draft of [first, second]) {
      const row = await repo.findOneByOrFail({ public_id: draft.public_id });
      createdStorageKeys.push(row.storage_key);
      if (row.upload_id) {
        await storageService
          .abortMultipartUpload(row.storage_key, row.upload_id)
          .catch(() => undefined);
      }
    }
  });
});
