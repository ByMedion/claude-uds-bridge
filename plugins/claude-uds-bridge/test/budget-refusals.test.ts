import { test, expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { automaticMessageLimit } from '../src/dialogue';
import { compactFixture, eventually } from './compact-fixture';
import type { Frame } from '../src/claude';

function budgetNotices(frames: Frame[]) {
  return frames.flatMap(frame => {
    if (frame.type !== 'user') return [];
    const line = /\n(\{"event":"(?:peer_budget_exhausted|compact_result)"[^\n]+\})\n/.exec(frame.message.content)?.[1];
    if (!line) return [];
    const notice = JSON.parse(line) as { event: string; requestId: string; status: string; reasonCode: string; detail: string };
    return notice.reasonCode === 'codex_send_budget_exhausted' ? [notice] : [];
  });
}

async function consume(f: Awaited<ReturnType<typeof compactFixture>>, id: string) {
  const item = f.bridge.status().messages.find(row => row.id === id);
  expect(item?.input_id).toBeString();
  f.desktop.setHistory({ turns: [{ items: [{ type: 'userMessage', id: randomUUID(), clientId: item!.input_id }] }] });
  await f.bridge.syncInputs();
}

test('the bridge reports an exhausted reply once per confirmed inbound task, without waiting for a reply attempt', async () => {
  const f = await compactFixture();
  try {
    await eventually(() => f.bridge.status().automaticMessageBudget.lastHumanInputId === f.humanId);
    f.db.run('UPDATE dialogue_budget SET used=?', [automaticMessageLimit]);
    for (const body of ['First task', 'Second independent task']) {
      const id = await f.request(body);
      await eventually(() => f.bridge.status().messages.some(row => row.id === id && row.status === 'started'));
      expect(budgetNotices(f.frames).find(n => n.requestId === id)).toBeUndefined();
      await consume(f, id);
      await eventually(() => budgetNotices(f.frames).some(n => n.requestId === id));
      const notice = budgetNotices(f.frames).find(n => n.requestId === id)!;
      expect(notice).toMatchObject({ event: 'peer_budget_exhausted', status: 'reply-unavailable' });
      expect(notice.detail).toContain(`limit of ${automaticMessageLimit} automatic sends`);
      expect(notice.detail).toContain('A new human message in this chat renews the limit');
      await expect(f.bridge.sendMessage(f.peerId, 'Ordinary reply')).rejects.toThrow('Automatic message budget exhausted');
      await f.restart();
      await f.bridge.syncInputs();
      expect(budgetNotices(f.frames).filter(n => n.requestId === id)).toHaveLength(1);
    }
    expect(f.desktop.submissions).toHaveLength(2);
    expect(f.bridge.status().automaticMessageBudget.used).toBe(automaticMessageLimit);
  } finally { await f.close(); }
});

test('a later exhaustion reports the actual refused reply, and incoming budget notices do not trigger a response', async () => {
  const f = await compactFixture();
  try {
    await eventually(() => f.bridge.status().automaticMessageBudget.lastHumanInputId === f.humanId);
    const task = await f.request('Task received before the cap');
    await eventually(() => f.bridge.status().messages.some(row => row.id === task && row.status === 'started'));
    await consume(f, task);
    expect(budgetNotices(f.frames)).toHaveLength(0);
    f.db.run('UPDATE dialogue_budget SET used=?', [automaticMessageLimit]);
    await expect(f.bridge.sendMessage(f.peerId, 'Refused reply')).rejects.toThrow('Automatic message budget exhausted');
    await eventually(() => budgetNotices(f.frames).some(n => n.requestId === task));

    const registry = join(f.configDir, 'sessions', `${process.ppid}.json`);
    writeFileSync(registry, JSON.stringify({ ...JSON.parse(readFileSync(registry, 'utf8')), entrypoint: 'codex-claude-uds-bridge' }));
    const notice = await f.request(JSON.stringify({ event: 'peer_budget_exhausted', requestId: randomUUID(),
      status: 'reply-unavailable', reasonCode: 'codex_send_budget_exhausted', detail: 'Existing diagnostic' }));
    await eventually(() => f.bridge.status().messages.some(row => row.id === notice && row.status === 'started'));
    await consume(f, notice);
    expect(budgetNotices(f.frames)).toHaveLength(1);
  } finally { await f.close(); }
});

test('an allowed compact refuses immediately at the cap with its own precise result', async () => {
  const f = await compactFixture();
  try {
    await eventually(() => f.bridge.status().automaticMessageBudget.lastHumanInputId === f.humanId);
    f.db.run('UPDATE dialogue_budget SET used=?', [automaticMessageLimit]);
    f.desktop.setState('active');
    const denied = await f.request();
    await eventually(() => f.bridge.status().messages.some(row => row.id === denied && row.status === 'refused'));
    expect(budgetNotices(f.frames)).toHaveLength(0);
    f.bridge.setCompactAccess(f.peerId, true);

    for (let i = 0; i < 2; i++) {
      f.db.run('UPDATE peer_guard SET body_at=?', [Date.now() - 31000]);
      const id = await f.request();
      await eventually(() => budgetNotices(f.frames).some(n => n.requestId === id), 1800);
      expect(budgetNotices(f.frames).find(n => n.requestId === id)).toMatchObject({ event: 'compact_result', status: 'refused' });
      expect(f.bridge.status().compactions.find(row => row.id === id)?.status).toBe('refused');
      expect(f.frames.some(frame => frame.type === 'control' && frame.action === 'peer_message_status' && frame.orig_msg_id === id)).toBe(false);
    }
    expect(f.desktop.compactions).toHaveLength(0);
    expect(f.bridge.status().automaticMessageBudget.used).toBe(automaticMessageLimit);
  } finally { await f.close(); }
});
