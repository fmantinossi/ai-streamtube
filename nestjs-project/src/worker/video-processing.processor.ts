import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { MediaToolsService } from '../media/media-tools.service';
import { type ProcessVideoJobData, QUEUES } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { thumbnailKey } from '../storage/storage-keys';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VIDEO_ERROR_REASONS } from '../videos/videos.constants';

@Processor(QUEUES.VIDEO_PROCESSING)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly media: MediaToolsService,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId } = job.data;
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.warn(
        `Skipping job for video ${videoId}: ${video ? video.status : 'not found'}`,
      );
      return;
    }

    const sourceUrl = await this.storage.presignInternalGet(video.storage_key);
    const { durationSeconds, metadata } = await this.media.probe(sourceUrl);
    const thumbnail = await this.media.extractThumbnail(
      sourceUrl,
      durationSeconds,
    );
    const key = thumbnailKey(video.id);
    await this.storage.putObject(key, thumbnail, 'image/jpeg');

    // Conditional update: a concurrent run or a final-failure handler wins safely.
    await this.videoRepository.update(
      { id: video.id, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.READY,
        duration_seconds: durationSeconds,
        // TypeORM's deep-partial type cannot express an arbitrary jsonb object.
        metadata: metadata as Video['metadata'] & object,
        thumbnail_key: key,
        error_reason: null,
      },
    );
    this.logger.log(`Video ${video.id} is READY (${durationSeconds}s)`);
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      this.logger.warn(
        `Video ${job.data.videoId} attempt ${job.attemptsMade}/${maxAttempts} failed: ${error.message}`,
      );
      return;
    }

    await this.videoRepository.update(
      { id: job.data.videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.ERROR,
        error_reason: VIDEO_ERROR_REASONS.PROCESSING_FAILED,
      },
    );
    this.logger.error(
      `Video ${job.data.videoId} failed after ${job.attemptsMade} attempts: ${error.message}`,
    );
  }
}
