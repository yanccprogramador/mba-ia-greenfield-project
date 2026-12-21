import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Video } from './entities/video.entity';
import { VideoProcessorService } from './video-processor.service';
import { VideoStatus } from './videos.constants';

jest.mock('./media-tools', () => ({
  probeVideo: jest.fn(),
  generateThumbnail: jest.fn(),
}));

import { generateThumbnail, probeVideo } from './media-tools';

const probeVideoMock = probeVideo as jest.Mock;
const generateThumbnailMock = generateThumbnail as jest.Mock;

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-id',
    public_id: 'AbCdEfGhIjKl',
    channel_id: 'channel-1',
    title: 'Video',
    description: null,
    status: VideoStatus.PROCESSING,
    storage_key: 'videos/channel-1/video-id/source',
    thumbnail_key: null,
    upload_id: null,
    mime_type: 'video/mp4',
    size_bytes: 1000,
    duration_seconds: null,
    width: null,
    height: null,
    metadata: null,
    error_message: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as Video;
}

function setup(video: Video | null = makeVideo()) {
  const repository = {
    findById: jest.fn().mockResolvedValue(video),
    save: jest.fn(async (v: Video) => v),
  };
  const storage = {
    downloadToFile: jest.fn().mockResolvedValue(undefined),
    putObject: jest.fn().mockResolvedValue(undefined),
  };
  const service = new VideoProcessorService(repository as any, storage as any);
  return { service, repository, storage };
}

describe('VideoProcessorService (unit)', () => {
  beforeEach(() => {
    probeVideoMock.mockReset();
    generateThumbnailMock.mockReset();
  });

  it('does nothing when the video is missing', async () => {
    const { service, repository, storage } = setup(null);

    await service.processVideo('missing', { attempt: 1, maxAttempts: 3 });

    expect(repository.save).not.toHaveBeenCalled();
    expect(storage.downloadToFile).not.toHaveBeenCalled();
  });

  it('skips processing when the video is already ready', async () => {
    const video = makeVideo({ status: VideoStatus.READY });
    const { service, repository, storage } = setup(video);

    await service.processVideo(video.id, { attempt: 1, maxAttempts: 3 });

    expect(repository.save).not.toHaveBeenCalled();
    expect(storage.downloadToFile).not.toHaveBeenCalled();
  });

  it('skips processing when the video is not in processing state', async () => {
    const video = makeVideo({ status: VideoStatus.DRAFT });
    const { service, repository, storage } = setup(video);

    await service.processVideo(video.id, { attempt: 1, maxAttempts: 3 });

    expect(repository.save).not.toHaveBeenCalled();
    expect(storage.downloadToFile).not.toHaveBeenCalled();
  });

  it('downloads, probes, generates thumbnail, uploads it and persists ready state', async () => {
    const video = makeVideo();
    const { service, repository, storage } = setup(video);
    let workDir = '';
    storage.downloadToFile.mockImplementation(
      async (_key: string, dest: string) => {
        workDir = dirname(dest);
      },
    );
    probeVideoMock.mockResolvedValue({
      durationSeconds: 1.2,
      width: 64,
      height: 64,
      metadata: { video_codec: 'h264', has_audio: true },
    });
    generateThumbnailMock.mockImplementation(
      async (_source: string, output: string) => {
        await writeFile(output, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      },
    );

    await service.processVideo(video.id, { attempt: 1, maxAttempts: 3 });

    expect(storage.putObject).toHaveBeenCalledWith(
      'thumbnails/video-id.jpg',
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      'image/jpeg',
    );
    expect(video.status).toBe(VideoStatus.READY);
    expect(video.thumbnail_key).toBe('thumbnails/video-id.jpg');
    expect(video.duration_seconds).toBe(1.2);
    expect(video.width).toBe(64);
    expect(video.height).toBe(64);
    expect(video.metadata).toEqual({ video_codec: 'h264', has_audio: true });
    expect(video.error_message).toBeNull();
    expect(repository.save).toHaveBeenCalledWith(video);
    expect(existsSync(workDir)).toBe(false);
  });

  it('rethrows without changing status below the final attempt and cleans temp files', async () => {
    const video = makeVideo();
    const { service, repository, storage } = setup(video);
    let workDir = '';
    storage.downloadToFile.mockImplementation(
      async (_key: string, dest: string) => {
        workDir = dirname(dest);
        throw new Error('storage hiccup');
      },
    );

    await expect(
      service.processVideo(video.id, { attempt: 1, maxAttempts: 3 }),
    ).rejects.toThrow('storage hiccup');

    expect(video.status).toBe(VideoStatus.PROCESSING);
    expect(repository.save).not.toHaveBeenCalled();
    expect(existsSync(workDir)).toBe(false);
  });

  it('persists truncated error status on the final attempt', async () => {
    const video = makeVideo();
    const { service, repository, storage } = setup(video);
    const longMessage = 'x'.repeat(2000);
    storage.downloadToFile.mockRejectedValue(new Error(longMessage));

    await expect(
      service.processVideo(video.id, { attempt: 3, maxAttempts: 3 }),
    ).rejects.toThrow('x'.repeat(2000));

    expect(video.status).toBe(VideoStatus.ERROR);
    expect(video.error_message).toHaveLength(1000);
    expect(repository.save).toHaveBeenCalledWith(video);
  });
});
