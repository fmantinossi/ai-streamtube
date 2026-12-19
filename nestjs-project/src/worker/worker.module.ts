import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import appConfig from '../config/app.config';
import databaseConfig from '../config/database.config';
import { envValidationSchema } from '../config/env.validation';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { MediaModule } from '../media/media.module';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { AbandonedUploadSweeperProcessor } from './abandoned-upload-sweeper.processor';
import { SweeperSchedulerService } from './sweeper-scheduler.service';
import { VideoProcessingProcessor } from './video-processing.processor';

/**
 * Second Nest entrypoint (no HTTP): consumes the BullMQ queues. It does not
 * import VideosModule, so no controller or JWT wiring is loaded.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        databaseConfig,
        storageConfig,
        queueConfig,
        videosConfig,
      ],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    TypeOrmModule.forRootAsync({
      inject: [databaseConfig.KEY],
      useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
        type: 'postgres',
        host: dbConfig.host,
        port: dbConfig.port,
        username: dbConfig.username,
        password: dbConfig.password,
        database: dbConfig.name,
        autoLoadEntities: true,
        synchronize: false,
      }),
    }),
    // Video relates to Channel (and Channel to User): TypeORM needs all of them
    // registered to build the metadata, even though the worker only reads Video.
    TypeOrmModule.forFeature([Video, Channel, User]),
    StorageModule,
    QueueModule,
    MediaModule,
  ],
  providers: [
    VideoProcessingProcessor,
    AbandonedUploadSweeperProcessor,
    SweeperSchedulerService,
  ],
})
export class WorkerModule {}
