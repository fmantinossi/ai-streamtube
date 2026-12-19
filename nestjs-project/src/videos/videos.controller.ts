import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Redirect,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PresignPartsResponseDto,
} from './dto/video-responses.dto';
import { VideoDetailsResponseDto } from './dto/video-details-response.dto';
import { VideosAccessService } from './videos-access.service';
import { VideosService } from './videos.service';

const errorSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

@ApiTags('videos')
// A multipart upload makes many small calls (one presign per part window), so
// it gets a higher budget than the default 10 requests/minute.
@Throttle({ default: { limit: 60, ttl: 60000 } })
@Controller('videos')
export class VideosController {
  constructor(
    private readonly videosService: VideosService,
    private readonly accessService: VideosAccessService,
  ) {}

  @Post()
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Pre-register a video and start a multipart upload',
    description:
      'Creates the video as DRAFT in the caller’s channel. The file bytes never pass through the API: upload each part directly to the storage with the presigned URLs from `POST /videos/:id/upload/parts`.',
  })
  @ApiResponse({ status: 201, type: InitiateUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 413,
    description: 'VIDEO_TOO_LARGE',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 415,
    description: 'UNSUPPORTED_VIDEO_TYPE',
    schema: errorSchema,
  })
  async initiate(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/upload/parts')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Presign upload part URLs',
    description:
      'Returns presigned PUT URLs for the requested part numbers (at most 100 per call).',
  })
  @ApiResponse({ status: 200, type: PresignPartsResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_INVALID_STATE',
    schema: errorSchema,
  })
  async presignParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PresignPartsDto,
  ): Promise<PresignPartsResponseDto> {
    const parts = await this.videosService.presignParts(
      user.sub,
      id,
      dto.partNumbers,
    );
    return { parts };
  }

  @Post(':id/upload/complete')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete the upload and start processing',
    description:
      'Finishes the multipart upload, verifies the stored size and enqueues the video for processing.',
  })
  @ApiResponse({ status: 202, type: CompleteUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_INVALID_STATE',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 422,
    description: 'UPLOAD_INCOMPLETE',
    schema: errorSchema,
  })
  async complete(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.videosService.completeUpload(user.sub, id, dto);
    return { id: video.id, publicId: video.public_id, status: video.status };
  }

  @Delete(':id/upload')
  @ApiBearerAuth('access-token')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Abort the upload and discard the draft',
    description: 'Aborts the multipart upload and deletes the DRAFT video.',
  })
  @ApiResponse({ status: 204, description: 'Draft discarded' })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_INVALID_STATE',
    schema: errorSchema,
  })
  async abort(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, id);
  }

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':publicId')
  @ApiOperation({
    summary: 'Get video details',
    description:
      'Public. The owner sees the video in any status; everyone else (including anonymous callers) only sees READY videos. A bearer token is optional.',
  })
  @ApiResponse({ status: 200, type: VideoDetailsResponseDto })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  async details(
    @Param('publicId') publicId: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<VideoDetailsResponseDto> {
    return this.accessService.getDetails(publicId, user?.sub);
  }

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':publicId/stream')
  @Redirect()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Redirects (302) to a presigned storage URL. The storage serves HTTP Range requests (206 Partial Content). Same access rule as the details endpoint.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to the presigned URL' })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_FILE_UNAVAILABLE',
    schema: errorSchema,
  })
  async stream(
    @Param('publicId') publicId: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<{ url: string }> {
    const url = await this.accessService.resolveFileUrl(
      publicId,
      'stream',
      user?.sub,
    );
    return { url };
  }

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':publicId/download')
  @Redirect()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Download a video',
    description:
      'Redirects (302) to a presigned storage URL that forces `Content-Disposition: attachment`. Same access rule as the details endpoint.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to the presigned URL' })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_FILE_UNAVAILABLE',
    schema: errorSchema,
  })
  async download(
    @Param('publicId') publicId: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<{ url: string }> {
    const url = await this.accessService.resolveFileUrl(
      publicId,
      'download',
      user?.sub,
    );
    return { url };
  }
}
