import { randomUUID } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  InvalidUploadPartsException,
  UnsupportedVideoTypeException,
  UploadIncompleteException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { originalKey } from '../storage/storage-keys';
import { StorageService } from '../storage/storage.service';
import type { CompleteUploadDto } from './dto/complete-upload.dto';
import type { InitiateUploadDto } from './dto/initiate-upload.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import {
  ALLOWED_VIDEO_CONTENT_TYPES,
  MAX_MULTIPART_PARTS,
  PUBLIC_ID_MAX_ATTEMPTS,
  VIDEO_ERROR_REASONS,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';

export interface InitiatedUpload {
  id: string;
  publicId: string;
  status: VideoStatus;
  partSize: number;
  partCount: number;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string } | undefined)?.code ===
      PG_UNIQUE_VIOLATION
  );
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storage: StorageService,
    private readonly queue: VideoQueueService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiatedUpload> {
    if (
      !(ALLOWED_VIDEO_CONTENT_TYPES as readonly string[]).includes(
        dto.contentType,
      )
    ) {
      throw new UnsupportedVideoTypeException(dto.contentType);
    }
    const partCount = Math.ceil(dto.sizeBytes / this.config.partSizeBytes);
    if (
      dto.sizeBytes > this.config.maxSizeBytes ||
      partCount > MAX_MULTIPART_PARTS
    ) {
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    const channelId = await this.requireChannelId(userId);
    const id = randomUUID();
    const storageKey = originalKey(id, dto.filename);
    const video = await this.insertDraft(id, channelId, storageKey, dto);

    try {
      video.upload_id = await this.storage.createMultipartUpload(
        storageKey,
        dto.contentType,
      );
      await this.videoRepository.update(id, { upload_id: video.upload_id });
    } catch (error) {
      await this.videoRepository.delete(id);
      throw error;
    }

    return {
      id,
      publicId: video.public_id,
      status: video.status,
      partSize: this.config.partSizeBytes,
      partCount,
    };
  }

  async presignParts(
    userId: string,
    videoId: string,
    partNumbers: number[],
  ): Promise<{ partNumber: number; url: string }[]> {
    const video = await this.findOwnedDraft(userId, videoId);
    const partCount = this.partCountOf(video);
    if (partNumbers.some((n) => n < 1 || n > partCount)) {
      throw new InvalidUploadPartsException(
        `partNumbers must be between 1 and ${partCount}`,
      );
    }

    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          video.upload_id as string,
          partNumber,
        ),
      })),
    );
    await this.touch(video.id);
    return parts;
  }

  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<Video> {
    const video = await this.findOwnedDraft(userId, videoId);
    this.assertPartsMatch(video, dto);

    try {
      await this.storage.completeMultipartUpload(
        video.storage_key,
        video.upload_id as string,
        dto.parts,
      );
    } catch (error) {
      if (error instanceof S3ServiceException) {
        throw new UploadIncompleteException(
          'Storage rejected the uploaded parts',
        );
      }
      throw error;
    }

    const stored = await this.storage.headObject(video.storage_key);
    if (!stored || stored.contentLength !== video.size_bytes) {
      await this.failIncompleteUpload(video);
      throw new UploadIncompleteException(
        'Uploaded file size does not match the declared size',
      );
    }

    const claimed = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.DRAFT },
      {
        status: VideoStatus.PROCESSING,
        upload_id: null,
        last_activity_at: new Date(),
      },
    );
    if (!claimed.affected) {
      throw new VideoInvalidStateException();
    }

    try {
      await this.queue.enqueueProcessing(video.id);
    } catch (error) {
      await this.videoRepository.update(video.id, {
        status: VideoStatus.ERROR,
        error_reason: VIDEO_ERROR_REASONS.ENQUEUE_FAILED,
      });
      throw error;
    }

    video.status = VideoStatus.PROCESSING;
    return video;
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.findOwnedDraft(userId, videoId);
    await this.storage.abortMultipartUpload(
      video.storage_key,
      video.upload_id as string,
    );
    await this.videoRepository.delete(video.id);
  }

  private async requireChannelId(userId: string): Promise<string> {
    const channelId = await this.channelsService.findIdByUserId(userId);
    if (!channelId) {
      throw new Error(`User ${userId} has no channel`);
    }
    return channelId;
  }

  /** Owner-scoped lookup: another channel's video is indistinguishable from a missing one. */
  private async findOwnedDraft(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const channelId = await this.channelsService.findIdByUserId(userId);
    const video = channelId
      ? await this.videoRepository.findOne({
          where: { id: videoId, channel_id: channelId },
        })
      : null;
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new VideoInvalidStateException();
    }
    return video;
  }

  private async insertDraft(
    id: string,
    channelId: string,
    storageKey: string,
    dto: InitiateUploadDto,
  ): Promise<Video> {
    for (let attempt = 0; attempt < PUBLIC_ID_MAX_ATTEMPTS; attempt++) {
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            id,
            public_id: generatePublicId(),
            channel_id: channelId,
            status: VideoStatus.DRAFT,
            original_filename: dto.filename,
            content_type: dto.contentType,
            size_bytes: dto.sizeBytes,
            storage_key: storageKey,
          }),
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new Error('Could not generate a unique public id');
  }

  private partCountOf(video: Video): number {
    return Math.ceil(video.size_bytes / this.config.partSizeBytes);
  }

  private assertPartsMatch(video: Video, dto: CompleteUploadDto): void {
    const partCount = this.partCountOf(video);
    const numbers = dto.parts.map((p) => p.partNumber);
    const unique = new Set(numbers);
    const valid =
      numbers.length === partCount &&
      unique.size === numbers.length &&
      numbers.every((n) => n >= 1 && n <= partCount);
    if (!valid) {
      throw new InvalidUploadPartsException(
        `parts must list each part from 1 to ${partCount} exactly once`,
      );
    }
  }

  private async failIncompleteUpload(video: Video): Promise<void> {
    await this.storage.deleteObject(video.storage_key);
    await this.videoRepository.update(video.id, {
      status: VideoStatus.ERROR,
      upload_id: null,
      error_reason: VIDEO_ERROR_REASONS.UPLOAD_INCOMPLETE,
    });
  }

  private async touch(videoId: string): Promise<void> {
    await this.videoRepository.update(videoId, {
      last_activity_at: new Date(),
    });
  }
}
