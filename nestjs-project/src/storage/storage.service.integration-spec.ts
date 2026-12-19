import { randomUUID } from 'crypto';
import { type CompletedPart, StorageService } from './storage.service';

const MIB = 1024 * 1024;

const baseConfig = () => ({
  endpoint: process.env.STORAGE_ENDPOINT ?? 'http://storage:9000',
  publicEndpoint: process.env.STORAGE_ENDPOINT ?? 'http://storage:9000',
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKey: process.env.STORAGE_ACCESS_KEY ?? 'streamtube',
  secretKey: process.env.STORAGE_SECRET_KEY ?? 'streamtube-secret',
  bucket: process.env.STORAGE_BUCKET ?? 'videos',
  presignTtlSeconds: 300,
});

describe('StorageService (integration, real storage)', () => {
  let service: StorageService;
  const createdKeys: string[] = [];

  const newKey = (): string => {
    const key = `videos/test-${randomUUID()}/original.bin`;
    createdKeys.push(key);
    return key;
  };

  async function putPart(url: string, size: number): Promise<string> {
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(size).fill(7),
    });
    expect(response.status).toBe(200);
    const etag = response.headers.get('etag');
    expect(etag).toBeTruthy();
    return etag as string;
  }

  async function uploadObject(key: string): Promise<number> {
    const uploadId = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    const sizes = [5 * MIB, 1024];
    const parts: CompletedPart[] = [];
    for (const [index, size] of sizes.entries()) {
      const partNumber = index + 1;
      const url = await service.presignUploadPart(key, uploadId, partNumber);
      parts.push({ partNumber, etag: await putPart(url, size) });
    }
    await service.completeMultipartUpload(key, uploadId, parts);
    return sizes[0] + sizes[1];
  }

  beforeAll(() => {
    service = new StorageService(baseConfig());
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await service.deleteObject(key);
    }
  });

  it('should complete a two-part multipart upload and report the summed size', async () => {
    const key = newKey();

    const total = await uploadObject(key);
    const info = await service.headObject(key);

    expect(info?.contentLength).toBe(total);
  });

  it('should serve a ranged read from a presigned GET with 206', async () => {
    const key = newKey();
    await uploadObject(key);

    const url = await service.presignGet(key);
    const response = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
    const body = await response.arrayBuffer();

    expect(response.status).toBe(206);
    expect(body.byteLength).toBe(1024);
  });

  it('should honor Content-Disposition on a presigned download URL', async () => {
    const key = newKey();
    await service.putObject(key, Buffer.from('hello'), 'text/plain');

    const url = await service.presignGet(key, {
      contentDisposition: 'attachment; filename="movie.mp4"',
    });
    const response = await fetch(url);

    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="movie.mp4"',
    );
  });

  it('should return null from headObject for a missing key', async () => {
    expect(
      await service.headObject(`videos/missing-${randomUUID()}/x.bin`),
    ).toBeNull();
  });

  it('should tolerate aborting the same upload twice', async () => {
    const key = newKey();
    const uploadId = await service.createMultipartUpload(key, 'video/mp4');

    await service.abortMultipartUpload(key, uploadId);

    await expect(
      service.abortMultipartUpload(key, uploadId),
    ).resolves.toBeUndefined();
  });

  it('should delete an object', async () => {
    const key = newKey();
    await service.putObject(key, Buffer.from('x'), 'text/plain');

    await service.deleteObject(key);

    expect(await service.headObject(key)).toBeNull();
  });

  it('should sign part URLs with the public host and internal reads with the internal host', async () => {
    const split = new StorageService({
      ...baseConfig(),
      publicEndpoint: 'http://localhost:9000',
    });
    const key = newKey();

    const partUrl = await split.presignUploadPart(key, 'upload-id', 1);
    const getUrl = await split.presignGet(key);
    const internalUrl = await split.presignInternalGet(key);

    expect(new URL(partUrl).host).toBe('localhost:9000');
    expect(new URL(getUrl).host).toBe('localhost:9000');
    expect(new URL(internalUrl).host).toBe(new URL(baseConfig().endpoint).host);
  });
});
