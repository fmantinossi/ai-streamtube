import { S3ServiceException } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import videosConfig from '../config/videos.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const config = {
  maxSizeBytes: 10737418240,
  partSizeBytes: 100,
  abandonAfterHours: 48,
  sweepIntervalMs: 1000,
};

const baseDto = {
  filename: 'movie.mp4',
  contentType: 'video/mp4',
  sizeBytes: 250,
};

function draft(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-1',
    public_id: 'abcDEF12345',
    channel_id: 'channel-1',
    status: VideoStatus.DRAFT,
    size_bytes: 250,
    storage_key: 'videos/video-1/original.mp4',
    upload_id: 'upload-1',
    ...overrides,
  } as Video;
}

describe('VideosService', () => {
  let service: VideosService;
  const repo = {
    create: jest.fn((v: Partial<Video>) => v),
    save: jest.fn((v: Partial<Video>) => Promise.resolve(v)),
    findOne: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const channels = { findIdByUserId: jest.fn() };
  const storage = {
    createMultipartUpload: jest.fn(),
    presignUploadPart: jest.fn(),
    completeMultipartUpload: jest.fn(),
    abortMultipartUpload: jest.fn(),
    headObject: jest.fn(),
    deleteObject: jest.fn(),
  };
  const queue = { enqueueProcessing: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    repo.create.mockImplementation((v: Partial<Video>) => v);
    repo.save.mockImplementation((v: Partial<Video>) => Promise.resolve(v));
    repo.update.mockResolvedValue({ affected: 1 });
    channels.findIdByUserId.mockResolvedValue('channel-1');
    storage.createMultipartUpload.mockResolvedValue('upload-1');

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: ChannelsService, useValue: channels },
        { provide: StorageService, useValue: storage },
        { provide: VideoQueueService, useValue: queue },
        { provide: videosConfig.KEY, useValue: config },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  describe('initiateUpload', () => {
    it('should reject an unsupported content type', async () => {
      await expect(
        service.initiateUpload('u', { ...baseDto, contentType: 'text/plain' }),
      ).rejects.toMatchObject({ errorCode: 'UNSUPPORTED_VIDEO_TYPE' });
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('should reject a size above the configured maximum', async () => {
      await expect(
        service.initiateUpload('u', {
          ...baseDto,
          sizeBytes: config.maxSizeBytes + 1,
        }),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_TOO_LARGE' });
    });

    it('should create the draft and return the part layout', async () => {
      const result = await service.initiateUpload('u', baseDto);

      expect(result).toMatchObject({
        status: VideoStatus.DRAFT,
        partSize: 100,
        partCount: 3,
      });
      expect(result.publicId).toHaveLength(11);
      expect(storage.createMultipartUpload).toHaveBeenCalledWith(
        expect.stringMatching(/^videos\/.+\/original\.mp4$/),
        'video/mp4',
      );
      expect(repo.update).toHaveBeenCalledWith(result.id, {
        upload_id: 'upload-1',
      });
    });

    it('should retry with a new public id on a unique violation', async () => {
      const collision = new QueryFailedError('insert', [], {
        code: '23505',
      } as unknown as Error);
      repo.save.mockRejectedValueOnce(collision);

      await service.initiateUpload('u', baseDto);

      expect(repo.save).toHaveBeenCalledTimes(2);
    });

    it('should delete the draft when the storage cannot open the multipart', async () => {
      storage.createMultipartUpload.mockRejectedValue(new Error('down'));

      await expect(service.initiateUpload('u', baseDto)).rejects.toThrow(
        'down',
      );
      expect(repo.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('ownership and state', () => {
    it('should answer 404 when the video belongs to another channel', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.presignParts('u', 'video-1', [1]),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_NOT_FOUND' });
      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: 'video-1', channel_id: 'channel-1' },
      });
    });

    it('should answer 404 when the user has no channel', async () => {
      channels.findIdByUserId.mockResolvedValue(null);

      await expect(service.abortUpload('u', 'video-1')).rejects.toMatchObject({
        errorCode: 'VIDEO_NOT_FOUND',
      });
    });

    it('should answer 409 when the video is not a draft', async () => {
      repo.findOne.mockResolvedValue(draft({ status: VideoStatus.PROCESSING }));

      await expect(
        service.presignParts('u', 'video-1', [1]),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_INVALID_STATE' });
    });
  });

  describe('presignParts', () => {
    it('should reject part numbers beyond the part count', async () => {
      repo.findOne.mockResolvedValue(draft());

      await expect(
        service.presignParts('u', 'video-1', [4]),
      ).rejects.toMatchObject({ errorCode: 'INVALID_UPLOAD_PARTS' });
    });

    it('should presign each part and refresh activity', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.presignUploadPart.mockImplementation(
        (_k: string, _u: string, n: number) => Promise.resolve(`url-${n}`),
      );

      const parts = await service.presignParts('u', 'video-1', [1, 3]);

      expect(parts).toEqual([
        { partNumber: 1, url: 'url-1' },
        { partNumber: 3, url: 'url-3' },
      ]);
      expect(repo.update).toHaveBeenCalledWith('video-1', {
        last_activity_at: expect.any(Date) as Date,
      });
    });
  });

  describe('completeUpload', () => {
    const parts = [1, 2, 3].map((n) => ({ partNumber: n, etag: `e${n}` }));

    it('should reject an incomplete or duplicated part list', async () => {
      repo.findOne.mockResolvedValue(draft());

      await expect(
        service.completeUpload('u', 'video-1', { parts: parts.slice(0, 2) }),
      ).rejects.toMatchObject({ errorCode: 'INVALID_UPLOAD_PARTS' });
      await expect(
        service.completeUpload('u', 'video-1', {
          parts: [parts[0], parts[0], parts[2]],
        }),
      ).rejects.toMatchObject({ errorCode: 'INVALID_UPLOAD_PARTS' });
    });

    it('should map a storage rejection to UPLOAD_INCOMPLETE', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.completeMultipartUpload.mockRejectedValue(
        new S3ServiceException({
          name: 'InvalidPart',
          $fault: 'client',
          $metadata: {},
        }),
      );

      await expect(
        service.completeUpload('u', 'video-1', { parts }),
      ).rejects.toMatchObject({ errorCode: 'UPLOAD_INCOMPLETE' });
      expect(queue.enqueueProcessing).not.toHaveBeenCalled();
    });

    it('should fail and clean up when the stored size differs', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.headObject.mockResolvedValue({ contentLength: 999 });

      await expect(
        service.completeUpload('u', 'video-1', { parts }),
      ).rejects.toMatchObject({ errorCode: 'UPLOAD_INCOMPLETE' });
      expect(storage.deleteObject).toHaveBeenCalledWith(
        'videos/video-1/original.mp4',
      );
      expect(repo.update).toHaveBeenCalledWith('video-1', {
        status: VideoStatus.ERROR,
        upload_id: null,
        error_reason: 'upload_incomplete',
      });
    });

    it('should move to PROCESSING and enqueue exactly once', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.headObject.mockResolvedValue({ contentLength: 250 });

      const video = await service.completeUpload('u', 'video-1', { parts });

      expect(video.status).toBe(VideoStatus.PROCESSING);
      expect(queue.enqueueProcessing).toHaveBeenCalledWith('video-1');
    });

    it('should answer 409 when a concurrent complete already claimed the draft', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.headObject.mockResolvedValue({ contentLength: 250 });
      repo.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.completeUpload('u', 'video-1', { parts }),
      ).rejects.toMatchObject({ errorCode: 'VIDEO_INVALID_STATE' });
      expect(queue.enqueueProcessing).not.toHaveBeenCalled();
    });

    it('should mark the video ERROR when the job cannot be enqueued', async () => {
      repo.findOne.mockResolvedValue(draft());
      storage.headObject.mockResolvedValue({ contentLength: 250 });
      queue.enqueueProcessing.mockRejectedValue(new Error('redis down'));

      await expect(
        service.completeUpload('u', 'video-1', { parts }),
      ).rejects.toThrow('redis down');
      expect(repo.update).toHaveBeenLastCalledWith('video-1', {
        status: VideoStatus.ERROR,
        error_reason: 'enqueue_failed',
      });
    });
  });

  describe('abortUpload', () => {
    it('should abort the multipart and delete the draft', async () => {
      repo.findOne.mockResolvedValue(draft());

      await service.abortUpload('u', 'video-1');

      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original.mp4',
        'upload-1',
      );
      expect(repo.delete).toHaveBeenCalledWith('video-1');
    });
  });
});
