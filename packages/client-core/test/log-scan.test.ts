import { format } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OrbitError as OrbitErrorType } from '../src/errors';
import { runScenario, scenarioWorld, type ScenarioResult } from './helpers/scenario';
import { loadAccount } from '../src/state';
import { sourceFiles, violations } from './helpers/platform-scan';
import type { World } from './helpers/world';

/**
 * The log scan (plan 04, task 15): the whole three-client scenario runs with `console.*` captured and the server's
 * log collected; no line may carry a username, password, recovery code (in any spelling the client accepts), token,
 * key, envelope or message text of the run. Every `OrbitError` constructed during the run is recorded through a
 * subclass of the real one, so `instanceof` in the client still holds.
 */

const raised = vi.hoisted(() => [] as OrbitErrorType[]);
vi.mock('../src/errors', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/errors')>();
  class RecordedOrbitError extends real.OrbitError {
    constructor(...args: ConstructorParameters<typeof real.OrbitError>) {
      super(...args);
      raised.push(this);
    }
  }
  return { ...real, OrbitError: RecordedOrbitError };
});

const CONSOLE = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const;

let world: World;
let result: ScenarioResult;
const consoleLines: string[] = [];
/** Errors the deliberate bad calls after the scenario rejected with. */
const rejections: unknown[] = [];

beforeAll(async () => {
  world = await scenarioWorld();
});

afterAll(async () => {
  await world.close();
});

/** Runs the scenario with `console.*` captured (inside a test: the scenario polls with `expect.poll`). */
async function capturedRun(): Promise<void> {
  const spies = CONSOLE.map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      consoleLines.push(format(...args));
    }),
  );
  try {
    result = await runScenario(world);
    // A few calls that fail on purpose, so the error check below is never vacuous.
    const { a, b, c } = result;
    const fails = [
      a.client.send('!', 'x'),
      a.client.send(b.username, ''),
      b.client.retry('no such id'),
      c.client.account.signUpBegin({ username: c.username, password: c.password }),
      a.client.account.login({ username: a.username, password: a.password, code: '000000' }),
      b.client.identity.accept(c.username),
    ];
    for (const p of fails) rejections.push(await p.then(() => undefined, (e: unknown) => e));
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

/** Every string inside a JSON value (and inside JSON-encoded strings). */
function strings(v: unknown, out: Set<string>): void {
  if (typeof v === 'string') {
    out.add(v);
    if (v.startsWith('{') || v.startsWith('[')) {
      try {
        strings(JSON.parse(v) as unknown, out);
      } catch {
        // not JSON
      }
    }
  } else if (Array.isArray(v)) {
    for (const x of v) strings(x, out);
  } else if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) strings(x, out);
  }
}

/** Recovery-code spelling: upper case, no separators, the look-alikes folded as `normalizeRecoveryCode` does. */
function fold(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '').replaceAll('O', '0').replaceAll('I', '1').replaceAll('L', '1');
}

interface Secrets {
  usernames: string[];
  passwords: string[];
  recoveryCodes: string[];
  /** Tokens, keys, signatures, salts, envelopes, TOTP secrets, ids: every base64url-like value of 22+ characters. */
  binary: string[];
  texts: string[];
}

async function secretsOf(r: ScenarioResult): Promise<Secrets> {
  const seen = new Set<string>();
  for (const c of r.instances) {
    for (const e of c.transport.log) {
      strings(e.body, seen);
      strings(e.response, seen);
    }
    for (const f of c.transport.frames()) strings(f.text, seen);
    strings(Object.values(await c.store.snapshot()), seen);
    if (c.totpSecret !== null) seen.add(c.totpSecret);
  }
  return {
    usernames: [...new Set(r.instances.map((c) => c.username))],
    passwords: [...new Set(r.instances.map((c) => c.password))],
    recoveryCodes: r.recoveryCodes,
    binary: [...seen].filter((s) => /^[A-Za-z0-9_-]{22,}$/.test(s)),
    texts: r.texts,
  };
}

/** What `line` leaks, if anything. */
function leaks(line: string, s: Secrets): string[] {
  const found: string[] = [];
  const lower = line.toLowerCase();
  const folded = fold(line);
  for (const u of s.usernames) if (lower.includes(u.toLowerCase())) found.push(`username ${u}`);
  for (const p of s.passwords) if (line.includes(p)) found.push('a password');
  for (const rc of s.recoveryCodes) if (folded.includes(fold(rc))) found.push('a recovery code');
  for (const b of s.binary) if (line.includes(b) || (b.length > 43 && line.includes(b.slice(0, 43)))) found.push(`value ${b.slice(0, 12)}…`);
  for (const t of s.texts) if (line.includes(t)) found.push(`message text ${t}`);
  return found;
}

describe('log scan', () => {
  // The later tests read what this one produced; vitest runs the tests of a file in order.
  it('the scenario runs with console captured', { timeout: 180_000 }, async () => {
    await capturedRun();
    expect(result.texts).toHaveLength(60);
  });

  it('the scanner finds what it looks for', async () => {
    expect(result, 'run the scenario test first').toBeDefined();
    const s = await secretsOf(result);
    const token = s.binary.find((b) => b.length === 43)!;
    expect(s.usernames.length).toBe(3); // A2 shares A's account
    expect(s.recoveryCodes.length).toBe(3);
    expect(s.binary.length).toBeGreaterThan(100);
    expect(s.texts.length).toBe(60);
    expect(leaks(`x ${s.usernames[0]!.toUpperCase()} y`, s)).not.toEqual([]);
    expect(leaks(`{"pw":"${s.passwords[0]}"}`, s)).not.toEqual([]);
    expect(leaks(s.recoveryCodes[0]!.toLowerCase().replaceAll('-', ' ').replaceAll('0', 'o'), s)).not.toEqual([]);
    expect(leaks(`Bearer ${token}`, s)).not.toEqual([]);
    expect(leaks(`said: ${s.texts[0]}`, s)).not.toEqual([]);
    expect(leaks('{"level":30,"msg":"request completed","statusCode":204}', s)).toEqual([]);
  });

  it('no server or console line of the run carries a secret or a message text', async () => {
    expect(result, 'run the scenario test first').toBeDefined();
    const s = await secretsOf(result);
    expect(world.serverLog.length).toBeGreaterThan(100);
    const lines = [...world.serverLog, ...consoleLines];
    const bad = lines.map((line) => ({ line: line.slice(0, 200), leaks: leaks(line, s) })).filter((x) => x.leaks.length > 0);
    expect(bad).toEqual([]);
  });

  it('a link code, a backup key and a new recovery code appear in no server or console line', { timeout: 60_000 }, async () => {
    expect(result, 'run the scenario test first').toBeDefined();
    const from = world.serverLog.length;
    const lines: string[] = [];
    const spies = CONSOLE.map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        lines.push(format(...args));
      }),
    );
    const secrets = { linkCodes: [] as string[], backupKeys: [] as string[], recoveryCodes: [] as string[] };
    try {
      const owner = world.newClient('ls');
      await world.signUp(owner);
      const second = world.newClient();
      second.username = owner.username;
      second.password = owner.password;
      await second.client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) });
      const { code } = await second.client.link.request();
      secrets.linkCodes.push(code);
      await owner.client.devices.approveLink(code);
      expect(await second.client.link.poll()).toBe('linked');
      secrets.recoveryCodes.push((await owner.client.account.newRecoveryCode({ password: owner.password })).recoveryCode);
      for (const c of [owner, second]) {
        const key = (await loadAccount(c.store))?.backupKey;
        if (key !== undefined) secrets.backupKeys.push(key);
        await c.client.stop();
      }
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
    expect(secrets.linkCodes).toHaveLength(1);
    expect(secrets.backupKeys.length).toBeGreaterThan(0);
    expect(secrets.recoveryCodes).toHaveLength(1);
    const scanned = [...world.serverLog.slice(from), ...lines];
    expect(world.serverLog.length).toBeGreaterThan(from);
    const found = (line: string): string[] => {
      const folded = fold(line);
      return [
        ...secrets.linkCodes.filter((x) => folded.includes(fold(x))).map(() => 'a link code'),
        ...secrets.recoveryCodes.filter((x) => folded.includes(fold(x))).map(() => 'a recovery code'),
        ...secrets.backupKeys.filter((x) => line.includes(x)).map(() => 'a backup key'),
      ];
    };
    // The scanner finds what it looks for.
    expect(found(`code ${secrets.linkCodes[0]!.toLowerCase()}`)).toEqual(['a link code']);
    expect(found(`k ${secrets.backupKeys[0]}`)).toEqual(['a backup key']);
    expect(scanned.filter((l) => found(l).length > 0).map((l) => l.slice(0, 200))).toEqual([]);
  });

  it('every OrbitError of the run has message === code', () => {
    expect(result, 'run the scenario test first').toBeDefined();
    expect(rejections.map((e) => (e as OrbitErrorType).code)).toEqual([
      'invalid_request',
      'invalid_request',
      'invalid_state',
      'invalid_state',
      'invalid_state',
      'invalid_state',
    ]);
    for (const e of rejections) expect(raised).toContain(e);
    expect(raised.length).toBeGreaterThanOrEqual(rejections.length);
    for (const e of raised) {
      expect(e.message).toBe(e.code);
      expect(e.name).toBe('OrbitError');
    }
  });

  it('the platform rules still hold', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap((f) => violations(f).map((v) => `${v} in ${f}`))).toEqual([]);
  });
});
