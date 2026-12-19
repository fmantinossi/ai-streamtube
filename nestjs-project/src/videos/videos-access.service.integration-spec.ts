import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import authConfig from '../config/auth.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { Channel } from '../channels/entities/channel.entity';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosAccessService } from './videos-access.service';
import { VideosModule } from './videos.module';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosAccessService (integration: DB + storage)', () => {
  let module: TestingModule;
  let service: VideosAccessService;
  let storage: StorageService;
  let dataSource: DataSource;
  let ownerUserId: string;
  const keys: string[] = [];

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
        VideosModule,
      ],
    }).compile();
    service = module.get(VideosAccessService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
  });

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'access@example.com', password: 'x' });
    ownerUserId = user.id;
    const channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'c', nickname: 'access-c', user_id: user.id });
    await dataSource.getRepository(Video).save({
      id: '11111111-1111-4111-8111-111111111111',
      public_id: 'accessVid01',
      channel_id: channel.id,
      status: VideoStatus.READY,
      original_filename: 'my movie.mp4',
      content_type: 'video/mp4',
      size_bytes: 4096,
      storage_key: 'videos/access-test/original.mp4',
      thumbnail_key: 'videos/access-test/thumbnail.jpg',
    });
    await storage.putObject(
      'videos/access-test/original.mp4',
      Buffer.alloc(4096, 1),
      'video/mp4',
    );
    await storage.putObject(
      'videos/access-test/thumbnail.jpg',
      Buffer.from([0xff, 0xd8, 0xff]),
      'image/jpeg',
    );
    keys.push(
      'videos/access-test/original.mp4',
      'videos/access-test/thumbnail.jpg',
    );
  });

  it('should return a stream URL the storage serves with Range as 206', async () => {
    const url = await service.resolveFileUrl('accessVid01', 'stream');

    const response = await fetch(url, { headers: { Range: 'bytes=0-1023' } });

    expect(response.status).toBe(206);
    expect((await response.arrayBuffer()).byteLength).toBe(1024);
    expect(response.headers.get('content-type')).toBe('video/mp4');
  });

  it('should return a download URL that forces an attachment', async () => {
    const url = await service.resolveFileUrl('accessVid01', 'download');

    const response = await fetch(url);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain(
      'attachment; filename="my movie.mp4"',
    );
  });

  it('should embed a fetchable thumbnail URL in the details for anonymous callers', async () => {
    const details = await service.getDetails('accessVid01');

    expect(details.thumbnailUrl).toBeTruthy();
    const response = await fetch(details.thumbnailUrl as string);
    expect(response.status).toBe(200);
    expect(details).not.toHaveProperty('id');
  });

  it('should show the owner the id of the video', async () => {
    const details = await service.getDetails('accessVid01', ownerUserId);

    expect(details.id).toBe('11111111-1111-4111-8111-111111111111');
  });
});
