import { randomUUID } from 'crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import type { ProcessVideoJobData } from './queue.constants';
import queueConfig from '../config/queue.config';
import { QUEUES } from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

describe('VideoQueueService (integration, real Redis)', () => {
  let module: TestingModule;
  let service: VideoQueueService;
  let queue: Queue<ProcessVideoJobData>;
  const createdIds: string[] = [];

  const newId = (): string => {
    const id = randomUUID();
    createdIds.push(id);
    return id;
  };

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [queueConfig],
        }),
        QueueModule,
      ],
    }).compile();
    service = module.get(VideoQueueService);
    queue = module.get<Queue<ProcessVideoJobData>>(
      getQueueToken(QUEUES.VIDEO_PROCESSING),
    );
  });

  afterAll(async () => {
    for (const id of createdIds) {
      await queue.remove(id);
    }
    await module.close();
  });

  it('should create a process-video job with retry and backoff options', async () => {
    const videoId = newId();

    await service.enqueueProcessing(videoId);
    const job = await queue.getJob(videoId);

    expect(job?.name).toBe('process-video');
    expect(job?.data).toEqual({ videoId });
    expect(job?.opts.attempts).toBe(3);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 5000 });
  });

  it('should not duplicate the job when the same video is enqueued twice', async () => {
    const videoId = newId();

    await service.enqueueProcessing(videoId);
    await service.enqueueProcessing(videoId);

    const jobs = await queue.getJobs(['waiting', 'delayed', 'active']);
    expect(jobs.filter((j) => j.data.videoId === videoId)).toHaveLength(1);
  });
});
