import { envValidationSchema } from './env.validation';

const baseEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_ENDPOINT: 'http://storage:9000',
  STORAGE_ACCESS_KEY: 'key',
  STORAGE_SECRET_KEY: 'secret',
  REDIS_HOST: 'redis',
};

const validate = (env: Record<string, string>) => {
  const result = envValidationSchema.validate(env, {
    allowUnknown: true,
    abortEarly: false,
  });
  return {
    error: result.error,
    value: result.value as Record<string, string | number>,
  };
};

describe('envValidationSchema — videos infrastructure', () => {
  it('should list every missing required storage/queue key at once', () => {
    const { error } = validate({
      DB_USERNAME: 'u',
      DB_PASSWORD: 'p',
      DB_NAME: 'd',
      JWT_SECRET: 's',
      JWT_REFRESH_SECRET: 'r',
    });

    expect(error).toBeDefined();
    expect(error!.message).toContain('STORAGE_ENDPOINT');
    expect(error!.message).toContain('STORAGE_ACCESS_KEY');
    expect(error!.message).toContain('STORAGE_SECRET_KEY');
    expect(error!.message).toContain('REDIS_HOST');
  });

  it('should apply defaults when only required keys are set', () => {
    const { value, error } = validate(baseEnv);

    expect(error).toBeUndefined();
    expect(value.VIDEO_MAX_SIZE_BYTES).toBe(10737418240);
    expect(value.VIDEO_PART_SIZE_BYTES).toBe(104857600);
    expect(value.UPLOAD_ABANDON_AFTER_HOURS).toBe(48);
    expect(value.PRESIGN_TTL_SECONDS).toBe(3600);
    expect(value.SWEEP_INTERVAL_MS).toBe(3600000);
    expect(value.REDIS_PORT).toBe(6379);
    expect(value.STORAGE_BUCKET).toBe('videos');
  });

  it('should default STORAGE_PUBLIC_ENDPOINT to STORAGE_ENDPOINT', () => {
    const { value } = validate(baseEnv);

    expect(value.STORAGE_PUBLIC_ENDPOINT).toBe('http://storage:9000');
  });

  it('should keep a distinct STORAGE_PUBLIC_ENDPOINT when provided', () => {
    const { value, error } = validate({
      ...baseEnv,
      STORAGE_PUBLIC_ENDPOINT: 'http://localhost:9000',
    });

    expect(error).toBeUndefined();
    expect(value.STORAGE_PUBLIC_ENDPOINT).toBe('http://localhost:9000');
  });

  it('should reject VIDEO_PART_SIZE_BYTES below the S3 5 MiB minimum', () => {
    const { error } = validate({
      ...baseEnv,
      VIDEO_PART_SIZE_BYTES: '5242879',
    });

    expect(error).toBeDefined();
    expect(error!.message).toContain('VIDEO_PART_SIZE_BYTES');
  });

  it('should accept VIDEO_PART_SIZE_BYTES of exactly 5 MiB', () => {
    const { error } = validate({
      ...baseEnv,
      VIDEO_PART_SIZE_BYTES: '5242880',
    });

    expect(error).toBeUndefined();
  });
});
