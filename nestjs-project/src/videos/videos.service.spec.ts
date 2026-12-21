import { Readable } from 'node:stream';
import { QueryFailedError } from 'typeorm';
import {
  InvalidUploadPartsException,
  RangeNotSatisfiableException,
  UploadNotInitializedException,
  VideoForbiddenException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoTooLargeException,
  ChannelNotFoundException,
  InvalidVideoTypeException,
} from '../common/exceptions/domain.exception';
import { Video } from './entities/video.entity';
import { VideoStatus } from './videos.constants';
import { VideosService } from './videos.service';

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    endpoint: 'http://minio:9000',
    region: 'us-east-1',
    accessKey: 'key',
    secretKey: 'secret',
    bucket: 'test-bucket',
    presignExpirationSeconds: 900,
    partSizeBytes: 500,
    maxVideoSizeBytes: 1000,
    ...overrides,
  };
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: 'video-id',
    public_id: 'AbCdEfGhIjKl',
    channel_id: 'channel-1',
    title: 'My Video',
    description: null,
    status: VideoStatus.DRAFT,
    storage_key: 'videos/channel-1/video-id/source',
    thumbnail_key: null,
    upload_id: 'upload-1',
    mime_type: 'video/mp4',
    size_bytes: 1000,
    duration_seconds: null,
    width: null,
    height: null,
    metadata: null,
    error_message: null,
    created_at: createdAt,
    updated_at: createdAt,
    ...overrides,
  } as Video;
}

function makeUniqueCollision(): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error()) as any;
  err.code = '23505';
  err.detail = 'Key (public_id)=(abc) already exists.';
  return err;
}

function setup(configOverrides: Record<string, unknown> = {}) {
  const repository = {
    create: jest.fn((data: Partial<Video>) => ({ ...data }) as Video),
    save: jest.fn(async (video: Video) => ({
      ...video,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    })),
    findById: jest.fn(),
    findByPublicId: jest.fn(),
    existsByPublicId: jest.fn(),
  };
  const channelsService = {
    findByUserId: jest.fn().mockResolvedValue({
      id: 'channel-1',
      user_id: 'user-1',
    }),
  };
  const body = Readable.from(Buffer.from('video-bytes'));
  const storageService = {
    createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
    getPresignedPartUrl: jest
      .fn()
      .mockImplementation(
        async (_key: string, _uploadId: string, partNumber: number) =>
          `http://minio:9000/part/${partNumber}`,
      ),
    completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
    headObject: jest.fn().mockResolvedValue({ contentLength: 1000 }),
    getObject: jest.fn().mockResolvedValue({
      body,
      contentLength: 1000,
      contentType: 'video/mp4',
    }),
    deleteObject: jest.fn().mockResolvedValue(undefined),
  };
  const queueService = {
    enqueueVideoProcessing: jest.fn().mockResolvedValue(undefined),
  };
  const service = new VideosService(
    repository as any,
    channelsService as any,
    storageService as any,
    queueService as any,
    makeConfig(configOverrides) as any,
  );
  return {
    service,
    repository,
    channelsService,
    storageService,
    queueService,
    body,
  };
}

describe('VideosService (unit)', () => {
  describe('createDraft', () => {
    it('throws ChannelNotFoundException when the user has no channel', async () => {
      const { service, channelsService } = setup();
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.createDraft('user-1', {
          title: 'T',
          filename: 'a.mp4',
          mime_type: 'video/mp4',
          size_bytes: 100,
        }),
      ).rejects.toBeInstanceOf(ChannelNotFoundException);
    });

    it('throws InvalidVideoTypeException for non video mime types', async () => {
      const { service, storageService } = setup();

      await expect(
        service.createDraft('user-1', {
          title: 'T',
          filename: 'a.txt',
          mime_type: 'text/plain',
          size_bytes: 100,
        }),
      ).rejects.toBeInstanceOf(InvalidVideoTypeException);
      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('throws VideoTooLargeException above the configured maximum', async () => {
      const { service, storageService } = setup();

      await expect(
        service.createDraft('user-1', {
          title: 'T',
          filename: 'a.mp4',
          mime_type: 'video/mp4',
          size_bytes: 1001,
        }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);
      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('creates a draft, initiates multipart upload and returns upload info', async () => {
      const { service, repository, storageService } = setup();

      const result = await service.createDraft('user-1', {
        title: 'My Video',
        filename: 'video.mp4',
        mime_type: 'video/mp4',
        size_bytes: 1000,
      });

      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.public_id).toMatch(/^[A-Za-z0-9]{12}$/);
      expect(result.url).toBe(`/videos/${result.public_id}`);
      expect(result.upload).toEqual({
        upload_id: 'upload-1',
        part_size_bytes: 500,
        total_parts: 2,
        expires_in_seconds: 900,
      });
      expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
        `videos/channel-1/${result.id}/source`,
        'video/mp4',
      );
      expect(repository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          channel_id: 'channel-1',
          status: VideoStatus.DRAFT,
          upload_id: 'upload-1',
          storage_key: `videos/channel-1/${result.id}/source`,
        }),
      );
    });

    it('retries with a new public id on unique violation', async () => {
      const { service, repository } = setup();
      repository.save
        .mockRejectedValueOnce(makeUniqueCollision())
        .mockImplementationOnce(async (video: Video) => ({
          ...video,
          created_at: new Date(),
          updated_at: new Date(),
        }));

      const result = await service.createDraft('user-1', {
        title: 'My Video',
        filename: 'video.mp4',
        mime_type: 'video/mp4',
        size_bytes: 100,
      });

      expect(repository.save).toHaveBeenCalledTimes(2);
      expect(result.status).toBe(VideoStatus.DRAFT);
    });

    it('rethrows non-unique repository errors', async () => {
      const { service, repository } = setup();
      repository.save.mockRejectedValueOnce(new Error('database down'));

      await expect(
        service.createDraft('user-1', {
          title: 'My Video',
          filename: 'video.mp4',
          mime_type: 'video/mp4',
          size_bytes: 100,
        }),
      ).rejects.toThrow('database down');
    });
  });

  describe('requestUploadUrls', () => {
    it('throws VideoNotFoundException for unknown videos', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(null);

      await expect(
        service.requestUploadUrls('user-1', 'missing', [1]),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it('throws VideoForbiddenException when the channel does not own the video', async () => {
      const { service, repository, channelsService } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());
      channelsService.findByUserId.mockResolvedValue({
        id: 'channel-2',
        user_id: 'user-2',
      });

      await expect(
        service.requestUploadUrls('user-2', 'AbCdEfGhIjKl', [1]),
      ).rejects.toBeInstanceOf(VideoForbiddenException);
    });

    it('throws VideoInvalidStateException when the video is not a draft', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        service.requestUploadUrls('user-1', 'AbCdEfGhIjKl', [1]),
      ).rejects.toBeInstanceOf(VideoInvalidStateException);
    });

    it('throws UploadNotInitializedException when upload_id is missing', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ upload_id: null }),
      );

      await expect(
        service.requestUploadUrls('user-1', 'AbCdEfGhIjKl', [1]),
      ).rejects.toBeInstanceOf(UploadNotInitializedException);
    });

    it.each([
      [[1, 1]],
      [[0]],
      [[3]],
      [[101]],
      [Array.from({ length: 101 }, (_, i) => (i % 2) + 1)],
    ])('throws InvalidUploadPartsException for parts %j', async (parts) => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      await expect(
        service.requestUploadUrls('user-1', 'AbCdEfGhIjKl', parts),
      ).rejects.toBeInstanceOf(InvalidUploadPartsException);
    });

    it('returns presigned URLs for valid part numbers', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      const result = await service.requestUploadUrls(
        'user-1',
        'AbCdEfGhIjKl',
        [2, 1],
      );

      expect(result).toEqual({
        public_id: 'AbCdEfGhIjKl',
        upload_id: 'upload-1',
        part_size_bytes: 500,
        urls: [
          {
            part_number: 2,
            url: 'http://minio:9000/part/2',
            expires_in_seconds: 900,
          },
          {
            part_number: 1,
            url: 'http://minio:9000/part/1',
            expires_in_seconds: 900,
          },
        ],
      });
      expect(storageService.getPresignedPartUrl).toHaveBeenCalledWith(
        'videos/channel-1/video-id/source',
        'upload-1',
        2,
      );
    });
  });

  describe('completeUpload', () => {
    it('completes multipart upload, verifies object and enqueues processing', async () => {
      const { service, repository, storageService, queueService } = setup();
      const video = makeVideo();
      repository.findByPublicId.mockResolvedValue(video);
      repository.save.mockImplementation(async (v: Video) => v);

      const result = await service.completeUpload('user-1', 'AbCdEfGhIjKl', {
        parts: [
          { part_number: 2, etag: '"b"' },
          { part_number: 1, etag: '"a"' },
        ],
      });

      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        video.storage_key,
        'upload-1',
        [
          { partNumber: 1, etag: '"a"' },
          { partNumber: 2, etag: '"b"' },
        ],
      );
      expect(storageService.headObject).toHaveBeenCalledWith(video.storage_key);
      expect(video.status).toBe(VideoStatus.PROCESSING);
      expect(video.upload_id).toBeNull();
      expect(video.size_bytes).toBe(1000);
      expect(queueService.enqueueVideoProcessing).toHaveBeenCalledWith(
        video.id,
      );
      expect(result).toEqual({
        id: video.id,
        public_id: video.public_id,
        status: VideoStatus.PROCESSING,
        url: `/videos/${video.public_id}`,
      });
    });

    it('throws VideoInvalidStateException when not a draft', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        service.completeUpload('user-1', 'AbCdEfGhIjKl', {
          parts: [
            { part_number: 1, etag: '"a"' },
            { part_number: 2, etag: '"b"' },
          ],
        }),
      ).rejects.toBeInstanceOf(VideoInvalidStateException);
    });

    it('throws InvalidUploadPartsException when parts are not contiguous 1..N', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      await expect(
        service.completeUpload('user-1', 'AbCdEfGhIjKl', {
          parts: [
            { part_number: 1, etag: '"a"' },
            { part_number: 3, etag: '"c"' },
          ],
        }),
      ).rejects.toBeInstanceOf(InvalidUploadPartsException);
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('rejects objects exceeding the max size, deletes them and marks the video as error', async () => {
      const { service, repository, storageService, queueService } = setup();
      const video = makeVideo();
      repository.findByPublicId.mockResolvedValue(video);
      storageService.headObject.mockResolvedValue({ contentLength: 1001 });

      await expect(
        service.completeUpload('user-1', 'AbCdEfGhIjKl', {
          parts: [
            { part_number: 1, etag: '"a"' },
            { part_number: 2, etag: '"b"' },
          ],
        }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);

      expect(storageService.deleteObject).toHaveBeenCalledWith(
        video.storage_key,
      );
      expect(video.status).toBe(VideoStatus.ERROR);
      expect(video.upload_id).toBeNull();
      expect(video.error_message).toBe(
        'Video exceeds the maximum allowed size',
      );
      expect(queueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });
  });

  describe('findByPublicIdForOwner', () => {
    it('maps the video response including optional thumbnail url', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({
          status: VideoStatus.READY,
          thumbnail_key: 'thumbnails/video-id.jpg',
          duration_seconds: 1.2,
          width: 64,
          height: 64,
          metadata: { video_codec: 'h264' },
        }),
      );

      const result = await service.findByPublicIdForOwner(
        'user-1',
        'AbCdEfGhIjKl',
      );

      expect(result).toMatchObject({
        id: 'video-id',
        public_id: 'AbCdEfGhIjKl',
        status: VideoStatus.READY,
        url: '/videos/AbCdEfGhIjKl',
        stream_url: '/videos/AbCdEfGhIjKl/stream',
        download_url: '/videos/AbCdEfGhIjKl/download',
        thumbnail_url: '/videos/AbCdEfGhIjKl/thumbnail',
        size_bytes: 1000,
        duration_seconds: 1.2,
        metadata: { video_codec: 'h264' },
      });
    });

    it('returns null thumbnail_url before processing generates a thumbnail', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      const result = await service.findByPublicIdForOwner(
        'user-1',
        'AbCdEfGhIjKl',
      );

      expect(result.thumbnail_url).toBeNull();
    });

    it('throws VideoForbiddenException for another owner', async () => {
      const { service, repository, channelsService } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());
      channelsService.findByUserId.mockResolvedValue({
        id: 'channel-2',
        user_id: 'user-2',
      });

      await expect(
        service.findByPublicIdForOwner('user-2', 'AbCdEfGhIjKl'),
      ).rejects.toBeInstanceOf(VideoForbiddenException);
    });
  });

  describe('streaming, download and thumbnail', () => {
    it('returns the full stream for a ready video without Range', async () => {
      const { service, repository, storageService, body } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );

      const result = await service.getStream(
        'user-2',
        'AbCdEfGhIjKl',
        undefined,
      );

      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/channel-1/video-id/source',
        undefined,
      );
      expect(result.stream).toBe(body);
      expect(result.range).toBeNull();
      expect(result.contentLength).toBe(1000);
      expect(result.contentType).toBe('video/mp4');
    });

    it('forwards Range to storage and returns 206 details', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );

      const result = await service.getStream(
        'user-2',
        'AbCdEfGhIjKl',
        'bytes=10-19',
      );

      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/channel-1/video-id/source',
        'bytes=10-19',
      );
      expect(result).toMatchObject({
        range: { start: 10, end: 19 },
        contentLength: 10,
        contentRange: 'bytes 10-19/1000',
      });
    });

    it('throws VideoNotReadyException when streaming a non-ready video', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      await expect(
        service.getStream('user-1', 'AbCdEfGhIjKl', undefined),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
      expect(storageService.getObject).not.toHaveBeenCalled();
    });

    it('rejects unsatisfiable ranges before reading storage', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );

      await expect(
        service.getStream('user-1', 'AbCdEfGhIjKl', 'bytes=5000-'),
      ).rejects.toBeInstanceOf(RangeNotSatisfiableException);
      expect(storageService.getObject).not.toHaveBeenCalled();
    });

    it('builds a sanitized attachment filename for download', async () => {
      const { service, repository, storageService } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({
          status: VideoStatus.READY,
          title: 'Ação / Demo: 1',
          mime_type: 'video/webm',
        }),
      );

      const result = await service.getDownload('user-2', 'AbCdEfGhIjKl');

      expect(result.filename).toBe('Acao_Demo_1.webm');
      expect(result.contentType).toBe('video/webm');
      expect(result.sizeBytes).toBe(1000);
      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/channel-1/video-id/source',
      );
    });

    it('throws VideoNotReadyException when downloading a non-ready video', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(makeVideo());

      await expect(
        service.getDownload('user-1', 'AbCdEfGhIjKl'),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });

    it('returns the thumbnail stream for a ready video with a thumbnail', async () => {
      const { service, repository, storageService, body } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({
          status: VideoStatus.READY,
          thumbnail_key: 'thumbnails/video-id.jpg',
        }),
      );
      storageService.getObject.mockResolvedValue({
        body,
        contentLength: 1234,
        contentType: 'image/jpeg',
      });

      const result = await service.getThumbnail('user-2', 'AbCdEfGhIjKl');

      expect(storageService.getObject).toHaveBeenCalledWith(
        'thumbnails/video-id.jpg',
      );
      expect(result).toEqual({
        stream: body,
        contentType: 'image/jpeg',
        contentLength: 1234,
      });
    });

    it('throws VideoNotReadyException when the thumbnail is missing', async () => {
      const { service, repository } = setup();
      repository.findByPublicId.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY, thumbnail_key: null }),
      );

      await expect(
        service.getThumbnail('user-1', 'AbCdEfGhIjKl'),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });
  });
});
