/** The longest side of a sent photo (client-core limit: width and height 1 to 2048). */
export const MAX_SIDE = 2048;
/** The biggest file read from the device: bigger ones are refused before they are decoded. */
export const MAX_INPUT_BYTES = 52_428_800;
/** The biggest redrawn photo (`LIMITS.maxBlobBytes`). */
const MAX_OUTPUT_BYTES = 10_485_760;
const JPEG_QUALITY = 0.85;

export type PhotoErrorCode = 'too_large' | 'unreadable';

export class PhotoError extends Error {
  readonly code: PhotoErrorCode;
  constructor(code: PhotoErrorCode) {
    super(code);
    this.name = 'PhotoError';
    this.code = code;
  }
}

/** The text shown for a photo that cannot be used. */
export function describePhotoError(e: unknown): string {
  return e instanceof PhotoError && e.code === 'too_large' ? 'This photo is too large.' : "This photo can't be opened.";
}

/** The size that fits `max` on its longest side, same shape, whole pixels of at least 1; never larger than the input. */
export function fitWithin(w: number, h: number, max: number): { width: number; height: number } {
  const longest = Math.max(w, h);
  if (longest <= max) return { width: w, height: h };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/**
 * Redraws a picked or pasted image to a clean JPEG: decoded upright (EXIF rotation applied), scaled down to 2048 px
 * at most, on a white ground (a transparent PNG does not turn black), without any metadata (a canvas keeps none).
 */
export async function redrawPhoto(file: Blob): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  if (file.size > MAX_INPUT_BYTES) throw new PhotoError('too_large');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    if (Math.max(bitmap.width, bitmap.height) > MAX_SIDE) {
      // Too big to keep decoded (an 8000 px photo is about 256 MB): let the decoder scale it while it reads it again.
      const size = fitWithin(bitmap.width, bitmap.height, MAX_SIDE);
      bitmap.close();
      bitmap = await createImageBitmap(file, {
        imageOrientation: 'from-image',
        resizeWidth: size.width,
        resizeHeight: size.height,
        resizeQuality: 'high',
      });
    }
  } catch {
    throw new PhotoError('unreadable');
  }
  try {
    if (!(bitmap.width >= 1 && bitmap.height >= 1)) throw new PhotoError('unreadable');
    const { width, height } = fitWithin(bitmap.width, bitmap.height, MAX_SIDE);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new PhotoError('unreadable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (blob === null) throw new PhotoError('unreadable');
    if (blob.size > MAX_OUTPUT_BYTES) throw new PhotoError('too_large');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height };
  } catch (e) {
    throw e instanceof PhotoError ? e : new PhotoError('unreadable');
  } finally {
    bitmap.close();
  }
}
