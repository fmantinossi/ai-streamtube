import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  JOBS,
  PROCESSING_ATTEMPTS,
  PROCESSING_BACKOFF_DELAY_MS,
  type ProcessVideoJobData,
  QUEUES,
} from './queue.constants';

@Injectable()
export class VideoQueueService {
  constructor(
    @InjectQueue(QUEUES.VIDEO_PROCESSING)
    private readonly processingQueue: Queue<ProcessVideoJobData>,
  ) {}

  /**
   * `jobId` is the video id, so enqueueing the same video twice is a no-op.
   */
  async enqueueProcessing(videoId: string): Promise<void> {
    await this.processingQueue.add(
      JOBS.PROCESS_VIDEO,
      { videoId },
      {
        jobId: videoId,
        attempts: PROCESSING_ATTEMPTS,
        backoff: { type: 'exponential', delay: PROCESSING_BACKOFF_DELAY_MS },
        removeOnComplete: true,
      },
    );
  }
}
