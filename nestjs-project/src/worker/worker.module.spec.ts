import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { MediaToolsService } from '../media/media-tools.service';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';

// The full WorkerModule opens DB and Redis connections, so its wiring is
// covered by video-processing.processor.integration-spec.ts. Here we verify
// the processor's provider graph resolves with only its three collaborators.
describe('WorkerModule wiring', () => {
  it('should resolve the processor from its declared dependencies', async () => {
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true })],
      providers: [
        VideoProcessingProcessor,
        { provide: getRepositoryToken(Video), useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: MediaToolsService, useValue: {} },
      ],
    }).compile();

    expect(module.get(VideoProcessingProcessor)).toBeInstanceOf(
      VideoProcessingProcessor,
    );
  });
});
