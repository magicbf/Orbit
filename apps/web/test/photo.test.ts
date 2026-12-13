import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhotoError, fitWithin, redrawPhoto } from '../src/app/photo';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fitWithin', () => {
  it('scales the longest side down to the maximum and never up', () => {
    expect(fitWithin(4000, 3000, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(fitWithin(1000, 3000, 2048)).toEqual({ width: 683, height: 2048 });
    expect(fitWithin(100, 50, 2048)).toEqual({ width: 100, height: 50 });
    expect(fitWithin(1, 1, 2048)).toEqual({ width: 1, height: 1 });
  });

  it('gives whole pixels of at least 1, even for a thin strip', () => {
    const r = fitWithin(8000, 2, 2048);
    expect(r).toEqual({ width: 2048, height: 1 });
    expect(fitWithin(8000, 8000, 2048)).toEqual({ width: 2048, height: 2048 });
  });
});

interface Stubs {
  createImageBitmap: ReturnType<typeof vi.fn>;
  ctx: { fillStyle: string; fillRect: ReturnType<typeof vi.fn>; drawImage: ReturnType<typeof vi.fn> };
  toBlob: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  order: string[];
}

function stub(bitmap: { width: number; height: number }, jpeg: Blob | null = new Blob([new Uint8Array([0xff, 0xd8, 1, 2])])): Stubs {
  const order: string[] = [];
  const close = vi.fn();
  const createImageBitmap = vi.fn(async () => ({ ...bitmap, close }));
  const ctx = {
    fillStyle: '',
    fillRect: vi.fn(() => order.push(`fill:${ctx.fillStyle}`)),
    drawImage: vi.fn(() => order.push('draw')),
  };
  const toBlob = vi.fn((cb: BlobCallback) => cb(jpeg));
  vi.stubGlobal('createImageBitmap', createImageBitmap);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(toBlob as never);
  return { createImageBitmap, ctx, toBlob, close, order };
}

describe('redrawPhoto', () => {
  it('refuses a file over 50 MiB without decoding it', async () => {
    const s = stub({ width: 10, height: 10 });
    const big = new Blob([]);
    Object.defineProperty(big, 'size', { value: 52_428_801 });
    await expect(redrawPhoto(big)).rejects.toMatchObject({ code: 'too_large' });
    expect(s.createImageBitmap).not.toHaveBeenCalled();
  });

  it('a file that cannot be decoded is unreadable', async () => {
    stub({ width: 1, height: 1 });
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('nope')));
    const e = await redrawPhoto(new Blob(['x'])).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PhotoError);
    expect(e).toMatchObject({ code: 'unreadable' });
  });

  it('decodes upright, fills white first, scales down and encodes JPEG at 0.85', async () => {
    const s = stub({ width: 4000, height: 3000 });
    const file = new Blob(['x']);
    const r = await redrawPhoto(file);
    expect(s.createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    expect(s.order).toEqual(['fill:#ffffff', 'draw']);
    expect(s.ctx.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2048, 1536);
    expect(s.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.85);
    expect(r).toEqual({ bytes: new Uint8Array([0xff, 0xd8, 1, 2]), width: 2048, height: 1536 });
    expect(s.close).toHaveBeenCalled();
  });

  it('keeps a 1x1 image as it is', async () => {
    stub({ width: 1, height: 1 });
    expect(await redrawPhoto(new Blob(['x']))).toMatchObject({ width: 1, height: 1 });
  });

  it('an encoder that returns nothing is unreadable', async () => {
    stub({ width: 5, height: 5 }, null);
    await expect(redrawPhoto(new Blob(['x']))).rejects.toMatchObject({ code: 'unreadable' });
  });
});

describe('redrawPhoto memory bound', () => {
  it('decodes a photo over 2048 px again at the fitted size, orientation kept, and draws that', async () => {
    const s = stub({ width: 8000, height: 4000 });
    const file = new Blob(['x']);
    const r = await redrawPhoto(file);
    expect(s.createImageBitmap).toHaveBeenCalledTimes(2);
    expect(s.createImageBitmap).toHaveBeenLastCalledWith(file, {
      imageOrientation: 'from-image',
      resizeWidth: 2048,
      resizeHeight: 1024,
      resizeQuality: 'high',
    });
    expect(s.close).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ width: 2048, height: 1024 });
  });

  it('decodes once when the photo already fits', async () => {
    const s = stub({ width: 2048, height: 100 });
    await redrawPhoto(new Blob(['x']));
    expect(s.createImageBitmap).toHaveBeenCalledTimes(1);
  });
});
