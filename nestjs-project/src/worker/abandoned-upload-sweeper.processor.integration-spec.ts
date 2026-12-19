import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import authConfig from '../config/auth.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { JOBS, QUEUES, SWEEPER_SCHEDULER_ID } from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideosModule } from '../videos/videos.module';
import { VideosService } from '../videos/videos.service';
import { AbandonedUploadSweeperProcessor } from './abandoned-upload-sweeper.processor';
import { SweeperSchedulerService } from './sweeper-scheduler.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const HOUR = 3_600_000;

describe('AbandonedUploadSweeperProcessor (integration: DB + storage + Redis)', () => {
  let module: TestingModule;
  let sweeper: AbandonedUploadSweeperProcessor;
  let storage: StorageService;
  let videosService: VideosService;
  let maintenanceQueue: Queue;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let userId: string;
  let channelId: string;
  let s3: S3Client;

  beforeAll(async () => {
    process.env.STORAGE_PUBLIC_ENDPOINT = process.env.STORAGE_ENDPOINT;
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [authConfig, storageConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot({
          ...createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        }),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
        QueueModule,
        VideosModule,
      ],
      providers: [AbandonedUploadSweeperProcessor, SweeperSchedulerService],
    }).compile();
    sweeper = module.get(AbandonedUploadSweeperProcessor);
    storage = module.get(StorageService);
    videosService = module.get(VideosService);
    maintenanceQueue = module.get<Queue>(
      getQueueToken(QUEUES.VIDEO_MAINTENANCE),
    );
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
    s3 = new S3Client({
      endpoint: process.env.STORAGE_ENDPOINT,
      region: process.env.STORAGE_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.STORAGE_ACCESS_KEY as string,
        secretAccessKey: process.env.STORAGE_SECRET_KEY as string,
      },
    });
  });

  afterAll(async () => {
    await maintenanceQueue.removeJobScheduler(SWEEPER_SCHEDULER_ID);
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'sweep@example.com', password: 'x' });
    userId = user.id;
    const channel = await dataSource
      .getRepository(Channel)
      .save({ name: 's', nickname: 'sweep-c', user_id: user.id });
    channelId = channel.id;
  });

  async function seedDraft(hoursAgo: number): Promise<Video> {
    const id = randomUUID();
    const key = `videos/${id}/original.mp4`;
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    return videos.save({
      id,
      public_id: id.slice(0, 11),
      channel_id: channelId,
      status: VideoStatus.DRAFT,
      original_filename: 'a.mp4',
      content_type: 'video/mp4',
      size_bytes: 1000,
      storage_key: key,
      upload_id: uploadId,
      last_activity_at: new Date(Date.now() - hoursAgo * HOUR),
    });
  }

  async function openUploadIds(): Promise<string[]> {
    const listed = await s3.send(
      new ListMultipartUploadsCommand({
        Bucket: process.env.STORAGE_BUCKET ?? 'videos',
      }),
    );
    return (listed.Uploads ?? []).map((u) => u.UploadId as string);
  }

  it('should expire a 49h-old DRAFT and remove its multipart from the storage', async () => {
    const old = await seedDraft(49);
    expect(await openUploadIds()).toContain(old.upload_id);

    const result = await sweeper.sweep(new Date());

    const row = await videos.findOneByOrFail({ id: old.id });
    expect(row.status).toBe(VideoStatus.ERROR);
    expect(row.error_reason).toBe('upload_abandoned');
    expect(row.upload_id).toBeNull();
    expect(await openUploadIds()).not.toContain(old.upload_id);
    expect(result.swept).toBe(1);
  });

  it('should preserve a 1h-old DRAFT and its multipart', async () => {
    const recent = await seedDraft(1);

    await sweeper.sweep(new Date());

    expect((await videos.findOneByOrFail({ id: recent.id })).status).toBe(
      VideoStatus.DRAFT,
    );
    expect(await openUploadIds()).toContain(recent.upload_id);
    await storage.abortMultipartUpload(
      recent.storage_key,
      recent.upload_id as string,
    );
  });

  it('should be harmless when run twice', async () => {
    await seedDraft(60);

    const first = await sweeper.sweep(new Date());
    const second = await sweeper.sweep(new Date());

    expect(first.swept).toBe(1);
    expect(second).toEqual({ swept: 0, failed: 0 });
  });

  it('should tolerate a multipart that no longer exists in the storage', async () => {
    const old = await seedDraft(60);
    await storage.abortMultipartUpload(
      old.storage_key,
      old.upload_id as string,
    );

    const result = await sweeper.sweep(new Date());

    expect(result.swept).toBe(1);
    expect((await videos.findOneByOrFail({ id: old.id })).status).toBe(
      VideoStatus.ERROR,
    );
  });

  it('should answer a late complete on a swept video with VIDEO_INVALID_STATE (409)', async () => {
    const old = await seedDraft(60);
    await sweeper.sweep(new Date());

    await expect(
      videosService.completeUpload(userId, old.id, {
        parts: [{ partNumber: 1, etag: 'x' }],
      }),
    ).rejects.toMatchObject({ errorCode: 'VIDEO_INVALID_STATE' });
  });

  it('should leave exactly one scheduler after bootstrapping twice', async () => {
    const scheduler = module.get(SweeperSchedulerService);

    await scheduler.onApplicationBootstrap();
    await scheduler.onApplicationBootstrap();

    const schedulers = await maintenanceQueue.getJobSchedulers();
    expect(
      schedulers.filter((s) => s.key === SWEEPER_SCHEDULER_ID),
    ).toHaveLength(1);
    expect(schedulers[0].name).toBe(JOBS.SWEEP_ABANDONED_UPLOADS);
  });
});
