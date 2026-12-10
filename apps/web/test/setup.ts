import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { initCrypto } from '@orbit/crypto';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// The app relies on `client.init()` having loaded libsodium before any screen renders (fingerprints are
// synchronous); tests load it once here (ruling R9).
await initCrypto();

afterEach(() => {
  cleanup();
});
