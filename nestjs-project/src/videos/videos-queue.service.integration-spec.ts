import { Worker } from 'bullmq';
import { Queue } from 'bullmq';
import { VideosQueueService } from './videos-queue.service';

jest.setTimeout(30000);

describe('VideosQueueService (integration with Redis)', () => {
  const connection = {
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
  };
  const queueName = `video-processing-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let service: VideosQueueService;
  let queue: Queue;

  beforeEach(async () => {
    queue = new Queue(queueName, { connection });
    await queue.obliterate({ force: true }).catch(() => undefined);
    service = new VideosQueueService({
      redisHost: connection.host,
      redisPort: connection.port,
      videoQueueName: queueName,
    } as any);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  });

  it('persists a job with the contract options and deduplicates by jobId', async () => {
    const videoId = 'video-123';
    await service.enqueueVideoProcessing(videoId);
    await service.enqueueVideoProcessing(videoId);

    const job = await queue.getJob(`video-${videoId}`);
    expect(job).toBeDefined();
    expect(job?.name).toBe('process-video');
    expect(job?.data).toEqual({ videoId });
    expect(job?.opts).toMatchObject({
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    });

    const jobs = await queue.getJobs([
      'waiting',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    expect(jobs.filter((j) => j.id === `video-${videoId}`)).toHaveLength(1);
  });

  it('is consumed by a BullMQ worker with the videoId payload', async () => {
    let received: string | null = null;
    let worker: Worker | null = null;
    try {
      const processed = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('Timed out waiting for job consumption'));
        }, 10000);

        worker = new Worker(
          queueName,
          (job: { data: { videoId: string } }) => {
            received = job.data.videoId;
            clearTimeout(timeout);
            resolve();
            return Promise.resolve();
          },
          { connection, concurrency: 1 },
        );
        worker.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });

        void service.enqueueVideoProcessing('video-consumer').catch((err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });

      await processed;
      expect(received).toBe('video-consumer');
    } finally {
      if (worker) {
        await (worker as Worker).close();
      }
    }
  });
});
