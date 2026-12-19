import { generatePublicId, PUBLIC_ID_LENGTH } from './public-id.util';

describe('generatePublicId', () => {
  it('should return an 11-character base64url string', () => {
    for (let i = 0; i < 50; i++) {
      expect(generatePublicId()).toMatch(/^[A-Za-z0-9_-]{11}$/);
    }
    expect(PUBLIC_ID_LENGTH).toBe(11);
  });

  it('should not repeat across a large sample', () => {
    const ids = new Set(Array.from({ length: 5000 }, generatePublicId));

    expect(ids.size).toBe(5000);
  });
});
