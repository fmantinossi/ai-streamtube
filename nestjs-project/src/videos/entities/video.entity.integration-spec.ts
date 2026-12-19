import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channelRepository: Repository<Channel>;
  let userRepository: Repository<User>;
  let counter = 0;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES, { synchronize: false });
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
    channelRepository = dataSource.getRepository(Channel);
    userRepository = dataSource.getRepository(User);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await userRepository.save(
      userRepository.create({ email: `video_${n}@example.com`, password: 'x' }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${n}`,
        nickname: `video-channel-${n}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channelId: string, publicId: string): Partial<Video> {
    return {
      public_id: publicId,
      channel_id: channelId,
      original_filename: 'movie.mp4',
      content_type: 'video/mp4',
      size_bytes: 10737418240,
      storage_key: 'videos/x/original.mp4',
    };
  }

  it('should default status to DRAFT and fill timestamps', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(
      videoRepository.create(buildVideo(channel.id, 'abcDEF12345')),
    );
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.last_activity_at).toBeInstanceOf(Date);
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration_seconds).toBeNull();
  });

  it('should round-trip bigint and numeric columns as numbers', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(
      videoRepository.create({
        ...buildVideo(channel.id, 'num00000001'),
        duration_seconds: 12.345,
        metadata: { codec: 'h264' },
      }),
    );
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.size_bytes).toBe(10737418240);
    expect(found.duration_seconds).toBe(12.345);
    expect(found.metadata).toEqual({ codec: 'h264' });
  });

  it('should reject two videos with the same public_id', async () => {
    const channel = await createChannel();
    await videoRepository.save(
      videoRepository.create(buildVideo(channel.id, 'dup00000001')),
    );

    await expect(
      videoRepository.save(
        videoRepository.create(buildVideo(channel.id, 'dup00000001')),
      ),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('should reject a status outside the enum', async () => {
    const channel = await createChannel();
    const video = videoRepository.create(buildVideo(channel.id, 'bad00000001'));
    video.status = 'BOGUS' as VideoStatus;

    await expect(videoRepository.save(video)).rejects.toBeInstanceOf(
      QueryFailedError,
    );
  });

  it('should delete the videos when the channel is deleted', async () => {
    const channel = await createChannel();
    await videoRepository.save(
      videoRepository.create(buildVideo(channel.id, 'cas00000001')),
    );

    await dataSource.query('DELETE FROM "channels" WHERE id = $1', [
      channel.id,
    ]);

    expect(await videoRepository.count()).toBe(0);
  });
});
