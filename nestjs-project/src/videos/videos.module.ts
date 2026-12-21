import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { StorageModule } from '../storage/storage.module';
import { Video } from './entities/video.entity';
import { VideosController } from './videos.controller';
import { VideosQueueService } from './videos-queue.service';
import { VideosRepository } from './videos.repository';
import { VideosService } from './videos.service';

@Module({
  imports: [TypeOrmModule.forFeature([Video]), ChannelsModule, StorageModule],
  controllers: [VideosController],
  providers: [VideosService, VideosRepository, VideosQueueService],
  exports: [VideosService, VideosRepository, VideosQueueService, StorageModule],
})
export class VideosModule {}
