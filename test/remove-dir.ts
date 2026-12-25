import { rm } from 'node:fs/promises';

/** Delete a test's folder. Windows keeps a database file locked until the process ends. */
export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch((e: NodeJS.ErrnoException) => {
    if (process.platform !== 'win32' || e.code !== 'EBUSY') throw e;
  });
}
