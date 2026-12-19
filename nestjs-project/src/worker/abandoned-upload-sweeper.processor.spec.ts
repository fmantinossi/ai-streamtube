import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { AbandonedUploadSweeperProcessor } from './abandoned-upload-sweeper.processor';

const NOW = new Date('2026-12-19T12:00:00Z');
const draft = (id: string, uploadId: string | null = `up-${id}`) =>
  ({
    id,
    storage_key: `videos/${id}/original.mp4`,
    upload_id: uploadId,
  }) as Video;

describe('AbandonedUploadSweeperProcessor', () => {
  let processor: AbandonedUploadSweeperProcessor;
  const repo = { find: jest.fn(), update: jest.fn() };
  const storage = { abortMultipartUpload: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        AbandonedUploadSweeperProcessor,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: StorageService, useValue: storage },
        { provide: videosConfig.KEY, useValue: { abandonAfterHours: 48 } },
      ],
    }).compile();
    processor = module.get(AbandonedUploadSweeperProcessor);
  });

  it('should query DRAFT videos older than the 48h threshold', async () => {
    repo.find.mockResolvedValue([]);

    await processor.sweep(NOW);

    const where = (
      repo.find.mock.calls[0] as [
        { where: { status: string; last_activity_at: { value: Date } } },
      ]
    )[0].where;
    expect(where.status).toBe('DRAFT');
    expect(where.last_activity_at.value).toEqual(
      new Date('2026-12-17T12:00:00Z'),
    );
  });

  it('should abort the multipart and mark ERROR upload_abandoned', async () => {
    repo.find.mockResolvedValueOnce([draft('a')]).mockResolvedValueOnce([]);

    const result = await processor.sweep(NOW);

    expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
      'videos/a/original.mp4',
      'up-a',
    );
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'a', status: 'DRAFT' },
      { status: 'ERROR', error_reason: 'upload_abandoned', upload_id: null },
    );
    expect(result).toEqual({ swept: 1, failed: 0 });
  });

  it('should not call the storage for a draft without an upload id', async () => {
    repo.find
      .mockResolvedValueOnce([draft('a', null)])
      .mockResolvedValueOnce([]);

    await processor.sweep(NOW);

    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalled();
  });

  it('should keep sweeping after one video fails and leave the failed one DRAFT', async () => {
    repo.find
      .mockResolvedValueOnce([draft('bad'), draft('good')])
      .mockResolvedValueOnce([]);
    storage.abortMultipartUpload.mockImplementation((key: string) =>
      key.includes('bad')
        ? Promise.reject(new Error('storage down'))
        : Promise.resolve(),
    );

    const result = await processor.sweep(NOW);

    expect(result).toEqual({ swept: 1, failed: 1 });
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'good', status: 'DRAFT' },
      expect.any(Object) as object,
    );
  });

  it('should exclude failed ids from the next batch so it cannot loop forever', async () => {
    repo.find.mockResolvedValueOnce([draft('bad')]).mockResolvedValueOnce([]);
    storage.abortMultipartUpload.mockRejectedValue(new Error('down'));

    await processor.sweep(NOW);

    const second = (
      repo.find.mock.calls[1] as [{ where: { id?: unknown } }]
    )[0];
    expect(second.where.id).toBeDefined();
  });
});
