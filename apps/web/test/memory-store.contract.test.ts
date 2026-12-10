import { MemoryStore } from '@orbit/client-core';
import { runStoreContract } from './store-contract';

// The reference implementation: the contract describes it, and `IdbStore` is held to the same suite.
runStoreContract('MemoryStore', async () => new MemoryStore());
