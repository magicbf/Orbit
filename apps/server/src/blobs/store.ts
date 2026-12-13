import type { Config } from '../config';
import { DiskBlobStore } from './disk';
import { S3BlobStore } from './s3';

export interface BlobStore {
  put(id: string, bytes: Uint8Array): Promise<void>;
  /** The stored bytes, or `null` when there is no such blob. */
  get(id: string): Promise<Uint8Array | null>;
  /** Removes the blob; an unknown id is fine. */
  delete(id: string): Promise<void>;
}

/** A 22-char content id (16 bytes in base64url, so the last char has only 4 meaningful bits). */
const BLOB_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

export function isBlobId(id: string): boolean {
  return BLOB_ID.test(id);
}

export function assertBlobId(id: string): void {
  if (!BLOB_ID.test(id)) throw new Error('invalid blob id');
}

export function createBlobStore(cfg: Config['blobs']): BlobStore {
  return cfg.kind === 'disk' ? new DiskBlobStore(cfg.dir) : new S3BlobStore(cfg);
}
