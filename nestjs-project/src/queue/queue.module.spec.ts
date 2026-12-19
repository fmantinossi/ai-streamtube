import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import { QUEUES } from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

describe('QueueModule', () => {
  it('should compile and expose both queues and the producer', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [queueConfig],
        }),
        QueueModule,
      ],
    }).compile();

    expect(module.get(VideoQueueService)).toBeInstanceOf(VideoQueueService);
    expect(module.get(getQueueToken(QUEUES.VIDEO_PROCESSING))).toBeDefined();
    expect(module.get(getQueueToken(QUEUES.VIDEO_MAINTENANCE))).toBeDefined();

    for (const name of Object.values(QUEUES)) {
      await module.get<Queue>(getQueueToken(name)).close();
    }
    await module.close();
  });
});
