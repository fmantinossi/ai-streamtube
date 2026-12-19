import { originalKey, thumbnailKey, videoPrefix } from './storage-keys';

describe('storage-keys', () => {
  it('should prefix every key with videos/{id}/', () => {
    expect(videoPrefix('abc')).toBe('videos/abc/');
    expect(originalKey('abc', 'My Movie.MP4')).toBe('videos/abc/original.mp4');
    expect(thumbnailKey('abc')).toBe('videos/abc/thumbnail.jpg');
  });

  it('should fall back to .bin when the filename has no usable extension', () => {
    expect(originalKey('abc', 'movie')).toBe('videos/abc/original.bin');
    expect(originalKey('abc', 'movie.')).toBe('videos/abc/original.bin');
  });

  it('should never leak path separators from the filename into the key', () => {
    expect(originalKey('abc', '../../etc/passwd.mkv')).toBe(
      'videos/abc/original.mkv',
    );
  });
});
