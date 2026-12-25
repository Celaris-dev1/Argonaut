/**
 * background-jobs — re-export shim.
 *
 * The JobRegistry lives in `jobs.ts`; `shell.ts` (wave 1) imports it from
 * `./background-jobs`, so this module keeps that import path valid without
 * duplicating the implementation.
 */
export { JobRegistry, defaultJobRegistry } from './jobs';
export type { JobInfo } from './jobs';
