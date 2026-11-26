import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const tailLimit = 1024 * 1024;
const record = z.object({ type: z.string(), payload: z.object({
  type: z.string().optional(), model: z.string().optional(), info: z.unknown().optional(),
}).optional() });
const contextUsage = z.object({
  last_token_usage: z.object({ total_tokens: z.int().nonnegative() }),
  model_context_window: z.int().positive(),
});

// An idle thread may have been attached after its last usage notification. Read
// only a bounded tail of the rollout identified by its native owner. A newer
// turn, context replacement, or unmatched model invalidates the prior count.
export function contextUsagePercent(path: string | null | undefined, model: string | undefined): number | null {
  if (!path || !model || !isAbsolute(path) || !path.endsWith('.jsonl')) return null;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || !stat.size) return null;
      const start = Math.max(0, stat.size - tailLimit);
      const file = Buffer.alloc(stat.size - start);
      if (readSync(fd, file, 0, file.length, start) !== file.length || file.at(-1) !== 10) return null;
      const after = fstatSync(fd);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return null;
      const lines = file.toString('utf8').split('\n');
      let percent: number | undefined;
      for (let i = lines.length - 2; i >= (start ? 1 : 0); i--) {
        const parsed = record.safeParse(JSON.parse(lines[i]!)).data;
        if (!parsed) return null;
        const { type, payload } = parsed;
        if (type === 'turn_context') return payload?.model === model ? percent ?? null : null;
        if (type === 'compacted' || payload?.type === 'thread_rolled_back' || payload?.type === 'task_started') return null;
        if (type === 'event_msg' && payload?.type === 'token_count' && percent === undefined && payload.info != null) {
          const usage = contextUsage.safeParse(payload.info).data;
          if (!usage) return null;
          percent = Math.min(usage.last_token_usage.total_tokens, usage.model_context_window) / usage.model_context_window * 100;
        }
      }
      return null;
    } finally { closeSync(fd); }
  } catch { return null; }
}
