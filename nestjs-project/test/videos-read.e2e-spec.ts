import { INestApplication } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { VideoStatus } from '../src/videos/entities/video.entity';
import {
  bodyOf,
  createApp,
  createUserWithToken,
  type ErrorBody,
  seedVideo,
  type TestChannelUser,
} from './helpers/videos-e2e';

interface DetailsBody {
  id?: string;
  publicId: string;
  status: string;
  errorReason?: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
}

describe('Videos read, stream and download (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let owner: TestChannelUser;
  let stranger: TestChannelUser;

  beforeAll(async () => {
    app = (await createApp()) as INestApplication<App>;
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    owner = await createUserWithToken(app);
    stranger = await createUserWithToken(app);
  });

  const get = (path: string, user?: TestChannelUser) => {
    const req = request(app.getHttpServer()).get(path);
    return user ? req.set('Authorization', `Bearer ${user.token}`) : req;
  };

  describe('anonymous access to a READY video', () => {
    beforeEach(async () => {
      await seedVideo(app, {
        channelId: owner.channelId,
        publicId: 'readyVideo1',
        status: VideoStatus.READY,
      });
    });

    it('returns details without id or errorReason, with a thumbnail URL', async () => {
      const res = await get('/videos/readyVideo1').expect(200);
      const body = bodyOf<DetailsBody>(res);

      expect(body.status).toBe('READY');
      expect(body).not.toHaveProperty('id');
      expect(body).not.toHaveProperty('errorReason');
      expect(body.durationSeconds).toBe(12.5);
      expect((await fetch(body.thumbnailUrl as string)).status).toBe(200);
    });

    it('stream answers 302 and the Location serves Range requests as 206', async () => {
      const res = await get('/videos/readyVideo1/stream').expect(302);

      const location = res.headers.location;
      expect(new URL(location).host).toBe(
        new URL(process.env.STORAGE_ENDPOINT as string).host,
      );
      const ranged = await fetch(location, {
        headers: { Range: 'bytes=0-1023' },
      });
      expect(ranged.status).toBe(206);
      expect((await ranged.arrayBuffer()).byteLength).toBe(1024);
    });

    it('download answers 302 and the Location forces an attachment', async () => {
      const res = await get('/videos/readyVideo1/download').expect(302);

      const file = await fetch(res.headers.location);
      expect(file.headers.get('content-disposition')).toContain(
        'attachment; filename="my movie.mp4"',
      );
    });

    it('treats an invalid token as anonymous instead of answering 401', async () => {
      await request(app.getHttpServer())
        .get('/videos/readyVideo1')
        .set('Authorization', 'Bearer not-a-jwt')
        .expect(200);
    });

    it('shows the owner the id, and other users no id', async () => {
      const asOwner = bodyOf<DetailsBody>(
        await get('/videos/readyVideo1', owner).expect(200),
      );
      const asStranger = bodyOf<DetailsBody>(
        await get('/videos/readyVideo1', stranger).expect(200),
      );

      expect(asOwner.id).toBeDefined();
      expect(asStranger).not.toHaveProperty('id');
    });
  });

  describe.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.ERROR])(
    'a %s video',
    (status) => {
      beforeEach(async () => {
        await seedVideo(app, {
          channelId: owner.channelId,
          publicId: 'hiddenVid01',
          status,
          errorReason:
            status === VideoStatus.ERROR ? 'processing_failed' : null,
        });
      });

      it.each(['', '/stream', '/download'])(
        'is a 404 VIDEO_NOT_FOUND on %s for anonymous and other users',
        async (suffix) => {
          for (const viewer of [undefined, stranger]) {
            const res = await get(
              `/videos/hiddenVid01${suffix}`,
              viewer,
            ).expect(404);

            expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_NOT_FOUND');
          }
        },
      );

      it('is visible to the owner in the details, including the error reason', async () => {
        const body = bodyOf<DetailsBody>(
          await get('/videos/hiddenVid01', owner).expect(200),
        );

        expect(body.status).toBe(status);
        expect(body.id).toBeDefined();
        if (status === VideoStatus.ERROR) {
          expect(body.errorReason).toBe('processing_failed');
        }
      });

      if (status === VideoStatus.DRAFT) {
        it('answers 409 VIDEO_FILE_UNAVAILABLE to the owner on stream and download', async () => {
          for (const path of ['stream', 'download']) {
            const res = await get(`/videos/hiddenVid01/${path}`, owner).expect(
              409,
            );

            expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_FILE_UNAVAILABLE');
          }
        });
      } else {
        it('streams to the owner with a 302', async () => {
          await get('/videos/hiddenVid01/stream', owner).expect(302);
        });
      }
    },
  );

  it('returns 404 for an unknown public id', async () => {
    const res = await get('/videos/doesNotExis').expect(404);

    expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_NOT_FOUND');
  });

  it('keeps the upload routes protected (no @Public leak)', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send({ filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 1 })
      .expect(401);
  });
});
