import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { MediaToolsService } from '../media/media-tools.service';
import type { ProcessVideoJobData } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';

const job = (attemptsMade: number, attempts = 3): Job<ProcessVideoJobData> =>
  ({
    data: { videoId: 'v1' },
    attemptsMade,
    opts: { attempts },
  }) as unknown as Job<ProcessVideoJobData>;

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  const repo = { findOne: jest.fn(), update: jest.fn() };
  const storage = { presignInternalGet: jest.fn(), putObject: jest.fn() };
  const media = { probe: jest.fn(), extractThumbnail: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingProcessor,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: StorageService, useValue: storage },
        { provide: MediaToolsService, useValue: media },
      ],
    }).compile();
    processor = module.get(VideoProcessingProcessor);
  });

  describe('process', () => {
    it.each([VideoStatus.READY, VideoStatus.ERROR, VideoStatus.DRAFT])(
      'should ignore a %s video without touching storage or the row',
      async (status) => {
        repo.findOne.mockResolvedValue({ id: 'v1', status });

        await processor.process(job(0));

        expect(media.probe).not.toHaveBeenCalled();
        expect(storage.putObject).not.toHaveBeenCalled();
        expect(repo.update).not.toHaveBeenCalled();
      },
    );

    it('should ignore a job whose video no longer exists', async () => {
      repo.findOne.mockResolvedValue(null);

      await processor.process(job(0));

      expect(repo.update).not.toHaveBeenCalled();
    });

    it('should probe, store the thumbnail and mark READY', async () => {
      repo.findOne.mockResolvedValue({
        id: 'v1',
        status: VideoStatus.PROCESSING,
        storage_key: 'videos/v1/original.mp4',
      });
      storage.presignInternalGet.mockResolvedValue('http://storage/signed');
      media.probe.mockResolvedValue({
        durationSeconds: 3,
        metadata: { format: 'mp4' },
      });
      media.extractThumbnail.mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff]));

      await processor.process(job(0));

      expect(media.extractThumbnail).toHaveBeenCalledWith(
        'http://storage/signed',
        3,
      );
      expect(storage.putObject).toHaveBeenCalledWith(
        'videos/v1/thumbnail.jpg',
        expect.any(Buffer) as Buffer,
        'image/jpeg',
      );
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'v1', status: VideoStatus.PROCESSING },
        expect.objectContaining({
          status: VideoStatus.READY,
          duration_seconds: 3,
          thumbnail_key: 'videos/v1/thumbnail.jpg',
        }) as object,
      );
    });

    it('should propagate a media failure so BullMQ retries', async () => {
      repo.findOne.mockResolvedValue({
        id: 'v1',
        status: VideoStatus.PROCESSING,
        storage_key: 'k',
      });
      storage.presignInternalGet.mockResolvedValue('u');
      media.probe.mockRejectedValue(new Error('bad file'));

      await expect(processor.process(job(0))).rejects.toThrow('bad file');
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  describe('onFailed', () => {
    it('should leave the status alone on an intermediate attempt', async () => {
      await processor.onFailed(job(1), new Error('x'));
      await processor.onFailed(job(2), new Error('x'));

      expect(repo.update).not.toHaveBeenCalled();
    });

    it('should mark ERROR processing_failed on the final attempt', async () => {
      await processor.onFailed(job(3), new Error('x'));

      expect(repo.update).toHaveBeenCalledWith(
        { id: 'v1', status: VideoStatus.PROCESSING },
        { status: VideoStatus.ERROR, error_reason: 'processing_failed' },
      );
    });

    it('should ignore a failure without a job', async () => {
      await processor.onFailed(undefined, new Error('x'));

      expect(repo.update).not.toHaveBeenCalled();
    });
  });
});
