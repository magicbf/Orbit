// Worker thread entry for the Argon2id pool. Plain ES module so Node can load it
// without a build step. libsodium's Argon2id is synchronous, which is why it runs here
// and not on the main thread. Must produce exactly what `argon2id` in @orbit/crypto does.
import { parentPort } from 'node:worker_threads';
import sodium from 'libsodium-wrappers-sumo';

await sodium.ready;

parentPort.on('message', ({ id, secret, salt, opsLimit, memLimitBytes }) => {
  try {
    const out = sodium.crypto_pwhash(
      32,
      secret,
      salt,
      opsLimit,
      memLimitBytes,
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
    sodium.memzero(secret);
    parentPort.postMessage({ id, out }, [out.buffer]);
  } catch (e) {
    sodium.memzero(secret);
    parentPort.postMessage({ id, error: e instanceof Error ? e.message : 'hash failed' });
  }
});
