import {
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

export class InitiateUploadDto {
  /** Original file name, without path separators. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  @Matches(/^[^/\\]+$/, {
    message: 'filename must not contain path separators',
  })
  filename: string;

  /** One of video/mp4, video/quicktime, video/x-matroska, video/webm. */
  @IsString()
  @IsNotEmpty()
  contentType: string;

  /** Total file size in bytes (at most 10 GiB). */
  @IsInt()
  @Min(1)
  sizeBytes: number;
}
