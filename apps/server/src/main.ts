import { initCrypto } from '@orbit/crypto';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db';
import { createPoolHasher } from './hasher';
import { migrate } from './migrate';
import { loadWebApp } from './web';

async function main(): Promise<void> {
  // loadConfig decodes the master key with libsodium, so it must be ready first.
  await initCrypto();
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  await migrate(pool);
  const hasher = createPoolHasher({ workers: config.hash.workers, queueMax: config.hash.queueMax });
  const web = config.webDir === null ? undefined : await loadWebApp(config.webDir);
  const app = await buildApp({ config, pool, hasher, ...(web === undefined ? {} : { web }) });

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void (async () => {
      let code = 0;
      try {
        await app.close();
        await hasher.close();
        await pool.end();
      } catch {
        code = 1;
      }
      process.exit(code);
    })();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await app.listen({
    port: config.port,
    host: '0.0.0.0',
    // The default line lists every interface address; logs carry no addresses at all.
    listenTextResolver: () => `listening on port ${config.port}`,
  });
}

main().catch((err: unknown) => {
  // Config errors never contain secret values; nothing else here carries request data.
  process.stderr.write(`orbit server failed to start: ${err instanceof Error ? err.message : 'unknown error'}\n`);
  process.exit(1);
});
