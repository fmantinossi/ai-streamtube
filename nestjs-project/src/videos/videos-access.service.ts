import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  VideoFileUnavailableException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import type { VideoDetailsResponseDto } from './dto/video-details-response.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { VIDEO_ERROR_REASONS } from './videos.constants';

export type FileDisposition = 'stream' | 'download';

/** Error reasons whose upload never produced a stored object. */
const REASONS_WITHOUT_FILE: readonly string[] = [
  VIDEO_ERROR_REASONS.UPLOAD_ABANDONED,
  VIDEO_ERROR_REASONS.UPLOAD_INCOMPLETE,
];

/** `filename` is ASCII-only (quotes/controls replaced); `filename*` carries the real name. */
export function buildAttachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@Injectable()
export class VideosAccessService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storage: StorageService,
  ) {}

  async getDetails(
    publicId: string,
    viewerUserId?: string,
  ): Promise<VideoDetailsResponseDto> {
    const { video, isOwner } = await this.findVisible(publicId, viewerUserId);
    const thumbnailUrl =
      video.status === VideoStatus.READY && video.thumbnail_key
        ? await this.storage.presignGet(video.thumbnail_key)
        : null;

    return {
      ...(isOwner && { id: video.id }),
      publicId: video.public_id,
      status: video.status,
      originalFilename: video.original_filename,
      contentType: video.content_type,
      sizeBytes: video.size_bytes,
      durationSeconds: video.duration_seconds,
      metadata: video.metadata,
      thumbnailUrl,
      ...(isOwner && { errorReason: video.error_reason }),
      createdAt: video.created_at.toISOString(),
    };
  }

  async resolveFileUrl(
    publicId: string,
    disposition: FileDisposition,
    viewerUserId?: string,
  ): Promise<string> {
    const { video } = await this.findVisible(publicId, viewerUserId);
    if (!this.hasStoredFile(video)) {
      throw new VideoFileUnavailableException();
    }

    return this.storage.presignGet(video.storage_key, {
      contentType: video.content_type,
      ...(disposition === 'download' && {
        contentDisposition: buildAttachmentDisposition(video.original_filename),
      }),
    });
  }

  /** Owner sees any status; everyone else only READY (and never learns more). */
  private async findVisible(
    publicId: string,
    viewerUserId?: string,
  ): Promise<{ video: Video; isOwner: boolean }> {
    const video = await this.videoRepository.findOne({
      where: { public_id: publicId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const viewerChannelId = viewerUserId
      ? await this.channelsService.findIdByUserId(viewerUserId)
      : null;
    const isOwner = viewerChannelId === video.channel_id;
    if (!isOwner && video.status !== VideoStatus.READY) {
      throw new VideoNotFoundException();
    }
    return { video, isOwner };
  }

  private hasStoredFile(video: Video): boolean {
    if (video.status === VideoStatus.DRAFT) return false;
    if (video.status === VideoStatus.ERROR) {
      return !REASONS_WITHOUT_FILE.includes(video.error_reason ?? '');
    }
    return true;
  }
}
