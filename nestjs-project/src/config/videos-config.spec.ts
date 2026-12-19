import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import queueConfig from './queue.config';
import storageConfig from './storage.config';
import videosConfig from './videos.config';

const KEYS = [
  'STORAGE_ENDPOINT',
  'STORAGE_PUBLIC_ENDPOINT',
  'STORAGE_REGION',
  'STORAGE_ACCESS_KEY',
  'STORAGE_SECRET_KEY',
  'STORAGE_BUCKET',
  'PRESIGN_TTL_SECONDS',
  'REDIS_HOST',
  'REDIS_PORT',
  'VIDEO_MAX_SIZE_BYTES',
  'VIDEO_PART_SIZE_BYTES',
  'UPLOAD_ABANDON_AFTER_HOURS',
  'SWEEP_INTERVAL_MS',
];

const loadConfigs = async (env: Record<string, string>) => {
  const saved = { ...process.env };
  KEYS.forEach((k) => delete process.env[k]);
  Object.assign(process.env, env);

  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        load: [storageConfig, queueConfig, videosConfig],
      }),
    ],
  }).compile();

  const result = {
    storage: module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    queue: module.get<ConfigType<typeof queueConfig>>(queueConfig.KEY),
    videos: module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY),
  };
  await module.close();
  process.env = saved;
  return result;
};

describe('videos infrastructure configs', () => {
  it('should return the documented limits when only required vars are set', async () => {
    const { videos } = await loadConfigs({
      STORAGE_ENDPOINT: 'http://storage:9000',
    });

    expect(videos).toEqual({
      maxSizeBytes: 10737418240,
      partSizeBytes: 104857600,
      abandonAfterHours: 48,
      sweepIntervalMs: 3600000,
    });
  });

  it('should expose internal and public endpoints as distinct values', async () => {
    const { storage } = await loadConfigs({
      STORAGE_ENDPOINT: 'http://storage:9000',
      STORAGE_PUBLIC_ENDPOINT: 'http://localhost:9000',
    });

    expect(storage.endpoint).toBe('http://storage:9000');
    expect(storage.publicEndpoint).toBe('http://localhost:9000');
  });

  it('should fall back the public endpoint to the internal one', async () => {
    const { storage } = await loadConfigs({
      STORAGE_ENDPOINT: 'http://storage:9000',
    });

    expect(storage.publicEndpoint).toBe('http://storage:9000');
    expect(storage.bucket).toBe('videos');
    expect(storage.presignTtlSeconds).toBe(3600);
  });

  it('should read the queue host and port', async () => {
    const { queue } = await loadConfigs({
      REDIS_HOST: 'redis',
      REDIS_PORT: '6380',
    });

    expect(queue).toEqual({ redisHost: 'redis', redisPort: 6380 });
  });
});
