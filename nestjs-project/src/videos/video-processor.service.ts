import { Inject, Injectable, Logger } from '@nestjs/common';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageService } from '../storage/storage.service';
import { videoThumbnailKey } from '../storage/storage.constants';
import { VideoStatus } from './videos.constants';
import { generateThumbnail, probeVideo } from './media-tools';
import { VideosRepository } from './videos.repository';

export interface ProcessingAttemptContext {
  attempt: number;
  maxAttempts: number;
}

@Injectable()
export class VideoProcessorService {
  private readonly logger = new Logger(VideoProcessorService.name);

  constructor(
    private readonly videosRepository: VideosRepository,
    @Inject(StorageService) private readonly storageService: StorageService,
  ) {}

  async processVideo(
    videoId: string,
    context: ProcessingAttemptContext,
  ): Promise<void> {
    const video = await this.videosRepository.findById(videoId);
    if (!video) {
      this.logger.warn(`Video ${videoId} not found; skipping job`);
      return;
    }

    if (video.status === VideoStatus.READY) {
      this.logger.log(`Video ${videoId} is already ready; skipping job`);
      return;
    }

    if (video.status !== VideoStatus.PROCESSING) {
      this.logger.warn(
        `Video ${videoId} is in status "${video.status}"; skipping job`,
      );
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'streamtube-'));
    try {
      const sourcePath = join(workDir, 'source');
      const thumbnailPath = join(workDir, 'thumbnail.jpg');

      await this.storageService.downloadToFile(video.storage_key, sourcePath);
      const probe = await probeVideo(sourcePath);
      await generateThumbnail(sourcePath, thumbnailPath, probe.durationSeconds);

      const thumbnailBuffer = await readFile(thumbnailPath);
      const thumbnailKey = videoThumbnailKey(video.id);
      await this.storageService.putObject(
        thumbnailKey,
        thumbnailBuffer,
        'image/jpeg',
      );

      video.status = VideoStatus.READY;
      video.thumbnail_key = thumbnailKey;
      video.duration_seconds = probe.durationSeconds;
      video.width = probe.width;
      video.height = probe.height;
      video.metadata = probe.metadata;
      video.error_message = null;
      await this.videosRepository.save(video);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to process video ${videoId} (attempt ${context.attempt}/${context.maxAttempts}): ${message}`,
      );

      if (context.attempt >= context.maxAttempts) {
        try {
          video.status = VideoStatus.ERROR;
          video.error_message = message.slice(0, 1000);
          await this.videosRepository.save(video);
        } catch (saveError) {
          const saveMessage =
            saveError instanceof Error ? saveError.message : String(saveError);
          this.logger.error(
            `Failed to persist error status for video ${videoId}: ${saveMessage}`,
          );
        }
      }

      throw error;
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Failed to remove temp directory ${workDir}: ${message}`,
        );
      });
    }
  }
}
