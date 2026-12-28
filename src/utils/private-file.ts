import { randomUUID } from 'crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';

/**
 * Replace a file in one step, for this user's eyes only.
 *
 * Several proxies of one user share these files, so one that reads while
 * another writes must find the old content or the new, never half of it. The
 * name beside it is random, not the process id: in containers that share a
 * home directory, everybody has the same one.
 */
export function replacePrivateFile(file: string, content: string | Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const beside = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(beside, content, { mode: 0o600 });
    renameSync(beside, file);
  } catch (error) {
    rmSync(beside, { force: true });
    throw error;
  }
}
