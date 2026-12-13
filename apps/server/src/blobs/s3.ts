import { createHash } from 'node:crypto';
import type { Config } from '../config';
import { signV4 } from './sigv4';
import { assertBlobId, type BlobStore } from './store';

type S3Config = Extract<Config['blobs'], { kind: 's3' }>;

/** Path-style S3 client: `<endpoint>/<bucket>/<id>`. Errors carry the status only, never the body. */
export class S3BlobStore implements BlobStore {
  constructor(
    private readonly cfg: S3Config,
    private readonly timeoutMs = 30_000,
  ) {}

  private async call(method: string, id: string, body?: Uint8Array): Promise<Response> {
    assertBlobId(id);
    const base = this.cfg.endpoint.replace(/\/+$/, '');
    const url = new URL(`${base}/${encodeURIComponent(this.cfg.bucket)}/${id}`);
    const payload = body ?? new Uint8Array(0);
    const headers = signV4(
      {
        method,
        url,
        headers: {},
        payloadSha256Hex: createHash('sha256').update(payload).digest('hex'),
      },
      {
        accessKeyId: this.cfg.accessKeyId,
        secretAccessKey: this.cfg.secretAccessKey,
        region: this.cfg.region,
        service: 's3',
      },
      new Date(),
    );
    // The cast keeps this file compiling under client-core's DOM typings, where a Uint8Array is not a BodyInit.
    // A hung or redirecting store must not hold a request open or lead the signed request elsewhere.
    const init: NonNullable<Parameters<typeof fetch>[1]> = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    };
    if (body) init.body = body as never;
    return fetch(url, init);
  }

  async put(id: string, bytes: Uint8Array): Promise<void> {
    const res = await this.call('PUT', id, bytes);
    await res.arrayBuffer();
    if (!res.ok) throw new Error(`blob store put failed: ${res.status}`);
  }

  async get(id: string): Promise<Uint8Array | null> {
    const res = await this.call('GET', id);
    if (res.status === 404) {
      await res.arrayBuffer();
      return null;
    }
    if (!res.ok) {
      await res.arrayBuffer();
      throw new Error(`blob store get failed: ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async delete(id: string): Promise<void> {
    const res = await this.call('DELETE', id);
    await res.arrayBuffer();
    if (!res.ok && res.status !== 404) throw new Error(`blob store delete failed: ${res.status}`);
  }
}
