import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // SIGTERM/SIGINT close the BullMQ workers, which wait for the running job.
  app.enableShutdownHooks();
  new Logger('Worker').log('Worker started; consuming queues');
}

void bootstrap();
