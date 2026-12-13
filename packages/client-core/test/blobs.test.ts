import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './helpers/world';

describe('blob API against the server', () => {
  let world: World;
  afterEach(async () => {
    await world.close();
  });

  it('uploads and downloads bytes; the world exposes the store', async () => {
    world = await createWorld();
    const c = world.newClient('blob');
    await world.signUp(c);
    const api = c.core.api;
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const id = await api.uploadBlob(bytes);
    expect([...(await world.blobs.get(id))!]).toEqual([1, 2, 3, 250]);
    expect([...(await api.downloadBlob(id))!]).toEqual([1, 2, 3, 250]);
    expect(await api.downloadBlob('AAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
  });
});
