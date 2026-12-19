import { ApiProperty } from '@nestjs/swagger';

export class InitiateUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ description: '11-character public identifier' })
  publicId: string;

  @ApiProperty({ example: 'DRAFT' })
  status: string;

  @ApiProperty({ description: 'Bytes per part', example: 104857600 })
  partSize: number;

  @ApiProperty({ description: 'Number of parts the file is split into' })
  partCount: number;
}

export class PresignedPartDto {
  @ApiProperty()
  partNumber: number;

  @ApiProperty({ description: 'Presigned PUT URL on the public storage host' })
  url: string;
}

export class PresignPartsResponseDto {
  @ApiProperty({ type: [PresignedPartDto] })
  parts: PresignedPartDto[];
}

export class CompleteUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  publicId: string;

  @ApiProperty({ example: 'PROCESSING' })
  status: string;
}
