/**
 * Dev-only spike (served by the Vite dev server, never part of `vite build`): proves that `@orbit/client-core` and
 * libsodium run in a real browser against the real server. Driven by `e2e/browser-core.spec.ts`, which exposes
 * `window.nextTotp` (authenticator codes from the test world's server clock).
 *
 * `?csp=<policy>` installs that policy as a `<meta>` before client-core (and libsodium) is loaded.
 */

interface SpikeResult {
  ok: boolean;
  log: string[];
  sent?: string;
  received?: string;
}

declare global {
  interface Window {
    runSpike(apiBase: string): Promise<SpikeResult>;
    /** Exposed by the test: advances the server clock 30 s and returns the code for that instant. */
    nextTotp(secretBase32: string): Promise<string>;
  }
}

const csp = new URLSearchParams(location.search).get('csp');
if (csp !== null) {
  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = csp;
  document.head.prepend(meta);
}

const violations: string[] = [];
document.addEventListener('securitypolicyviolation', (e) => {
  violations.push(`${e.effectiveDirective} blocked ${e.blockedURI || '(inline)'}`);
});

const RECEIVE_TIMEOUT_MS = 20_000;

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

window.runSpike = async (apiBase: string): Promise<SpikeResult> => {
  const log: string[] = [];
  try {
    // Loaded only now, after the CSP is in place, so libsodium's WebAssembly is compiled under it.
    const { createClient, createFetchTransport, MemoryStore } = await import('@orbit/client-core');
    const suffix = randomHex(4);
    const make = (name: string) => ({
      username: `${name}_${suffix}`,
      password: `pw-${randomHex(12)}`,
      client: createClient({ store: new MemoryStore(), transport: createFetchTransport(apiBase) }),
    });
    const alice = make('alice');
    const bob = make('bob');

    for (const u of [alice, bob]) {
      await u.client.init();
      const { totp } = await u.client.account.signUpBegin({ username: u.username, password: u.password });
      await u.client.account.signUpConfirm({ password: u.password, code: await window.nextTotp(totp.secret) });
      log.push(`signed up ${u.username}`);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const received = new Promise<string>((resolve, reject) => {
      const off = bob.client.on('message', ({ message }) => {
        if (message.direction === 'in' && message.conversation === alice.username) {
          off();
          resolve(message.body);
        }
      });
      timer = setTimeout(() => reject(new Error('no message event')), RECEIVE_TIMEOUT_MS);
    });

    await bob.client.start();
    await alice.client.start();
    log.push('both started');
    const sent = `hello from Chromium ${suffix}`;
    await alice.client.send(bob.username, sent);
    log.push('sent');
    const body = await received.finally(() => clearTimeout(timer));
    log.push('received');
    await alice.client.stop();
    await bob.client.stop();

    log.push(...violations.map((v) => `csp violation: ${v}`));
    return { ok: body === sent && violations.length === 0, log, sent, received: body };
  } catch (err) {
    log.push(`error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    log.push(...violations.map((v) => `csp violation: ${v}`));
    return { ok: false, log };
  }
};

export {};
