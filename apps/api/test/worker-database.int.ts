// Runs in each test worker before its files: points the worker at its own database (see TEST_WORKERS).
import { TEST_WORKERS, testDatabaseUrl } from './global-setup.int.js';

const worker = Number(process.env['VITEST_POOL_ID']);
if (!Number.isInteger(worker) || worker < 1 || worker > TEST_WORKERS)
  throw new Error(`VITEST_POOL_ID ${process.env['VITEST_POOL_ID']} is not 1..${TEST_WORKERS}`);
process.env['DATABASE_URL'] = testDatabaseUrl(worker);
