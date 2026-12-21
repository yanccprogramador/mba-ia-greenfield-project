import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  ChannelNotFoundException,
  InvalidUploadPartsException,
  InvalidVideoTypeException,
  UploadNotInitializedException,
  VideoForbiddenException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import { videoSourceKey } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import type { CompleteUploadDto } from './dto/complete-upload.dto';
import type { CreateVideoDto } from './dto/create-video.dto';
import type { Video } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import { parseRangeHeader, type ByteRange } from './range.util';
import { VideosQueueService } from './videos-queue.service';
import {
  MAX_PART_NUMBER,
  MAX_PART_URLS_PER_REQUEST,
  VideoStatus,
} from './videos.constants';
import { VideosRepository } from './videos.repository';

const MAX_PUBLIC_ID_ATTEMPTS = 5;

const MIME_EXTENSIONS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/mpeg': 'mpeg',
  'video/ogg': 'ogv',
  'video/3gpp': '3gp',
};

function isUniqueViolationOnColumn(error: unknown, column: string): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const e = error as QueryFailedError & {
    code?: string;
    detail?: string;
    driverError?: { code?: string; detail?: string };
  };
  const code = e.code ?? e.driverError?.code;
  const detail = e.detail ?? e.driverError?.detail;
  return (
    code === '23505' && typeof detail === 'string' && detail.includes(column)
  );
}

function sanitizeFilename(title: string): string {
  const normalized = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const sanitized = normalized
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 100);
  return sanitized || 'video';
}

function extensionForMimeType(mimeType: string): string {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return MIME_EXTENSIONS[base] ?? 'mp4';
}

export interface DraftUploadInfo {
  upload_id: string;
  part_size_bytes: number;
  total_parts: number;
  expires_in_seconds: number;
}

export interface VideoDraftResponse {
  id: string;
  public_id: string;
  title: string;
  status: VideoStatus;
  url: string;
  upload: DraftUploadInfo;
  created_at: Date;
  updated_at: Date;
}

export interface UploadUrlItem {
  part_number: number;
  url: string;
  expires_in_seconds: number;
}

export interface UploadUrlsResponse {
  public_id: string;
  upload_id: string;
  part_size_bytes: number;
  urls: UploadUrlItem[];
}

export interface CompleteUploadResponse {
  id: string;
  public_id: string;
  status: VideoStatus;
  url: string;
}

export interface VideoResponse {
  id: string;
  public_id: string;
  title: string;
  description: string | null;
  status: VideoStatus;
  url: string;
  stream_url: string;
  download_url: string;
  thumbnail_url: string | null;
  mime_type: string;
  size_bytes: number;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  metadata: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface VideoStreamResult {
  stream: Readable;
  contentType: string;
  sizeBytes: number;
  range: ByteRange | null;
  contentLength: number;
  contentRange?: string;
}

export interface VideoDownloadResult {
  stream: Readable;
  contentType: string;
  sizeBytes: number;
  filename: string;
}

export interface VideoThumbnailResult {
  stream: Readable;
  contentType: string;
  contentLength: number;
}

@Injectable()
export class VideosService {
  constructor(
    private readonly videosRepository: VideosRepository,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    private readonly videosQueueService: VideosQueueService,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  async createDraft(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<VideoDraftResponse> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    if (!dto.mime_type.startsWith('video/')) {
      throw new InvalidVideoTypeException();
    }

    if (dto.size_bytes > this.config.maxVideoSizeBytes) {
      throw new VideoTooLargeException();
    }

    const videoId = randomUUID();
    const storageKey = videoSourceKey(channel.id, videoId);
    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      dto.mime_type,
    );

    for (let attempt = 0; attempt < MAX_PUBLIC_ID_ATTEMPTS; attempt++) {
      const publicId = generatePublicId();
      const video = this.videosRepository.create({
        id: videoId,
        public_id: publicId,
        channel_id: channel.id,
        title: dto.title,
        description: null,
        status: VideoStatus.DRAFT,
        storage_key: storageKey,
        thumbnail_key: null,
        upload_id: uploadId,
        mime_type: dto.mime_type,
        size_bytes: dto.size_bytes,
        duration_seconds: null,
        width: null,
        height: null,
        metadata: null,
        error_message: null,
      });

      try {
        const saved = await this.videosRepository.save(video);
        const totalParts = this.totalPartsForSize(saved.size_bytes);
        return {
          id: saved.id,
          public_id: saved.public_id,
          title: saved.title,
          status: saved.status,
          url: `/videos/${saved.public_id}`,
          upload: {
            upload_id: uploadId,
            part_size_bytes: this.config.partSizeBytes,
            total_parts: totalParts,
            expires_in_seconds: this.config.presignExpirationSeconds,
          },
          created_at: saved.created_at,
          updated_at: saved.updated_at,
        };
      } catch (error) {
        if (!isUniqueViolationOnColumn(error, 'public_id')) {
          throw error;
        }
      }
    }

    throw new Error('Public id conflict could not be resolved after retries');
  }

  async requestUploadUrls(
    userId: string,
    publicId: string,
    partNumbers: number[],
  ): Promise<UploadUrlsResponse> {
    const video = await this.findOwnedVideoOrThrow(userId, publicId);

    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStateException();
    }
    if (!video.upload_id) {
      throw new UploadNotInitializedException();
    }

    const totalParts = this.totalPartsForSize(video.size_bytes);
    if (
      partNumbers.length === 0 ||
      partNumbers.length > MAX_PART_URLS_PER_REQUEST ||
      new Set(partNumbers).size !== partNumbers.length
    ) {
      throw new InvalidUploadPartsException();
    }
    for (const partNumber of partNumbers) {
      if (
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > totalParts ||
        partNumber > MAX_PART_NUMBER
      ) {
        throw new InvalidUploadPartsException();
      }
    }

    const uploadId = video.upload_id;
    const urls = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storageService.getPresignedPartUrl(
          video.storage_key,
          uploadId,
          partNumber,
        ),
        expires_in_seconds: this.config.presignExpirationSeconds,
      })),
    );

    return {
      public_id: video.public_id,
      upload_id: uploadId,
      part_size_bytes: this.config.partSizeBytes,
      urls,
    };
  }

  async completeUpload(
    userId: string,
    publicId: string,
    dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponse> {
    const video = await this.findOwnedVideoOrThrow(userId, publicId);

    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStateException();
    }
    if (!video.upload_id) {
      throw new UploadNotInitializedException();
    }

    const totalParts = this.totalPartsForSize(video.size_bytes);
    const sortedParts = [...dto.parts].sort(
      (a, b) => a.part_number - b.part_number,
    );
    const validParts =
      sortedParts.length === totalParts &&
      sortedParts.every((part, index) => part.part_number === index + 1);
    if (!validParts) {
      throw new InvalidUploadPartsException();
    }

    const uploadId = video.upload_id;
    await this.storageService.completeMultipartUpload(
      video.storage_key,
      uploadId,
      sortedParts.map((part) => ({
        partNumber: part.part_number,
        etag: part.etag,
      })),
    );

    const head = await this.storageService.headObject(video.storage_key);
    if (head.contentLength > this.config.maxVideoSizeBytes) {
      await this.storageService.deleteObject(video.storage_key);
      video.status = VideoStatus.ERROR;
      video.upload_id = null;
      video.error_message = 'Video exceeds the maximum allowed size';
      await this.videosRepository.save(video);
      throw new VideoTooLargeException();
    }

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    video.size_bytes = head.contentLength;
    video.error_message = null;
    await this.videosRepository.save(video);
    await this.videosQueueService.enqueueVideoProcessing(video.id);

    return {
      id: video.id,
      public_id: video.public_id,
      status: video.status,
      url: `/videos/${video.public_id}`,
    };
  }

  async findByPublicIdForOwner(
    userId: string,
    publicId: string,
  ): Promise<VideoResponse> {
    const video = await this.findOwnedVideoOrThrow(userId, publicId);
    return this.toVideoResponse(video);
  }

  async getStream(
    userId: string,
    publicId: string,
    rangeHeader: string | undefined,
  ): Promise<VideoStreamResult> {
    void userId;
    const video = await this.findVideoOrThrow(publicId);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }

    const range = parseRangeHeader(rangeHeader, video.size_bytes);
    const object = await this.storageService.getObject(
      video.storage_key,
      range ? `bytes=${range.start}-${range.end}` : undefined,
    );

    if (range) {
      return {
        stream: object.body,
        contentType: video.mime_type,
        sizeBytes: video.size_bytes,
        range,
        contentLength: range.end - range.start + 1,
        contentRange: `bytes ${range.start}-${range.end}/${video.size_bytes}`,
      };
    }

    return {
      stream: object.body,
      contentType: video.mime_type,
      sizeBytes: video.size_bytes,
      range: null,
      contentLength: video.size_bytes,
    };
  }

  async getDownload(
    userId: string,
    publicId: string,
  ): Promise<VideoDownloadResult> {
    void userId;
    const video = await this.findVideoOrThrow(publicId);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }

    const object = await this.storageService.getObject(video.storage_key);
    const extension = extensionForMimeType(video.mime_type);
    const filename = `${sanitizeFilename(video.title)}.${extension}`;
    return {
      stream: object.body,
      contentType: video.mime_type,
      sizeBytes: video.size_bytes,
      filename,
    };
  }

  async getThumbnail(
    userId: string,
    publicId: string,
  ): Promise<VideoThumbnailResult> {
    void userId;
    const video = await this.findVideoOrThrow(publicId);
    if (video.status !== VideoStatus.READY || !video.thumbnail_key) {
      throw new VideoNotReadyException();
    }

    const object = await this.storageService.getObject(video.thumbnail_key);
    return {
      stream: object.body,
      contentType: 'image/jpeg',
      contentLength: object.contentLength,
    };
  }

  private totalPartsForSize(sizeBytes: number): number {
    return Math.max(1, Math.ceil(sizeBytes / this.config.partSizeBytes));
  }

  private async findVideoOrThrow(publicId: string): Promise<Video> {
    const video = await this.videosRepository.findByPublicId(publicId);
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private async findOwnedVideoOrThrow(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findVideoOrThrow(publicId);
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new VideoForbiddenException();
    }
    return video;
  }

  private toVideoResponse(video: Video): VideoResponse {
    const base = `/videos/${video.public_id}`;
    return {
      id: video.id,
      public_id: video.public_id,
      title: video.title,
      description: video.description,
      status: video.status,
      url: base,
      stream_url: `${base}/stream`,
      download_url: `${base}/download`,
      thumbnail_url: video.thumbnail_key ? `${base}/thumbnail` : null,
      mime_type: video.mime_type,
      size_bytes: video.size_bytes,
      duration_seconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      metadata: video.metadata,
      error_message: video.error_message,
      created_at: video.created_at,
      updated_at: video.updated_at,
    };
  }
}
