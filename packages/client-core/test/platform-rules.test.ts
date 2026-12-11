import { describe, expect, it } from 'vitest';
import { sourceFiles, srcDir, violations } from './helpers/platform-scan';

describe('platform rules', () => {
  const all = sourceFiles();

  it('finds source files', () => {
    expect(all.length).toBeGreaterThan(0);
  });

  for (const f of all) {
    it(`${f.slice(srcDir.length + 1)} uses only standard platform APIs`, () => {
      expect(violations(f), f).toEqual([]);
    });
  }
});
