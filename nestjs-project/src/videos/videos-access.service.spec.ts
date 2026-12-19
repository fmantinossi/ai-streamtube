import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ChannelsService } from '../channels/channels.service';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import {
  buildAttachmentDisposition,
  VideosAccessService,
} from './videos-access.service';

function video(overrides: Partial<Video> = {}): Video {
  return {
    id: 'v1',
    public_id: 'abcDEF12345',
    channel_id: 'owner-channel',
    status: VideoStatus.READY,
    original_filename: 'movie.mp4',
    content_type: 'video/mp4',
    size_bytes: 10,
    storage_key: 'videos/v1/original.mp4',
    thumbnail_key: 'videos/v1/thumbnail.jpg',
    duration_seconds: 12.5,
    metadata: { codec: 'h264' },
    error_reason: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  } as Video;
}

describe('VideosAccessService', () => {
  let service: VideosAccessService;
  const repo = { findOne: jest.fn() };
  const channels = { findIdByUserId: jest.fn() };
  const storage = { presignGet: jest.fn() };

  /** viewer: 'owner' | 'stranger' | undefined (anonymous) */
  const viewerUser = (viewer?: string) =>
    viewer ? `user-${viewer}` : undefined;

  beforeEach(async () => {
    jest.resetAllMocks();
    channels.findIdByUserId.mockImplementation((userId: string) =>
      Promise.resolve(
        userId === 'user-owner' ? 'owner-channel' : 'stranger-channel',
      ),
    );
    storage.presignGet.mockResolvedValue('https://storage/signed');
    const module = await Test.createTestingModule({
      providers: [
        VideosAccessService,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: ChannelsService, useValue: channels },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = module.get(VideosAccessService);
  });

  describe('getDetails', () => {
    it('should answer 404 when the public id does not exist', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(service.getDetails('nope')).rejects.toMatchObject({
        errorCode: 'VIDEO_NOT_FOUND',
      });
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.ERROR])(
      'should hide a %s video from anonymous and other users as 404',
      async (status) => {
        repo.findOne.mockResolvedValue(video({ status }));

        for (const viewer of [undefined, 'stranger']) {
          await expect(
            service.getDetails('abcDEF12345', viewerUser(viewer)),
          ).rejects.toMatchObject({ errorCode: 'VIDEO_NOT_FOUND' });
        }
      },
    );

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.ERROR])(
      'should show a %s video to its owner',
      async (status) => {
        repo.findOne.mockResolvedValue(video({ status }));

        const details = await service.getDetails('abcDEF12345', 'user-owner');

        expect(details.status).toBe(status);
        expect(details.id).toBe('v1');
      },
    );

    it('should omit id and errorReason for non-owners of a READY video', async () => {
      repo.findOne.mockResolvedValue(video());

      const anonymous = await service.getDetails('abcDEF12345');
      const stranger = await service.getDetails('abcDEF12345', 'user-stranger');

      for (const details of [anonymous, stranger]) {
        expect(details).not.toHaveProperty('id');
        expect(details).not.toHaveProperty('errorReason');
        expect(details.thumbnailUrl).toBe('https://storage/signed');
        expect(details.durationSeconds).toBe(12.5);
      }
    });

    it('should expose errorReason to the owner and no thumbnail before READY', async () => {
      repo.findOne.mockResolvedValue(
        video({ status: VideoStatus.ERROR, error_reason: 'processing_failed' }),
      );

      const details = await service.getDetails('abcDEF12345', 'user-owner');

      expect(details.errorReason).toBe('processing_failed');
      expect(details.thumbnailUrl).toBeNull();
      expect(storage.presignGet).not.toHaveBeenCalled();
    });
  });

  describe('resolveFileUrl', () => {
    it('should sign the original with its content type for stream', async () => {
      repo.findOne.mockResolvedValue(video());

      const url = await service.resolveFileUrl('abcDEF12345', 'stream');

      expect(url).toBe('https://storage/signed');
      expect(storage.presignGet).toHaveBeenCalledWith(
        'videos/v1/original.mp4',
        { contentType: 'video/mp4' },
      );
    });

    it('should sign an attachment disposition for download', async () => {
      repo.findOne.mockResolvedValue(video());

      await service.resolveFileUrl('abcDEF12345', 'download');

      expect(storage.presignGet).toHaveBeenCalledWith(
        'videos/v1/original.mp4',
        {
          contentType: 'video/mp4',
          contentDisposition: expect.stringContaining(
            'attachment; filename="movie.mp4"',
          ) as string,
        },
      );
    });

    it('should let the owner stream PROCESSING and ERROR (with a stored file)', async () => {
      for (const [status, reason] of [
        [VideoStatus.PROCESSING, null],
        [VideoStatus.ERROR, 'processing_failed'],
      ] as const) {
        repo.findOne.mockResolvedValue(video({ status, error_reason: reason }));

        await expect(
          service.resolveFileUrl('abcDEF12345', 'stream', 'user-owner'),
        ).resolves.toBe('https://storage/signed');
      }
    });

    it('should answer 409 to the owner of a DRAFT', async () => {
      repo.findOne.mockResolvedValue(video({ status: VideoStatus.DRAFT }));

      await expect(
        service.resolveFileUrl('abcDEF12345', 'stream', 'user-owner'),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_FILE_UNAVAILABLE' });
    });

    it.each(['upload_abandoned', 'upload_incomplete'])(
      'should answer 409 to the owner of an ERROR video with %s (no file exists)',
      async (reason) => {
        repo.findOne.mockResolvedValue(
          video({ status: VideoStatus.ERROR, error_reason: reason }),
        );

        await expect(
          service.resolveFileUrl('abcDEF12345', 'download', 'user-owner'),
        ).rejects.toMatchObject({ errorCode: 'VIDEO_FILE_UNAVAILABLE' });
      },
    );

    it('should answer 404 to a stranger for a video that is not READY', async () => {
      repo.findOne.mockResolvedValue(video({ status: VideoStatus.PROCESSING }));

      await expect(
        service.resolveFileUrl('abcDEF12345', 'stream', 'user-stranger'),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_NOT_FOUND' });
    });
  });

  describe('buildAttachmentDisposition', () => {
    it('should keep a plain name readable', () => {
      expect(buildAttachmentDisposition('movie.mp4')).toBe(
        `attachment; filename="movie.mp4"; filename*=UTF-8''movie.mp4`,
      );
    });

    it('should neutralize quotes and non-ASCII characters in the plain filename', () => {
      const header = buildAttachmentDisposition('fér"ias.mp4');

      expect(header).toContain('filename="f_r_ias.mp4"');
      expect(header).toContain(`filename*=UTF-8''f%C3%A9r%22ias.mp4`);
    });
  });
});
