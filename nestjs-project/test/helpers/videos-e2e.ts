import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { DomainExceptionFilter } from '../../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../../src/common/filters/validation-exception.filter';
import { Channel } from '../../src/channels/entities/channel.entity';
import { StorageService } from '../../src/storage/storage.service';
import { User } from '../../src/users/entities/user.entity';
import { Video, VideoStatus } from '../../src/videos/entities/video.entity';

/** The container cannot reach the browser-facing storage host; sign with the internal one. */
export function useInternalStorageHostForSigning(): void {
  process.env.STORAGE_PUBLIC_ENDPOINT = process.env.STORAGE_ENDPOINT;
}

export async function createApp(): Promise<INestApplication> {
  useInternalStorageHostForSigning();
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleFixture.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new ValidationExceptionFilter(),
  );
  await app.init();
  return app;
}

export interface TestChannelUser {
  userId: string;
  channelId: string;
  token: string;
}

let counter = 0;

/** Creates a confirmed user with a channel and mints its access token. */
export async function createUserWithToken(
  app: INestApplication,
): Promise<TestChannelUser> {
  const dataSource = app.get(DataSource);
  const n = `${Date.now()}${++counter}`;
  const user = await dataSource.getRepository(User).save({
    email: `e2e_${n}@example.com`,
    password: 'x',
    is_confirmed: true,
  });
  const channel = await dataSource.getRepository(Channel).save({
    name: `e2e ${n}`,
    nickname: `e2e-${n}`,
    user_id: user.id,
  });
  const token = app.get(JwtService).sign({ sub: user.id, email: user.email });
  return { userId: user.id, channelId: channel.id, token };
}

export async function putPart(url: string, size: number): Promise<string> {
  const response = await fetch(url, {
    method: 'PUT',
    body: new Uint8Array(size).fill(1),
  });
  if (response.status !== 200) {
    throw new Error(`Part upload failed with ${response.status}`);
  }
  return response.headers.get('etag') as string;
}

/** supertest types `res.body` as `any`; this gives it an explicit shape. */
export function bodyOf<T>(res: { body: unknown }): T {
  return res.body as T;
}

export interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

export interface InitiateBody {
  id: string;
  publicId: string;
  status: string;
  partSize: number;
  partCount: number;
}

export interface PartsBody {
  parts: { partNumber: number; url: string }[];
}

export interface StatusBody {
  id: string;
  publicId: string;
  status: string;
}

export interface SeedVideoOptions {
  channelId: string;
  publicId: string;
  status: VideoStatus;
  errorReason?: string | null;
  sizeBytes?: number;
  withObject?: boolean;
}

/** Inserts a video row and (optionally) a real object in the storage. */
export async function seedVideo(
  app: INestApplication,
  options: SeedVideoOptions,
): Promise<Video> {
  const sizeBytes = options.sizeBytes ?? 4096;
  const id = randomUUID();
  const video = await app
    .get(DataSource)
    .getRepository(Video)
    .save({
      id,
      public_id: options.publicId,
      channel_id: options.channelId,
      status: options.status,
      original_filename: 'my movie.mp4',
      content_type: 'video/mp4',
      size_bytes: sizeBytes,
      storage_key: `videos/${id}/original.mp4`,
      thumbnail_key:
        options.status === VideoStatus.READY
          ? `videos/${id}/thumbnail.jpg`
          : null,
      duration_seconds: options.status === VideoStatus.READY ? 12.5 : null,
      error_reason: options.errorReason ?? null,
    });
  if (options.withObject ?? options.status !== VideoStatus.DRAFT) {
    const storage = app.get(StorageService);
    await storage.putObject(
      video.storage_key,
      Buffer.alloc(sizeBytes, 1),
      'video/mp4',
    );
    if (video.thumbnail_key) {
      await storage.putObject(
        video.thumbnail_key,
        Buffer.from([0xff, 0xd8, 0xff]),
        'image/jpeg',
      );
    }
  }
  return video;
}
