import { Queue } from 'bullmq';
import { VideosQueueService } from './videos-queue.service';

jest.mock('bullmq', () => ({ Queue: jest.fn() }));

const QueueMock = Queue as unknown as jest.Mock;

describe('VideosQueueService (unit)', () => {
  beforeEach(() => {
    QueueMock.mockReset();
  });

  it('creates the queue with the configured connection and enqueues process-video jobs', async () => {
    const add = jest.fn().mockResolvedValue({ id: 'video-abc' });
    const close = jest.fn().mockResolvedValue(undefined);
    QueueMock.mockImplementation(() => ({ add, close }));

    const service = new VideosQueueService({
      redisHost: 'redis',
      redisPort: 6379,
      videoQueueName: 'video-processing',
    } as any);

    await service.enqueueVideoProcessing('abc');

    expect(QueueMock).toHaveBeenCalledWith('video-processing', {
      connection: { host: 'redis', port: 6379 },
    });
    expect(add).toHaveBeenCalledWith(
      'process-video',
      { videoId: 'abc' },
      {
        jobId: 'video-abc',
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );

    await service.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
