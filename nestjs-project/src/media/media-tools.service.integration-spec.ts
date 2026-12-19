/**
 * The fixture was generated with:
 *   ffmpeg -f lavfi -i testsrc=duration=3:size=320x240:rate=15 \
 *     -f lavfi -i sine=frequency=440:duration=3 -c:v libx264 -pix_fmt yuv420p \
 *     -c:a aac -shortest -movflags +faststart src/test/fixtures/sample.mp4
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { StorageService } from '../storage/storage.service';
import { MediaProcessingError } from './media-processing.error';
import { MediaToolsService } from './media-tools.service';

const storageConfig = {
  endpoint: process.env.STORAGE_ENDPOINT ?? 'http://storage:9000',
  publicEndpoint: process.env.STORAGE_ENDPOINT ?? 'http://storage:9000',
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKey: process.env.STORAGE_ACCESS_KEY ?? 'streamtube',
  secretKey: process.env.STORAGE_SECRET_KEY ?? 'streamtube-secret',
  bucket: process.env.STORAGE_BUCKET ?? 'videos',
  presignTtlSeconds: 300,
};

describe('MediaToolsService (integration: real ffprobe/ffmpeg + storage)', () => {
  const media = new MediaToolsService();
  const storage = new StorageService(storageConfig);
  const keys: string[] = [];

  async function upload(body: Buffer, contentType: string): Promise<string> {
    const key = `videos/media-test-${randomUUID()}/original.bin`;
    keys.push(key);
    await storage.putObject(key, body, contentType);
    return storage.presignInternalGet(key);
  }

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
  });

  const sample = readFileSync(join(__dirname, '../test/fixtures/sample.mp4'));

  it('should probe duration and codec info from a presigned URL', async () => {
    const url = await upload(sample, 'video/mp4');

    const result = await media.probe(url);

    expect(result.durationSeconds).toBeCloseTo(3, 0);
    expect(result.metadata).toMatchObject({
      video: { codec: 'h264', width: 320, height: 240 },
      audio: { codec: 'aac' },
    });
  });

  it('should extract a JPEG thumbnail', async () => {
    const url = await upload(sample, 'video/mp4');

    const thumbnail = await media.extractThumbnail(url, 3);

    expect([...thumbnail.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  });

  it('should reject a file that is not a video', async () => {
    const url = await upload(
      Buffer.from('definitely not a video'),
      'video/mp4',
    );

    await expect(media.probe(url)).rejects.toBeInstanceOf(MediaProcessingError);
  });

  it('should reject an object that does not exist, without leaking the URL', async () => {
    const url = await storage.presignInternalGet(
      `videos/missing-${randomUUID()}/original.mp4`,
    );

    const error = await media.probe(url).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MediaProcessingError);
    expect((error as Error).message).not.toContain('X-Amz-Signature');
    expect((error as Error).message).not.toContain(new URL(url).host);
  });

  it('should kill the process on timeout', async () => {
    const url = await upload(sample, 'video/mp4');

    await expect(media.probe(url, 1)).rejects.toThrow('timed out');
  });
});
