import { DataSource, QueryFailedError } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { generatePublicId } from '../public-id.util';
import { Video } from './video.entity';
import { VideoStatus } from '../videos.constants';

const ALL_ENTITIES = [User, Channel, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let channelId: string;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save(
      dataSource.getRepository(User).create({
        email: `video-entity-${Date.now()}-${Math.random()}@example.com`,
        password: 'hashed',
        is_confirmed: true,
      }),
    );
    const channel = await dataSource.getRepository(Channel).save(
      dataSource.getRepository(Channel).create({
        name: 'Entity Channel',
        nickname: `nick_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
        user_id: user.id,
        description: null,
      }),
    );
    channelId = channel.id;
  });

  afterAll(async () => {
    await cleanAllTables(dataSource);
    await dataSource.destroy();
  });

  function buildVideo(overrides: Partial<Video> = {}): Video {
    const repo = dataSource.getRepository(Video);
    return repo.create({
      public_id: generatePublicId(),
      channel_id: channelId,
      title: 'Entity Video',
      storage_key: 'videos/channel/video/source',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      ...overrides,
    });
  }

  it('persists a video with draft defaults and bigint size as a number', async () => {
    const repo = dataSource.getRepository(Video);
    const saved = await repo.save(
      buildVideo({ size_bytes: 10737418240, public_id: 'AbCdEfGhIjKl' }),
    );

    const loaded = await repo.findOneByOrFail({ id: saved.id });
    expect(loaded.status).toBe(VideoStatus.DRAFT);
    expect(loaded.thumbnail_key).toBeNull();
    expect(loaded.upload_id).toBeNull();
    expect(loaded.duration_seconds).toBeNull();
    expect(loaded.width).toBeNull();
    expect(loaded.height).toBeNull();
    expect(loaded.metadata).toBeNull();
    expect(loaded.error_message).toBeNull();
    expect(typeof loaded.size_bytes).toBe('number');
    expect(loaded.size_bytes).toBe(10737418240);

    const withChannel = await repo.findOne({
      where: { id: saved.id },
      relations: ['channel'],
    });
    expect(withChannel?.channel.id).toBe(channelId);
  });

  it('rejects duplicate public_id values', async () => {
    const repo = dataSource.getRepository(Video);
    await repo.save(buildVideo({ public_id: 'DuplicAtE123' }));

    let caught: unknown;
    try {
      await repo.save(buildVideo({ public_id: 'DuplicAtE123' }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(QueryFailedError);
    expect((caught as any).code).toBe('23505');
    expect((caught as any).detail).toContain('public_id');
  });

  it('rejects an unknown channel_id foreign key', async () => {
    const repo = dataSource.getRepository(Video);
    let caught: unknown;
    try {
      await repo.save(
        buildVideo({
          channel_id: '00000000-0000-4000-8000-000000000000',
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(QueryFailedError);
    expect((caught as any).code).toBe('23503');
  });
});
