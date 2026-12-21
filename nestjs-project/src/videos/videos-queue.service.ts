import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import {
  VIDEO_PROCESSING_ATTEMPTS,
  VIDEO_PROCESSING_BACKOFF_MS,
  VIDEO_PROCESSING_JOB,
  VIDEO_PROCESSING_REMOVE_ON_COMPLETE,
  VIDEO_PROCESSING_REMOVE_ON_FAIL,
  type VideoProcessingJobData,
} from './videos.constants';

@Injectable()
export class VideosQueueService implements OnModuleDestroy {
  private readonly queue: Queue<VideoProcessingJobData>;

  constructor(
    @Inject(queueConfig.KEY)
    config: ConfigType<typeof queueConfig>,
  ) {
    this.queue = new Queue<VideoProcessingJobData>(config.videoQueueName, {
      connection: { host: config.redisHost, port: config.redisPort },
    });
  }

  async enqueueVideoProcessing(videoId: string): Promise<void> {
    await this.queue.add(
      VIDEO_PROCESSING_JOB,
      { videoId },
      {
        jobId: `video-${videoId}`,
        attempts: VIDEO_PROCESSING_ATTEMPTS,
        backoff: {
          type: 'exponential',
          delay: VIDEO_PROCESSING_BACKOFF_MS,
        },
        removeOnComplete: VIDEO_PROCESSING_REMOVE_ON_COMPLETE,
        removeOnFail: VIDEO_PROCESSING_REMOVE_ON_FAIL,
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
