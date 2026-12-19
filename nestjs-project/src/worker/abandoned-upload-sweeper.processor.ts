import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Not, Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import { QUEUES } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VIDEO_ERROR_REASONS } from '../videos/videos.constants';

const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 10;
const MS_PER_HOUR = 3_600_000;

export interface SweepResult {
  swept: number;
  failed: number;
}

/**
 * Marks DRAFT videos with no activity for UPLOAD_ABANDON_AFTER_HOURS as ERROR
 * and aborts their multipart upload so the storage does not keep orphan parts.
 */
@Processor(QUEUES.VIDEO_MAINTENANCE)
export class AbandonedUploadSweeperProcessor extends WorkerHost {
  private readonly logger = new Logger(AbandonedUploadSweeperProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {
    super();
  }

  async process(): Promise<SweepResult> {
    return this.sweep(new Date());
  }

  async sweep(now: Date): Promise<SweepResult> {
    const cutoff = new Date(
      now.getTime() - this.config.abandonAfterHours * MS_PER_HOUR,
    );
    const failedIds: string[] = [];
    let swept = 0;

    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
      const candidates = await this.videoRepository.find({
        where: {
          status: VideoStatus.DRAFT,
          last_activity_at: LessThan(cutoff),
          ...(failedIds.length > 0 && { id: Not(In(failedIds)) }),
        },
        order: { last_activity_at: 'ASC' },
        take: BATCH_SIZE,
      });
      if (candidates.length === 0) break;

      for (const video of candidates) {
        if (await this.expire(video)) swept++;
        else failedIds.push(video.id);
      }
    }

    if (swept > 0 || failedIds.length > 0) {
      this.logger.log(
        `Abandoned upload sweep: ${swept} expired, ${failedIds.length} failed`,
      );
    }
    return { swept, failed: failedIds.length };
  }

  /** One failing video never stops the sweep; it stays DRAFT and is retried next run. */
  private async expire(video: Video): Promise<boolean> {
    try {
      if (video.upload_id) {
        await this.storage.abortMultipartUpload(
          video.storage_key,
          video.upload_id,
        );
      }
      await this.videoRepository.update(
        { id: video.id, status: VideoStatus.DRAFT },
        {
          status: VideoStatus.ERROR,
          error_reason: VIDEO_ERROR_REASONS.UPLOAD_ABANDONED,
          upload_id: null,
        },
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Could not expire video ${video.id}: ${(error as Error).message}`,
      );
      return false;
    }
  }
}
