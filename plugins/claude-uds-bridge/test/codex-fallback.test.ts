import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { z } from 'zod';
import { Bridge } from '../src/bridge';
import { socketPath } from '../src/claude';
import { appServer } from './app-server-fixture';
import { eventually } from './compact-fixture';

async function codexSession(configDir: string) {
  const native = await appServer();
  const threadId = native.threadId;
  const stateDir = join(native.root, 'plugin-state', 'claude-uds-bridge');
  const bridge = new Bridge(threadId, configDir, stateDir, join(native.root, 'ipc', 'ipc.sock'));
  bridge.setTarget({ kind: 'app-server', path: native.path });
  const hook = async (event: 'SessionStart' | 'SessionEnd') => {
    const child = Bun.spawn([process.execPath, process.env.UDS_HOOK_TEST_ENTRYPOINT ?? join(import.meta.dir, '../src/hook.ts')], {
      env: { ...process.env, CODEX_HOME: native.root, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_TMPDIR: configDir },
      stdin: 'pipe', stdout: 'ignore', stderr: 'pipe',
    });
    child.stdin.write(JSON.stringify({ session_id: threadId, cwd: native.root, hook_event_name: event }));
    child.stdin.end();
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  };
  const items: unknown[] = [{ type: 'userMessage', id: randomUUID() }];
  native.setItems(items);
  try { await hook('SessionStart'); }
  catch (error) { await bridge.close(); await native.close(); throw error; }
  return { bridge, native, threadId,
    address: () => bridge.status().replyAddress!,
    outcome: (id: string) => bridge.status().messages.find(message => message.id === id),
    consume(id: string) {
      const sent = z.object({ toolOutput: z.object({ name: z.literal('peer_message'),
        namespace: z.literal('claude_uds_bridge'), output: z.string() }) }).parse(native.submissions.at(-1)?.params);
      expect(JSON.parse(sent.toolOutput.output).inputId).toBe(id);
      const item = { type: 'functionCallOutput', id: randomUUID(), ...sent.toolOutput };
      items.push(item);
      native.setItems(items);
      native.completeItem(item);
    },
    async close() {
      try { await hook('SessionEnd'); }
      finally { await bridge.close(); await native.close(); }
    },
  };
}

test('Codex fallback confirms native consumption both ways and stops a repeated full chain', async () => {
  const configDir = mkdtempSync('/tmp/uds-codex-fallback-');
  const sessions: Awaited<ReturnType<typeof codexSession>>[] = [];
  try {
    sessions.push(await codexSession(configDir));
    sessions.push(await codexSession(configDir));
    const [a, b] = [sessions[0]!, sessions[1]!];
    expect(a.bridge.status().supportsCodexFallback).toBe(true);
    expect(b.bridge.status().supportsCodexFallback).toBe(true);
    b.native.setState('active');
    for (let hop = 0; hop < 20; hop++) {
      const from = hop % 2 === 0 ? a : b;
      const to = from === a ? b : a;
      const { messageId } = await from.bridge.sendMessage(to.threadId, `Isolated peer exchange ${hop}`);
      expect(messageId).not.toBeNull();
      const id = messageId!;
      if (hop === 19) {
        await eventually(() => from.outcome(id)?.status === 'dropped');
        expect(from.outcome(id)?.drop_reason).toBe('hop-loop');
        break;
      }
      await eventually(() => to.outcome(id)?.status === 'accepted');
      expect(from.outcome(id)?.status).toBe('socket-written');
      if (hop === 0) {
        const forged = net.createConnection(socketPath(from.address()));
        await once(forged, 'connect');
        forged.end(JSON.stringify({ msgV: 1, type: 'control', action: 'peer_message_consumed',
          session_id: from.threadId, orig_msg_id: id, from: to.address() }) + '\n');
        await once(forged, 'close');
        await Bun.sleep(120);
        expect(from.outcome(id)?.status).toBe('socket-written');
      }
      to.consume(to.outcome(id)!.input_id!);
      await eventually(() => from.outcome(id)?.status === 'consumed');
    }
    expect(a.native.submissions).toHaveLength(9);
    expect(b.native.submissions).toHaveLength(10);
    expect(a.bridge.status().automaticMessageBudget.used).toBe(10);
    expect(b.bridge.status().automaticMessageBudget.used).toBe(10);
  } finally {
    try { await Promise.all(sessions.map(session => session.close())); }
    finally { rmSync(configDir, { recursive: true, force: true }); }
  }
}, 20000);
