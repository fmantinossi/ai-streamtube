import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import authConfig from '../config/auth.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QUEUES, type ProcessVideoJobData } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const DTO = {
  filename: 'movie.mp4',
  contentType: 'video/mp4',
  sizeBytes: 1000,
};

describe('VideosService (integration: DB + storage + Redis)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let queue: Queue<ProcessVideoJobData>;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let counter = 0;

  beforeAll(async () => {
    // The container cannot reach the browser-facing host; sign with the internal one.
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
        VideosModule,
      ],
    }).compile();
    service = module.get(VideosService);
    storage = module.get(StorageService);
    queue = module.get<Queue<ProcessVideoJobData>>(
      getQueueToken(QUEUES.VIDEO_PROCESSING),
    );
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createUser(): Promise<string> {
    const n = ++counter;
    const user = await dataSource.getRepository(User).save({
      email: `vsvc_${n}@example.com`,
      password: 'x',
    });
    await dataSource.getRepository(Channel).save({
      name: `c${n}`,
      nickname: `vsvc-${n}`,
      user_id: user.id,
    });
    return user.id;
  }

  async function putPart(url: string, size: number): Promise<string> {
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(size).fill(1),
    });
    expect(response.status).toBe(200);
    return response.headers.get('etag') as string;
  }

  it('should pre-register a DRAFT with an open multipart upload', async () => {
    const userId = await createUser();

    const result = await service.initiateUpload(userId, DTO);
    const row = await videos.findOneByOrFail({ id: result.id });

    expect(row.status).toBe(VideoStatus.DRAFT);
    expect(row.public_id).toBe(result.publicId);
    expect(row.upload_id).toBeTruthy();
    expect(row.storage_key).toBe(`videos/${result.id}/original.mp4`);
    expect(result.partCount).toBe(1);
  });

  it('should upload, complete, move to PROCESSING and enqueue the job', async () => {
    const userId = await createUser();
    const { id } = await service.initiateUpload(userId, DTO);

    const [part] = await service.presignParts(userId, id, [1]);
    const etag = await putPart(part.url, DTO.sizeBytes);
    const video = await service.completeUpload(userId, id, {
      parts: [{ partNumber: 1, etag }],
    });

    expect(video.status).toBe(VideoStatus.PROCESSING);
    const row = await videos.findOneByOrFail({ id });
    expect(row.status).toBe(VideoStatus.PROCESSING);
    expect(row.upload_id).toBeNull();
    const job = await queue.getJob(id);
    expect(job?.data).toEqual({ videoId: id });
    await queue.remove(id);
    await storage.deleteObject(row.storage_key);
  });

  it('should fail with UPLOAD_INCOMPLETE and mark ERROR when the size differs', async () => {
    const userId = await createUser();
    const { id } = await service.initiateUpload(userId, {
      ...DTO,
      sizeBytes: 5000,
    });
    const [part] = await service.presignParts(userId, id, [1]);
    const etag = await putPart(part.url, 1000);

    await expect(
      service.completeUpload(userId, id, { parts: [{ partNumber: 1, etag }] }),
    ).rejects.toMatchObject({ errorCode: 'UPLOAD_INCOMPLETE' });

    const row = await videos.findOneByOrFail({ id });
    expect(row.status).toBe(VideoStatus.ERROR);
    expect(row.error_reason).toBe('upload_incomplete');
    expect(await storage.headObject(row.storage_key)).toBeNull();
    expect(await queue.getJob(id)).toBeUndefined();
  });

  it('should reject a second complete with VIDEO_INVALID_STATE', async () => {
    const userId = await createUser();
    const { id } = await service.initiateUpload(userId, DTO);
    const [part] = await service.presignParts(userId, id, [1]);
    const etag = await putPart(part.url, DTO.sizeBytes);
    const dto = { parts: [{ partNumber: 1, etag }] };
    await service.completeUpload(userId, id, dto);

    await expect(service.completeUpload(userId, id, dto)).rejects.toMatchObject(
      { errorCode: 'VIDEO_INVALID_STATE' },
    );
    await queue.remove(id);
    await storage.deleteObject(`videos/${id}/original.mp4`);
  });

  it('should hide a video from another channel as VIDEO_NOT_FOUND', async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const { id } = await service.initiateUpload(owner, DTO);

    await expect(service.presignParts(stranger, id, [1])).rejects.toMatchObject(
      { errorCode: 'VIDEO_NOT_FOUND' },
    );
    await service.abortUpload(owner, id);
  });

  it('should abort the multipart and delete the draft', async () => {
    const userId = await createUser();
    const { id } = await service.initiateUpload(userId, DTO);
    const row = await videos.findOneByOrFail({ id });

    await service.abortUpload(userId, id);

    expect(await videos.findOneBy({ id })).toBeNull();
    await expect(
      storage.completeMultipartUpload(
        row.storage_key,
        row.upload_id as string,
        [{ partNumber: 1, etag: 'x' }],
      ),
    ).rejects.toMatchObject({ name: 'NoSuchUpload' });
  });
});
