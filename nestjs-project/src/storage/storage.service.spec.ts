import { Readable } from 'node:stream';
import {
  HeadBucketCommand,
  CreateBucketCommand,
  GetObjectCommand,
  CompleteMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  StorageService,
  type StoredObjectHead,
  type StoredObjectRead,
} from './storage.service';
import { videoSourceKey, videoThumbnailKey } from './storage.constants';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

const getSignedUrlMock = getSignedUrl as jest.Mock;

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    endpoint: 'http://minio:9000',
    region: 'us-east-1',
    accessKey: 'key',
    secretKey: 'secret',
    bucket: 'test-bucket',
    presignExpirationSeconds: 900,
    partSizeBytes: 104857600,
    maxVideoSizeBytes: 10737418240,
    ...overrides,
  };
}

function makeClient() {
  return { send: jest.fn() };
}

describe('StorageService (unit)', () => {
  it('builds channel-scoped source keys and thumbnail keys', () => {
    expect(videoSourceKey('channel-1', 'video-1')).toBe(
      'videos/channel-1/video-1/source',
    );
    expect(videoThumbnailKey('video-1')).toBe('thumbnails/video-1.jpg');
  });

  describe('ensureBucket', () => {
    it('creates the bucket when HeadBucket returns NotFound', async () => {
      const client = makeClient();
      client.send
        .mockRejectedValueOnce(
          Object.assign(new Error('missing'), { name: 'NotFound' }),
        )
        .mockResolvedValueOnce({});
      const service = new StorageService(client as any, makeConfig());

      await service.ensureBucket();

      expect(client.send).toHaveBeenNthCalledWith(
        1,
        expect.any(HeadBucketCommand),
      );
      expect(client.send).toHaveBeenNthCalledWith(
        2,
        expect.any(CreateBucketCommand),
      );
    });

    it('rethrows non-NotFound HeadBucket errors without creating bucket', async () => {
      const client = makeClient();
      client.send.mockRejectedValueOnce(
        Object.assign(new Error('forbidden'), { name: 'Forbidden' }),
      );
      const service = new StorageService(client as any, makeConfig());

      await expect(service.ensureBucket()).rejects.toThrow('forbidden');
      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it('is idempotent when the bucket already exists', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({});
      const service = new StorageService(client as any, makeConfig());

      await expect(service.ensureBucket()).resolves.toBeUndefined();
      expect(client.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('multipart upload', () => {
    it('creates a multipart upload and returns the upload id', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({ UploadId: 'upload-1' });
      const service = new StorageService(client as any, makeConfig());

      await expect(
        service.createMultipartUpload('videos/c/v/source', 'video/mp4'),
      ).resolves.toBe('upload-1');
    });

    it('throws when storage does not return an upload id', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({});
      const service = new StorageService(client as any, makeConfig());

      await expect(
        service.createMultipartUpload('videos/c/v/source', 'video/mp4'),
      ).rejects.toThrow('Storage did not return an upload id');
    });

    it('signs a presigned UploadPart URL with configured expiration', async () => {
      const client = makeClient();
      getSignedUrlMock.mockResolvedValueOnce('http://minio:9000/signed');
      const service = new StorageService(client as any, makeConfig());

      const url = await service.getPresignedPartUrl(
        'videos/c/v/source',
        'upload-1',
        2,
      );

      expect(url).toBe('http://minio:9000/signed');
      expect(getSignedUrlMock).toHaveBeenCalledWith(
        client,
        expect.any(Object),
        { expiresIn: 900 },
      );
      const command = getSignedUrlMock.mock.calls[0][1] as {
        input: {
          Bucket: string;
          Key: string;
          UploadId: string;
          PartNumber: number;
        };
      };
      expect(command.input).toMatchObject({
        Bucket: 'test-bucket',
        Key: 'videos/c/v/source',
        UploadId: 'upload-1',
        PartNumber: 2,
      });
    });

    it('sorts and maps parts when completing a multipart upload', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({});
      const service = new StorageService(client as any, makeConfig());

      await service.completeMultipartUpload('key', 'upload-1', [
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 1, etag: '"etag-1"' },
      ]);

      const command = client.send.mock
        .calls[0][0] as CompleteMultipartUploadCommand;
      expect(command.input).toMatchObject({
        Bucket: 'test-bucket',
        Key: 'key',
        UploadId: 'upload-1',
        MultipartUpload: {
          Parts: [
            { ETag: '"etag-1"', PartNumber: 1 },
            { ETag: '"etag-2"', PartNumber: 2 },
          ],
        },
      });
    });
  });

  describe('object reads and writes', () => {
    it('forwards Range to GetObjectCommand and returns stream metadata', async () => {
      const client = makeClient();
      const body = Readable.from(Buffer.from('data'));
      client.send.mockResolvedValueOnce({
        Body: body,
        ContentLength: 4,
        ContentType: 'video/mp4',
        ContentRange: 'bytes 0-3/10',
        ETag: '"etag"',
      });
      const service = new StorageService(client as any, makeConfig());

      const result = await service.getObject('videos/c/v/source', 'bytes=0-3');

      const command = client.send.mock.calls[0][0] as GetObjectCommand;
      expect(command.input).toMatchObject({
        Bucket: 'test-bucket',
        Key: 'videos/c/v/source',
        Range: 'bytes=0-3',
      });
      expect(result.body).toBe(body);
      expect(result.contentLength).toBe(4);
      expect(result.contentRange).toBe('bytes 0-3/10');
    });

    it('heads an object returning numeric content length', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({
        ContentLength: 123,
        ContentType: 'video/mp4',
        ETag: '"etag"',
      });
      const service = new StorageService(client as any, makeConfig());

      await expect(service.headObject('key')).resolves.toEqual({
        contentLength: 123,
        contentType: 'video/mp4',
        etag: '"etag"',
      } satisfies StoredObjectHead);
    });

    it('downloads an object to a file using streaming pipeline', async () => {
      const client = makeClient();
      const payload = Buffer.from('file contents');
      const expectedRead: StoredObjectRead = {
        body: Readable.from(payload),
        contentLength: payload.length,
      };
      client.send.mockResolvedValueOnce({ Body: expectedRead.body });
      const service = new StorageService(client as any, makeConfig());
      const dir = await mkdtemp(join(tmpdir(), 'storage-unit-'));
      const destination = join(dir, 'downloaded.bin');

      try {
        await service.downloadToFile('key', destination);
        await expect(readFile(destination)).resolves.toEqual(payload);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('deletes an object', async () => {
      const client = makeClient();
      client.send.mockResolvedValueOnce({});
      const service = new StorageService(client as any, makeConfig());

      await service.deleteObject('key');
      expect(client.send).toHaveBeenCalledTimes(1);
    });
  });
});
