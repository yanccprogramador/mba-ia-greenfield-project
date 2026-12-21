import { envValidationSchema } from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_ACCESS_KEY: 'minio',
  STORAGE_SECRET_KEY: 'minio-secret',
};

const validate = (env: Record<string, string>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — storage and queue', () => {
  it('should apply defaults for storage and queue variables', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.STORAGE_ENDPOINT).toBe('http://minio:9000');
    expect(value.STORAGE_REGION).toBe('us-east-1');
    expect(value.STORAGE_BUCKET).toBe('streamtube-videos');
    expect(value.STORAGE_PRESIGN_EXPIRATION_SECONDS).toBe(900);
    expect(value.STORAGE_PART_SIZE_BYTES).toBe(104857600);
    expect(value.VIDEO_MAX_SIZE_BYTES).toBe(10737418240);
    expect(value.REDIS_HOST).toBe('redis');
    expect(value.REDIS_PORT).toBe(6379);
    expect(value.VIDEO_QUEUE_NAME).toBe('video-processing');
  });

  it('should reject missing STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY', () => {
    const base = {
      ...requiredEnv,
      STORAGE_ACCESS_KEY: '',
      STORAGE_SECRET_KEY: '',
    };
    const { error } = envValidationSchema.validate(base, {
      allowUnknown: true,
      abortEarly: false,
    });
    expect(error).toBeDefined();
    expect(error!.message).toContain('STORAGE_ACCESS_KEY');
    expect(error!.message).toContain('STORAGE_SECRET_KEY');
  });

  it('should coerce numeric storage and queue variables', () => {
    const { value, error } = validate({
      STORAGE_PRESIGN_EXPIRATION_SECONDS: '120',
      STORAGE_PART_SIZE_BYTES: '8388608',
      VIDEO_MAX_SIZE_BYTES: '1048576',
      REDIS_PORT: '6380',
    });
    expect(error).toBeUndefined();
    expect(value.STORAGE_PRESIGN_EXPIRATION_SECONDS).toBe(120);
    expect(value.STORAGE_PART_SIZE_BYTES).toBe(8388608);
    expect(value.VIDEO_MAX_SIZE_BYTES).toBe(1048576);
    expect(value.REDIS_PORT).toBe(6380);
  });

  it('should reject a storage part size below 5MB', () => {
    const { error } = validate({ STORAGE_PART_SIZE_BYTES: '1024' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('STORAGE_PART_SIZE_BYTES');
  });
});
