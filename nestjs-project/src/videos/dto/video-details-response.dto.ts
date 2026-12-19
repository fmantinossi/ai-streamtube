import { ApiProperty } from '@nestjs/swagger';

export class VideoDetailsResponseDto {
  @ApiProperty({
    format: 'uuid',
    required: false,
    description: 'Only present when the caller owns the video',
  })
  id?: string;

  @ApiProperty()
  publicId: string;

  @ApiProperty({ enum: ['DRAFT', 'PROCESSING', 'READY', 'ERROR'] })
  status: string;

  @ApiProperty()
  originalFilename: string;

  @ApiProperty()
  contentType: string;

  @ApiProperty()
  sizeBytes: number;

  @ApiProperty({ nullable: true, type: Number })
  durationSeconds: number | null;

  @ApiProperty({ nullable: true, type: Object })
  metadata: Record<string, unknown> | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Presigned thumbnail URL; null until the video is READY',
  })
  thumbnailUrl: string | null;

  @ApiProperty({
    required: false,
    nullable: true,
    type: String,
    description: 'Only present when the caller owns the video',
  })
  errorReason?: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}
