import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Worker, type Job } from 'bullmq';
import queueConfig from '../config/queue.config';
import { type VideoProcessingJobData } from './videos.constants';
import { VideoProcessorService } from './video-processor.service';

@Injectable()
export class VideoProcessingWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(VideoProcessingWorker.name);
  private worker: Worker<VideoProcessingJobData> | null = null;

  constructor(
    private readonly processorService: VideoProcessorService,
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
  ) {}

  onApplicationBootstrap(): void {
    this.worker = new Worker<VideoProcessingJobData>(
      this.config.videoQueueName,
      async (job: Job<VideoProcessingJobData>) => {
        await this.processorService.processVideo(job.data.videoId, {
          attempt: job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? 1,
        });
      },
      {
        connection: {
          host: this.config.redisHost,
          port: this.config.redisPort,
        },
        concurrency: 1,
      },
    );

    this.worker.on('failed', (job, error) => {
      this.logger.error(
        `Job ${job?.id ?? 'unknown'} failed after ${job?.attemptsMade ?? 0} attempt(s): ${error.message}`,
      );
    });
    this.worker.on('error', (error) => {
      this.logger.error(`Worker error: ${error.message}`);
    });
    this.logger.log(
      `Video worker listening on queue "${this.config.videoQueueName}"`,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
      this.logger.log('Video worker closed');
    }
  }
}
