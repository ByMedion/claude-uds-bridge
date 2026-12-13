import { test, expect } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Bridge } from '../src/bridge';
import { automaticMessageLimit } from '../src/dialogue';
import { compactFixture, eventually } from './compact-fixture';

test('the send limit defaults off and a human can switch every existing chat in the profile', async () => {
  const f = await compactFixture(false);
  const other = new Bridge(randomUUID(), f.configDir, f.stateDir, f.desktop.path);
  const client = new Client({ name: 'send-limit-test', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  let setting: 'on' | 'off' = 'on';
  let action: 'accept' | 'cancel' = 'cancel';
  client.setRequestHandler(ElicitRequestSchema, async () => action === 'accept'
    ? { action, content: { setting } } : { action });
  const switchLimit = (args = {}) => client.callTool({ name: 'inbox', arguments: { view: 'send_limit', ...args },
    _meta: { threadId: f.desktop.threadId } });
  try {
    await eventually(() => f.bridge.status().automaticMessageBudget.lastHumanInputId === f.humanId);
    f.db.run('UPDATE dialogue_budget SET used=?', [automaticMessageLimit]);
    expect(f.bridge.status().automaticMessageBudget).toMatchObject({ enabled: false, used: automaticMessageLimit, remaining: null });
    expect((await f.bridge.sendMessage(f.peerId, 'Delivery in the default mode')).status).toBe('socket-written');
    expect(other.status().automaticMessageBudget.enabled).toBe(false);

    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [process.env.UDS_MCP_TEST_ENTRYPOINT ?? join(import.meta.dir, '../src/server.ts')],
      env: { ...process.env, CODEX_HOME: f.root, CLAUDE_CONFIG_DIR: f.configDir } }));
    expect((await switchLimit({ setting: 'on' })).isError).not.toBe(true);
    expect(other.status().automaticMessageBudget.enabled).toBe(false);

    action = 'accept';
    expect((await switchLimit()).isError).not.toBe(true);
    expect(other.status().automaticMessageBudget.enabled).toBe(true);
    expect(f.bridge.status().automaticMessageBudget).toMatchObject({ enabled: true, used: automaticMessageLimit + 1, remaining: 0 });
    await expect(f.bridge.sendMessage(f.peerId, 'Delivery under the enabled limit')).rejects.toThrow('Automatic message budget exhausted');

    setting = 'off';
    expect((await switchLimit()).isError).not.toBe(true);
    expect(f.bridge.status().automaticMessageBudget).toMatchObject({ enabled: false, used: automaticMessageLimit + 1, remaining: null });
    expect(other.status().automaticMessageBudget.enabled).toBe(false);
    expect((await f.bridge.sendMessage(f.peerId, 'Delivery after switching the limit off')).status).toBe('socket-written');
  } finally { await client.close(); await other.close(); await f.close(); }
});
