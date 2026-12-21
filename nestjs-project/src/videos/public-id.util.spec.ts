import { generatePublicId } from './public-id.util';

describe('generatePublicId', () => {
  it('returns a 12-character URL-safe base62 id', () => {
    const id = generatePublicId();
    expect(id).toHaveLength(12);
    expect(id).toMatch(/^[A-Za-z0-9]{12}$/);
  });

  it('produces distinct ids across many calls', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) {
      ids.add(generatePublicId());
    }
    expect(ids.size).toBe(200);
  });
});
