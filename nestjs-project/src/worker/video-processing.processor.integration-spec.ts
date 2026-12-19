import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { MediaModule } from '../media/media.module';
import { QueueModule } from '../queue/queue.module';
import {
  JOBS,
  QUEUES,
  type ProcessVideoJobData,
} from '../queue/queue.constants';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';

jest.setTimeout(60000);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const sample = readFileSync(join(__dirname, '../test/fixtures/sample.mp4'));

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 30000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe('VideoProcessingProcessor (integration: DB + storage + Redis + ffmpeg)', () => {
  let module: TestingModule;
  let storage: StorageService;
  let queue: Queue<ProcessVideoJobData>;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let channelId: string;
  const keys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot({
          ...createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        }),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
        QueueModule,
        MediaModule,
      ],
      providers: [VideoProcessingProcessor],
    }).compile();
    await module.init(); // starts the real BullMQ worker
    storage = module.get(StorageService);
    queue = module.get<Queue<ProcessVideoJobData>>(
      getQueueToken(QUEUES.VIDEO_PROCESSING),
    );
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'worker@example.com', password: 'x' });
    const channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'w', nickname: 'worker-c', user_id: user.id });
    channelId = channel.id;
  });

  async function seed(body: Buffer, status = VideoStatus.PROCESSING) {
    const id = randomUUID();
    const storageKey = `videos/${id}/original.mp4`;
    keys.push(storageKey, `videos/${id}/thumbnail.jpg`);
    await storage.putObject(storageKey, body, 'video/mp4');
    return videos.save({
      id,
      public_id: id.slice(0, 11),
      channel_id: channelId,
      status,
      original_filename: 'a.mp4',
      content_type: 'video/mp4',
      size_bytes: body.length,
      storage_key: storageKey,
    });
  }

  const enqueue = (videoId: string, backoffMs = 50) =>
    queue.add(
      JOBS.PROCESS_VIDEO,
      { videoId },
      {
        jobId: videoId,
        attempts: 3,
        backoff: { type: 'exponential', delay: backoffMs },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

  const reload = (id: string) => videos.findOneByOrFail({ id });

  it('should take a valid video from PROCESSING to READY with duration, metadata and thumbnail', async () => {
    const video = await seed(sample);

    await enqueue(video.id);
    const row = await waitFor(
      () => reload(video.id),
      (v) => v.status !== VideoStatus.PROCESSING,
    );

    expect(row.status).toBe(VideoStatus.READY);
    expect(row.duration_seconds).toBeCloseTo(3, 0);
    expect(row.metadata).toMatchObject({ video: { codec: 'h264' } });
    expect(row.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);
    const head = await storage.headObject(row.thumbnail_key as string);
    expect(head?.contentLength).toBeGreaterThan(0);
  });

  it('should end ERROR processing_failed for a corrupted file, after all 3 attempts', async () => {
    const video = await seed(Buffer.from('this is not a video at all'));

    const job = await enqueue(video.id);
    const row = await waitFor(
      () => reload(video.id),
      (v) => v.status !== VideoStatus.PROCESSING,
    );

    expect(row.status).toBe(VideoStatus.ERROR);
    expect(row.error_reason).toBe('processing_failed');
    expect(job.opts.attempts).toBe(3);
    expect(row.thumbnail_key).toBeNull();
  });

  it('should keep PROCESSING between failed attempts', async () => {
    const video = await seed(Buffer.from('not a video'));

    await enqueue(video.id, 1500); // long backoff: observe the intermediate state
    await waitFor(
      async () => (await queue.getJob(video.id))?.attemptsMade ?? 0,
      (attempts) => attempts >= 1,
    );

    expect((await reload(video.id)).status).toBe(VideoStatus.PROCESSING);
    await waitFor(
      () => reload(video.id),
      (v) => v.status !== VideoStatus.PROCESSING,
    );
  });

  it('should not touch a video that is already READY when its job runs again', async () => {
    const video = await seed(sample, VideoStatus.READY);
    const before = await reload(video.id);

    await enqueue(video.id);
    await new Promise((r) => setTimeout(r, 1500));

    const after = await reload(video.id);
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
    expect(
      await storage.headObject(`videos/${video.id}/thumbnail.jpg`),
    ).toBeNull();
  });
});
