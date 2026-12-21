import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DeepPartial, Repository } from 'typeorm';
import { Video } from './entities/video.entity';

@Injectable()
export class VideosRepository {
  constructor(
    @InjectRepository(Video)
    private readonly repository: Repository<Video>,
  ) {}

  create(data: DeepPartial<Video>): Video {
    return this.repository.create(data);
  }

  save(video: Video): Promise<Video> {
    return this.repository.save(video);
  }

  findById(id: string): Promise<Video | null> {
    return this.repository.findOne({ where: { id } });
  }

  findByPublicId(publicId: string): Promise<Video | null> {
    return this.repository.findOne({ where: { public_id: publicId } });
  }

  async existsByPublicId(publicId: string): Promise<boolean> {
    const count = await this.repository.count({
      where: { public_id: publicId },
    });
    return count > 0;
  }
}
