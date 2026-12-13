import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { ownedJson, privateDirectory } from './claude';

const settings = z.strictObject({ enabled: z.boolean() });

export function readSendBudgetEnabled(path: string) {
  privateDirectory(dirname(path));
  try { return settings.parse(ownedJson(path, 4096)).enabled; }
  catch (error) {
    // Missing settings select the default. Corrupt settings keep the limit on.
    return !(error instanceof Error && 'code' in error && error.code === 'ENOENT');
  }
}

export function writeSendBudgetEnabled(path: string, enabled: boolean) {
  const value = settings.parse({ enabled });
  privateDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  }
}
