import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The source directory of the package. */
export const srcDir = join(__dirname, '..', '..', 'src');

/** Text that marks a dependency on a platform other than the standard one (spec §4.1). */
export const forbidden = ['node:', 'Buffer', 'process.', 'console.', 'require('];

/** Every file under `dir`, recursively. */
export function sourceFiles(dir: string = srcDir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? sourceFiles(join(dir, d.name)) : [join(dir, d.name)],
  );
}

/** The forbidden texts found in `file`. */
export function violations(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return forbidden.filter((bad) => text.includes(bad));
}
