import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = join(__dirname, '..', 'src');
const forbidden = ['node:', 'Buffer', 'process.', 'console.', 'require('];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)],
  );
}

describe('platform rules', () => {
  const all = files(srcDir);

  it('finds source files', () => {
    expect(all.length).toBeGreaterThan(0);
  });

  for (const f of all) {
    it(`${f.slice(srcDir.length + 1)} uses only standard platform APIs`, () => {
      const text = readFileSync(f, 'utf8');
      for (const bad of forbidden) expect(text.includes(bad), `${bad} in ${f}`).toBe(false);
    });
  }
});
