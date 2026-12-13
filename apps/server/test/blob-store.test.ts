import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskBlobStore } from '../src/blobs/disk';
import { S3BlobStore } from '../src/blobs/s3';
import { createBlobStore } from '../src/blobs/store';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const ID2 = 'BBBBBBBBBBBBBBBBBBBBBw';
const bytes = (...n: number[]): Uint8Array => new Uint8Array(n);

describe('DiskBlobStore', () => {
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const make = async (): Promise<DiskBlobStore> => {
    dir = await mkdtemp(join(tmpdir(), 'orbit-disk-'));
    return new DiskBlobStore(dir);
  };

  it('round-trips, replaces, and deletes', async () => {
    const s = await make();
    await s.put(ID, bytes(1, 2, 3));
    expect(await s.get(ID)).toEqual(bytes(1, 2, 3));
    await s.put(ID, bytes(9));
    expect(await s.get(ID)).toEqual(bytes(9));
    await s.delete(ID);
    expect(await s.get(ID)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it('returns null for an unknown id and deletes an unknown id quietly', async () => {
    const s = await make();
    expect(await s.get(ID2)).toBeNull();
    await expect(s.delete(ID2)).resolves.toBeUndefined();
  });

  it.each(['../etc/passwd', 'short', `${ID}x`, 'AAAAAAAAAAAAAAAAAAAAAB', 'AAAAAAAAAAAAAAAA/AAAAA'])(
    'rejects id %j before touching the disk',
    async (id) => {
      const s = await make();
      await expect(s.put(id, bytes(1))).rejects.toThrow();
      await expect(s.get(id)).rejects.toThrow();
      await expect(s.delete(id)).rejects.toThrow();
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it('is built by the factory', () => {
    expect(createBlobStore({ kind: 'disk', dir: tmpdir() })).toBeInstanceOf(DiskBlobStore);
  });
});

describe('S3BlobStore', () => {
  let server: Server;
  const stored = new Map<string, Buffer>();
  const seen: { method: string; url: string; auth: string; sha: string }[] = [];
  let fail = false;
  let mode: 'normal' | 'hang' | 'redirect' = 'normal';

  const start = async (timeoutMs?: number): Promise<S3BlobStore> => {
    server = createServer((req, res) => {
      if (mode === 'hang') return;
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('location', 'http://127.0.0.1:1/elsewhere');
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: String(req.headers['authorization'] ?? ''),
          sha: String(req.headers['x-amz-content-sha256'] ?? ''),
        });
        if (fail) {
          res.statusCode = 500;
          res.end('<Error>SECRET-BODY</Error>');
        } else if (req.method === 'PUT') {
          stored.set(req.url ?? '', Buffer.concat(chunks));
          res.statusCode = 200;
          res.end();
        } else if (req.method === 'GET') {
          const b = stored.get(req.url ?? '');
          res.statusCode = b ? 200 : 404;
          res.end(b);
        } else {
          res.statusCode = stored.delete(req.url ?? '') ? 204 : 404;
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    return new S3BlobStore({
      kind: 's3',
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'bkt',
      region: 'us-east-1',
      accessKeyId: 'AKID',
      secretAccessKey: 'TOP-SECRET-KEY',
    }, timeoutMs);
  };

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    stored.clear();
    seen.length = 0;
    fail = false;
    mode = 'normal';
  });

  it('puts, gets and deletes with signed path-style requests', async () => {
    const s = await start();
    await s.put(ID, bytes(5, 6, 7));
    expect(await s.get(ID)).toEqual(bytes(5, 6, 7));
    await s.delete(ID);
    expect(await s.get(ID)).toBeNull();
    await expect(s.delete(ID)).resolves.toBeUndefined();
    expect(seen.map((r) => [r.method, r.url])).toEqual([
      ['PUT', `/bkt/${ID}`],
      ['GET', `/bkt/${ID}`],
      ['DELETE', `/bkt/${ID}`],
      ['GET', `/bkt/${ID}`],
      ['DELETE', `/bkt/${ID}`],
    ]);
    for (const r of seen) {
      expect(r.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\//);
      expect(r.sha).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('rejects when the store never answers', async () => {
    const s = await start(200);
    mode = 'hang';
    for (const op of [() => s.put(ID, bytes(1)), () => s.get(ID), () => s.delete(ID)]) {
      await expect(op()).rejects.toThrow();
    }
  });

  it('does not follow a redirect', async () => {
    const s = await start();
    mode = 'redirect';
    await expect(s.get(ID)).rejects.toThrow();
  });

  it('signs the real body hash, not UNSIGNED-PAYLOAD', async () => {
    const s = await start();
    await s.put(ID, bytes(1));
    expect(seen[0]?.sha).toBe('4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a');
  });

  it('throws on a 500 without leaking the secret or the body', async () => {
    const s = await start();
    fail = true;
    for (const op of [() => s.put(ID, bytes(1)), () => s.get(ID), () => s.delete(ID)]) {
      const err = (await op().then(
        () => null,
        (e: unknown) => e,
      )) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toContain('TOP-SECRET-KEY');
      expect(err.message).not.toContain('SECRET-BODY');
    }
  });

  it('rejects a bad id before any request', async () => {
    const s = await start();
    await expect(s.get('../x')).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});
