import { registerAs } from '@nestjs/config';

function toNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export default registerAs('storage', () => ({
  endpoint: process.env.STORAGE_ENDPOINT ?? 'http://minio:9000',
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKey: process.env.STORAGE_ACCESS_KEY ?? '',
  secretKey: process.env.STORAGE_SECRET_KEY ?? '',
  bucket: process.env.STORAGE_BUCKET ?? 'streamtube-videos',
  presignExpirationSeconds: toNumber(
    process.env.STORAGE_PRESIGN_EXPIRATION_SECONDS,
    900,
  ),
  partSizeBytes: toNumber(process.env.STORAGE_PART_SIZE_BYTES, 104857600),
  maxVideoSizeBytes: toNumber(process.env.VIDEO_MAX_SIZE_BYTES, 10737418240),
}));
