import { registerAs } from '@nestjs/config';

function toNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export default registerAs('queue', () => ({
  redisHost: process.env.REDIS_HOST ?? 'redis',
  redisPort: toNumber(process.env.REDIS_PORT, 6379),
  videoQueueName: process.env.VIDEO_QUEUE_NAME ?? 'video-processing',
}));
