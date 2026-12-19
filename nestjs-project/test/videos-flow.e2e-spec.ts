/**
 * Full flow against the real stack: API (in-process) + the `worker` Compose
 * service + Postgres + Redis + object storage. The worker container must be up
 * (`docker compose up -d`); without it the video never leaves PROCESSING.
 */
import { INestApplication } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import {
  bodyOf,
  createApp,
  createUserWithToken,
  type InitiateBody,
  type PartsBody,
  type StatusBody,
  type TestChannelUser,
} from './helpers/videos-e2e';

jest.setTimeout(90000);

interface DetailsBody extends StatusBody {
  durationSeconds: number | null;
  metadata: Record<string, unknown> | null;
  thumbnailUrl: string | null;
  errorReason?: string | null;
}

const sample = readFileSync(join(__dirname, '../src/test/fixtures/sample.mp4'));

describe('Videos full flow (e2e: API + worker + DB + Redis + storage)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let owner: TestChannelUser;
  const keys: string[] = [];

  beforeAll(async () => {
    app = (await createApp()) as INestApplication<App>;
    dataSource = app.get(DataSource);
    storage = app.get(StorageService);
  });

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    owner = await createUserWithToken(app);
  });

  const authed = () => ['Authorization', `Bearer ${owner.token}`] as const;

  /** initiate → PUT the bytes straight to the storage → complete (202). */
  async function upload(body: Buffer, filename: string) {
    const initiated = bodyOf<InitiateBody>(
      await request(app.getHttpServer())
        .post('/videos')
        .set(...authed())
        .send({
          filename,
          contentType: 'video/mp4',
          sizeBytes: body.length,
        })
        .expect(201),
    );
    keys.push(
      `videos/${initiated.id}/original.mp4`,
      `videos/${initiated.id}/thumbnail.jpg`,
    );

    const parts = bodyOf<PartsBody>(
      await request(app.getHttpServer())
        .post(`/videos/${initiated.id}/upload/parts`)
        .set(...authed())
        .send({ partNumbers: [1] })
        .expect(200),
    );
    const partUrl = new URL(parts.parts[0].url);
    // The bytes go to the storage host, never to the API.
    expect(partUrl.origin).toBe(
      new URL(process.env.STORAGE_ENDPOINT as string).origin,
    );

    const put = await fetch(partUrl, {
      method: 'PUT',
      body: new Uint8Array(body),
    });
    expect(put.status).toBe(200);
    const etag = put.headers.get('etag') as string;

    const completed = await request(app.getHttpServer())
      .post(`/videos/${initiated.id}/upload/complete`)
      .set(...authed())
      .send({ parts: [{ partNumber: 1, etag }] })
      .expect(202);
    expect(bodyOf<StatusBody>(completed).status).toBe('PROCESSING');
    return initiated;
  }

  async function waitForTerminalStatus(publicId: string): Promise<DetailsBody> {
    const deadline = Date.now() + 70000;
    for (;;) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${publicId}`)
        .set(...authed())
        .expect(200);
      const details = bodyOf<DetailsBody>(res);
      if (details.status !== 'PROCESSING' || Date.now() > deadline) {
        return details;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  it('takes a real video from upload to READY, then streams and downloads it', async () => {
    const video = await upload(sample, 'my clip.mp4');

    const details = await waitForTerminalStatus(video.publicId);

    expect(details.status).toBe('READY');
    expect(details.durationSeconds).toBeCloseTo(3, 0);
    expect(details.metadata).not.toBeNull();
    const row = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });
    expect(
      await storage.headObject(row.thumbnail_key as string),
    ).not.toBeNull();

    // Anonymous viewer now that it is READY: stream → 302 → Range → 206.
    const stream = await request(app.getHttpServer())
      .get(`/videos/${video.publicId}/stream`)
      .expect(302);
    const ranged = await fetch(stream.headers.location, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(1024);

    const download = await request(app.getHttpServer())
      .get(`/videos/${video.publicId}/download`)
      .expect(302);
    const file = await fetch(download.headers.location);
    expect(file.headers.get('content-disposition')).toContain(
      'attachment; filename="my clip.mp4"',
    );
  });

  it('ends a corrupted video in ERROR processing_failed after the retries', async () => {
    const video = await upload(
      Buffer.from('definitely not a video'),
      'broken.mp4',
    );

    const details = await waitForTerminalStatus(video.publicId);

    expect(details.status).toBe('ERROR');
    expect(details.errorReason).toBe('processing_failed');
    expect(details.thumbnailUrl).toBeNull();
    // Hidden from everyone but the owner.
    await request(app.getHttpServer())
      .get(`/videos/${video.publicId}`)
      .expect(404);
  });
});
