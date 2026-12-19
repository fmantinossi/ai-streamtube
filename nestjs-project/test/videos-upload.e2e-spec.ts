import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import { QUEUES } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  createApp,
  bodyOf,
  createUserWithToken,
  type ErrorBody,
  type InitiateBody,
  type PartsBody,
  putPart,
  type StatusBody,
  type TestChannelUser,
} from './helpers/videos-e2e';

describe('Videos upload (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let owner: TestChannelUser;
  let queue: Queue;
  let storage: StorageService;

  beforeAll(async () => {
    app = (await createApp()) as INestApplication<App>;
    dataSource = app.get(DataSource);
    queue = app.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING));
    storage = app.get(StorageService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    owner = await createUserWithToken(app);
  });

  const auth = (user: TestChannelUser = owner) =>
    ['Authorization', `Bearer ${user.token}`] as const;

  const initiate = (body: object = {}, user: TestChannelUser = owner) =>
    request(app.getHttpServer())
      .post('/videos')
      .set(...auth(user))
      .send({
        filename: 'movie.mp4',
        contentType: 'video/mp4',
        sizeBytes: 1048576,
        ...body,
      });

  describe('POST /videos', () => {
    it('returns 201 with a DRAFT, an 11-char publicId and the part layout', async () => {
      const res = await initiate().expect(201);

      expect(bodyOf<InitiateBody>(res)).toMatchObject({
        status: 'DRAFT',
        partSize: 104857600,
        partCount: 1,
      });
      expect(bodyOf<InitiateBody>(res).publicId).toHaveLength(11);
    });

    it('returns 401 without a token', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({
          filename: 'a.mp4',
          contentType: 'video/mp4',
          sizeBytes: 1,
        })
        .expect(401);
    });

    it('returns 413 VIDEO_TOO_LARGE above 10 GiB', async () => {
      const res = await initiate({ sizeBytes: 10737418241 }).expect(413);

      expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_TOO_LARGE');
    });

    it('returns 415 UNSUPPORTED_VIDEO_TYPE for a non-video type', async () => {
      const res = await initiate({ contentType: 'text/plain' }).expect(415);

      expect(bodyOf<ErrorBody>(res).error).toBe('UNSUPPORTED_VIDEO_TYPE');
    });

    it('returns 400 VALIDATION_ERROR for a bad body', async () => {
      const res = await initiate({
        sizeBytes: 'big',
        filename: 'a/b.mp4',
      }).expect(400);

      expect(bodyOf<ErrorBody>(res).error).toBe('VALIDATION_ERROR');
    });

    it('accepts 10 GiB and advertises 103 parts without receiving any bytes', async () => {
      const res = await initiate({ sizeBytes: 10737418240 }).expect(201);

      expect(bodyOf<InitiateBody>(res).partCount).toBe(103);
    });
  });

  describe('upload flow', () => {
    it('presigns parts, accepts a direct PUT to the storage and completes with 202', async () => {
      const video = bodyOf<InitiateBody>(await initiate({ sizeBytes: 2000 }));
      const parts = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set(...auth())
        .send({ partNumbers: [1] })
        .expect(200);

      const url = bodyOf<PartsBody>(parts).parts[0].url;
      expect(new URL(url).host).toBe(
        new URL(process.env.STORAGE_ENDPOINT as string).host,
      );
      const etag = await putPart(url, 2000);
      const done = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set(...auth())
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      expect(bodyOf<StatusBody>(done)).toMatchObject({
        id: video.id,
        status: 'PROCESSING',
      });
      expect((await queue.getJob(video.id))?.name).toBe('process-video');
      await queue.remove(video.id);
      await storage.deleteObject(`videos/${video.id}/original.mp4`);
    });

    it('returns 409 VIDEO_INVALID_STATE on a repeated complete', async () => {
      const video = bodyOf<InitiateBody>(await initiate({ sizeBytes: 2000 }));
      const parts = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set(...auth())
        .send({ partNumbers: [1] });
      const etag = await putPart(bodyOf<PartsBody>(parts).parts[0].url, 2000);
      const body = { parts: [{ partNumber: 1, etag }] };
      await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set(...auth())
        .send(body)
        .expect(202);

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set(...auth())
        .send(body)
        .expect(409);

      expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_INVALID_STATE');
      await queue.remove(video.id);
      await storage.deleteObject(`videos/${video.id}/original.mp4`);
    });

    it('returns 422 UPLOAD_INCOMPLETE when the stored size differs from the declared one', async () => {
      const video = bodyOf<InitiateBody>(await initiate({ sizeBytes: 5000 }));
      const parts = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set(...auth())
        .send({ partNumbers: [1] });
      const etag = await putPart(bodyOf<PartsBody>(parts).parts[0].url, 1000);

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/complete`)
        .set(...auth())
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(422);

      expect(bodyOf<ErrorBody>(res).error).toBe('UPLOAD_INCOMPLETE');
    });

    it('returns 400 for part numbers beyond the part count', async () => {
      const video = bodyOf<InitiateBody>(await initiate());

      const res = await request(app.getHttpServer())
        .post(`/videos/${video.id}/upload/parts`)
        .set(...auth())
        .send({ partNumbers: [2] })
        .expect(400);

      expect(bodyOf<ErrorBody>(res).error).toBe('INVALID_UPLOAD_PARTS');
    });

    it('returns 204 on abort and removes the draft', async () => {
      const video = bodyOf<InitiateBody>(await initiate());

      await request(app.getHttpServer())
        .delete(`/videos/${video.id}/upload`)
        .set(...auth())
        .expect(204);

      expect(
        await dataSource.getRepository(Video).countBy({ id: video.id }),
      ).toBe(0);
    });
  });

  describe('authorization', () => {
    it('returns 404 VIDEO_NOT_FOUND to a user from another channel on every :id route', async () => {
      const video = bodyOf<InitiateBody>(await initiate());
      const stranger = await createUserWithToken(app);
      const s = auth(stranger);

      const responses = await Promise.all([
        request(app.getHttpServer())
          .post(`/videos/${video.id}/upload/parts`)
          .set(...s)
          .send({ partNumbers: [1] }),
        request(app.getHttpServer())
          .post(`/videos/${video.id}/upload/complete`)
          .set(...s)
          .send({ parts: [{ partNumber: 1, etag: 'x' }] }),
        request(app.getHttpServer())
          .delete(`/videos/${video.id}/upload`)
          .set(...s),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(bodyOf<ErrorBody>(res).error).toBe('VIDEO_NOT_FOUND');
      }
      const row = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });
      expect(row.status).toBe(VideoStatus.DRAFT);
    });

    it('returns 401 on :id routes without a token', async () => {
      await request(app.getHttpServer())
        .delete('/videos/00000000-0000-4000-8000-000000000000/upload')
        .expect(401);
    });
  });
});
