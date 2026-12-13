import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertBlobId, type BlobStore } from './store';

export class DiskBlobStore implements BlobStore {
  constructor(private readonly dir: string) {}

  async put(id: string, bytes: Uint8Array): Promise<void> {
    assertBlobId(id);
    await mkdir(this.dir, { recursive: true });
    const tmp = join(this.dir, `${id}.tmp-${randomBytes(8).toString('hex')}`);
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, join(this.dir, id));
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async get(id: string): Promise<Uint8Array | null> {
    assertBlobId(id);
    try {
      return new Uint8Array(await readFile(join(this.dir, id)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async delete(id: string): Promise<void> {
    assertBlobId(id);
    await rm(join(this.dir, id), { force: true });
  }
}
