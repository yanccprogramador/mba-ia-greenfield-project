import { readFileSync } from 'node:fs';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import {
  videoSourceKey,
  videoThumbnailKey,
} from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Video } from './entities/video.entity';
import { VideoProcessorService } from './video-processor.service';
import { VideoStatus } from './videos.constants';
import { VideosRepository } from './videos.repository';
import { generatePublicId } from './public-id.util';

jest.setTimeout(60000);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const FIXTURE = readFileSync('test/fixtures/sample.mp4');

describe('VideoProcessorService (integration with DB, MinIO and FFmpeg)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videosRepository: VideosRepository;
  let storageService: StorageService;
  let processorService: VideoProcessorService;
  let channelId: string;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [VideosRepository, VideoProcessorService],
    }).compile();
    await module.init();

    dataSource = module.get(DataSource);
    videosRepository = module.get(VideosRepository);
    storageService = module.get(StorageService);
    processorService = module.get(VideoProcessorService);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save(
      dataSource.getRepository(User).create({
        email: `processor-${Date.now()}-${Math.random()}@example.com`,
        password: 'hashed',
        is_confirmed: true,
      }),
    );
    const channel = await dataSource.getRepository(Channel).save(
      dataSource.getRepository(Channel).create({
        name: 'Processor Channel',
        nickname: `proc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
        user_id: user.id,
        description: null,
      }),
    );
    channelId = channel.id;
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      try {
        await storageService.deleteObject(key);
      } catch {
        // already gone
      }
    }
    await cleanAllTables(dataSource);
    await module.close();
  });

  async function createProcessingVideo(): Promise<Video> {
    const video = await videosRepository.save(
      videosRepository.create({
        public_id: generatePublicId(),
        channel_id: channelId,
        title: 'Processor Video',
        status: VideoStatus.PROCESSING,
        storage_key: `pending-${Date.now()}`,
        mime_type: 'video/mp4',
        size_bytes: FIXTURE.length,
      }),
    );
    video.storage_key = videoSourceKey(channelId, video.id);
    await videosRepository.save(video);
    createdKeys.push(video.storage_key, videoThumbnailKey(video.id));
    return video;
  }

  it('processes a real MP4 fixture into ready metadata and a JPEG thumbnail', async () => {
    const video = await createProcessingVideo();
    await storageService.putObject(video.storage_key, FIXTURE, 'video/mp4');

    await processorService.processVideo(video.id, {
      attempt: 1,
      maxAttempts: 3,
    });

    const loaded = await videosRepository.findById(video.id);
    expect(loaded?.status).toBe(VideoStatus.READY);
    expect(loaded?.thumbnail_key).toBe(videoThumbnailKey(video.id));
    expect(loaded?.duration_seconds).toBeGreaterThan(1);
    expect(loaded?.duration_seconds).toBeLessThan(1.5);
    expect(loaded?.width).toBe(64);
    expect(loaded?.height).toBe(64);
    expect(loaded?.metadata).toMatchObject({
      video_codec: 'h264',
      has_audio: false,
    });
    expect(loaded?.error_message).toBeNull();

    const thumbnail = await storageService.getObject(loaded!.thumbnail_key!);
    const chunks: Buffer[] = [];
    for await (const chunk of thumbnail.body as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
  });

  it('leaves the video processing on non-final failures and marks error when attempts are exhausted', async () => {
    const video = await createProcessingVideo();
    await storageService.putObject(
      video.storage_key,
      Buffer.from('corrupt video bytes'),
      'video/mp4',
    );

    await expect(
      processorService.processVideo(video.id, {
        attempt: 1,
        maxAttempts: 3,
      }),
    ).rejects.toThrow();

    let loaded = await videosRepository.findById(video.id);
    expect(loaded?.status).toBe(VideoStatus.PROCESSING);
    expect(loaded?.error_message).toBeNull();

    await expect(
      processorService.processVideo(video.id, {
        attempt: 3,
        maxAttempts: 3,
      }),
    ).rejects.toThrow();

    loaded = await videosRepository.findById(video.id);
    expect(loaded?.status).toBe(VideoStatus.ERROR);
    expect(loaded?.error_message).toBeTruthy();
    expect(loaded?.thumbnail_key).toBeNull();
  });

  it('does not reprocess a video that is already ready', async () => {
    const video = await createProcessingVideo();
    video.status = VideoStatus.READY;
    video.duration_seconds = 5;
    video.thumbnail_key = 'existing-thumbnail.jpg';
    await videosRepository.save(video);

    await processorService.processVideo(video.id, {
      attempt: 1,
      maxAttempts: 3,
    });

    const loaded = await videosRepository.findById(video.id);
    expect(loaded?.duration_seconds).toBe(5);
    expect(loaded?.thumbnail_key).toBe('existing-thumbnail.jpg');
  });
});
