import { Test } from '@nestjs/testing';
import { StorageService } from '../storage/storage.service';
import { VideoProcessingWorker } from '../videos/video-processing.worker';
import { VideoProcessorService } from '../videos/video-processor.service';
import { VideosRepository } from '../videos/videos.repository';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('compiles with TypeORM, config, storage and processing providers without HTTP', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module.get(VideosRepository)).toBeDefined();
    expect(module.get(StorageService)).toBeDefined();
    expect(module.get(VideoProcessorService)).toBeDefined();
    expect(module.get(VideoProcessingWorker)).toBeDefined();

    await module.close();
  }, 30000);
});
