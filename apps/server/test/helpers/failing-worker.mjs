// Test-only worker entry that cannot start: records each spawn, then throws on load.
import { appendFileSync } from 'node:fs';

appendFileSync(process.env.ORBIT_TEST_SPAWN_LOG, 'x');
throw new Error('worker cannot start');
