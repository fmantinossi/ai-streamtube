import { Test } from '@nestjs/testing';
import { MediaModule } from './media.module';
import { MediaToolsService } from './media-tools.service';

describe('MediaModule', () => {
  it('should compile and expose MediaToolsService', async () => {
    const module = await Test.createTestingModule({
      imports: [MediaModule],
    }).compile();

    expect(module.get(MediaToolsService)).toBeInstanceOf(MediaToolsService);
  });
});
