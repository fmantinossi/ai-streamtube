import { InjectQueue } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Queue } from 'bullmq';
import videosConfig from '../config/videos.config';
import { JOBS, QUEUES, SWEEPER_SCHEDULER_ID } from '../queue/queue.constants';

/** Registers the repeatable sweep job at worker boot; idempotent across restarts. */
@Injectable()
export class SweeperSchedulerService implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(QUEUES.VIDEO_MAINTENANCE)
    private readonly maintenanceQueue: Queue,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.maintenanceQueue.upsertJobScheduler(
      SWEEPER_SCHEDULER_ID,
      { every: this.config.sweepIntervalMs },
      { name: JOBS.SWEEP_ABANDONED_UPLOADS },
    );
  }
}
