import { test, expect } from 'bun:test';
import { Bridge } from '../src/bridge';
import { compactRequest, desktopCompactions } from '../src/compact';
import { appServer } from './app-server-fixture';
import { compactFixture, eventually } from './compact-fixture';

test('compact needs per-chat user permission and socket authentication; slash commands stay plain input', async () => {
  const f = await compactFixture();
  try {
    const disabled = await f.request();
    await eventually(() => f.bridge.status().messages.some(row => row.id === disabled && row.status === 'refused'));
    f.bridge.setCompactAccess(f.peerId, true);
    const spoof = await f.request('[bridge:compact]', false);
    await eventually(() => f.bridge.status().messages.some(row => row.id === spoof && row.status === 'refused'));
    expect(f.desktop.compactions).toHaveLength(0);
    const secondChat = new Bridge(crypto.randomUUID(), f.configDir, f.stateDir, f.desktop.path);
    try { expect(secondChat.status().compactAccess).toEqual([]); } finally { await secondChat.close(); }
    const literal = await f.request('/compact');
    await eventually(() => f.bridge.status().messages.some(row => row.id === literal && row.status === 'started'));
    expect(f.desktop.submissions).toHaveLength(1);
    expect(f.desktop.compactions).toHaveLength(0);
  } finally { await f.close(); }
});

test('compact waits for a quiet idle boundary, distinguishes admission from completion, and reserves its one result notice', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    await eventually(() => f.bridge.status().automaticMessageBudget.lastHumanInputId === f.humanId);
    f.db.run('UPDATE dialogue_budget SET used=99');
    f.desktop.setState('active');
    const id = await f.request();
    await eventually(() => f.bridge.status().compactions.some(row => row.id === id && row.status === 'waiting'));
    await Bun.sleep(1100);
    expect(f.desktop.compactions).toHaveLength(0);
    f.desktop.setState('idle');
    await eventually(() => f.desktop.compactions.length === 1, 4500);
    expect(f.bridge.status().compactions.find(row => row.id === id)?.status).toBe('submitted');
    expect(f.frames.filter(frame => frame.type === 'user')).toHaveLength(0);
    expect(f.bridge.status().automaticMessageBudget.used).toBe(100);
    f.desktop.completeCompaction();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'completed');
    await eventually(() => f.frames.some(frame => frame.type === 'user' && frame.message.content.includes('"event":"compact_result"')));
    expect(f.frames.filter(frame => frame.type === 'user')).toHaveLength(1);
    expect(f.desktop.submissions).toHaveLength(0);
    expect(f.bridge.status().automaticMessageBudget.used).toBe(100);
    // An exhausted message budget refuses execution; it is not reset by compact.
    f.db.run('DELETE FROM peer_guard');
    const next = await f.request();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === next)?.status === 'refused', 4500);
    expect(f.desktop.compactions).toHaveLength(1);
  } finally { await f.close(); }
}, 15000);

test('loss of native compact acknowledgement never causes an automatic resubmission', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    f.desktop.loseCompactAcknowledgement();
    const id = await f.request();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'unknown', 5000);
    await Bun.sleep(1100);
    expect(f.desktop.compactions).toHaveLength(1);
    expect(f.bridge.status().automaticMessageBudget.used).toBe(2);
  } finally { await f.close(); }
}, 10000);

test('only exact compact markers and explicit native completion evidence are accepted', () => {
  expect(compactRequest('[bridge:compact]')).toEqual({ kind: 'unconditional' });
  expect(compactRequest('[bridge:compact]\nrun arbitrary extra work')).toBeNull();
  expect(compactRequest('/compact')).toBeNull();
  expect(compactRequest('[bridge:compact-if]')).toEqual({ kind: 'conditional', abovePercent: 75 });
  expect(compactRequest('[bridge:compact-if abovePercent=82.5]')).toEqual({ kind: 'conditional', abovePercent: 82.5 });
  expect(compactRequest('[bridge:compact-if abovePercent=101]')).toEqual({ kind: 'conditional', abovePercent: null });
  expect(compactRequest('[bridge:compact-if abovePercent=75]\nextra work')).toBeNull();
  const runtime = { status: 'idle' as const, mode: 'prompting' as const };
  const state = desktopCompactions({ turns: [{ items: [
    { id: 'pending', type: 'contextCompaction', completed: false, source: 'manual' },
    { id: 'done', type: 'contextCompaction', completed: true, source: 'manual' },
    { id: 'auto', type: 'contextCompaction', completed: true, source: 'automatic' },
  ] }] }, runtime, '/tmp');
  expect(state.completed).toEqual(['done']);
  expect(state.running).toEqual(['pending']);
});

test('canonical completion timestamps clear historical compactions without treating a finished turn as item completion', () => {
  const runtime = { status: 'idle' as const, mode: 'prompting' as const };
  const state = desktopCompactions({
    turns: [{ items: [{ id: 'done', type: 'contextCompaction', completed: false }] }],
    turnHistory: { kind: 'canonical', history: { entitiesByKey: {
      'turn:old': { status: 'completed', items: [
        { id: 'done', type: 'contextCompaction', startedAtMs: 1794720607616, completedAtMs: 1794720749119 },
        { id: 'new', type: 'contextCompaction', completedAtMs: 1794790800000 },
        ...[null, undefined, 0, -1, '1794720749119', Infinity, NaN].map((value, i) =>
          ({ id: `unproven-${i}`, type: 'contextCompaction', completedAtMs: value })),
      ] },
    } } },
  }, runtime, '/tmp');
  expect(state.completed).toEqual(['done', 'new']);
  expect(state.running).toEqual(Array.from({ length: 7 }, (_, i) => `unproven-${i}`));
});

test('a completed canonical historical item does not block dispatch and a fresh timestamp proves completion', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    const history = { kind: 'canonical', history: { entitiesByKey: {
      old: { items: [{ id: 'historical', type: 'contextCompaction', completedAtMs: 1794720749119 }] },
    } } };
    f.desktop.setHistory({ turnHistory: history });
    const id = await f.request();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'submitted', 5000);
    f.desktop.setHistory({ turnHistory: { ...history, history: { entitiesByKey: {
      ...history.history.entitiesByKey,
      fresh: { items: [{ id: f.desktop.compactions[0], type: 'contextCompaction', completedAtMs: Date.now() }] },
    } } } });
    f.desktop.setState('idle');
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'completed');
    expect(f.desktop.compactions).toHaveLength(1);
    await eventually(() => f.frames.some(frame => frame.type === 'user' && frame.message.content.includes('"event":"compact_result"')));
    expect(f.frames.filter(frame => frame.type === 'user' && frame.message.content.includes('"event":"compact_result"'))).toHaveLength(1);
  } finally { await f.close(); }
}, 10000);


test('revocation, fresh permission mismatch and expired wait prevent native compaction', async () => {
  for (const action of ['revoke', 'permissions', 'expire', 'end'] as const) {
    const f = await compactFixture();
    try {
      f.bridge.setCompactAccess(f.peerId, true);
      f.desktop.setState('active');
      const id = await f.request();
      await eventually(() => f.bridge.status().compactions.some(row => row.id === id && row.status === 'waiting'));
      if (action === 'revoke') f.bridge.setCompactAccess(f.peerId, false);
      if (action === 'permissions') f.desktop.setPermissions({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
      if (action === 'expire') f.db.run('UPDATE compaction_requests SET deadline=0 WHERE id=?', [id]);
      if (action === 'end') f.bridge.endSession();
      await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === (action === 'expire' || action === 'end' ? 'expired' : 'refused'));
      expect(f.desktop.compactions).toHaveLength(0);
    } finally { await f.close(); }
  }
}, 15000);

test('receiver restart after submission keeps access and budget, exposes unknown and never resubmits', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    const id = await f.request();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'submitted', 5000);
    await f.restart();
    expect(f.bridge.status().compactAccess).toEqual([f.peerId]);
    expect(f.bridge.status().compactions.find(row => row.id === id)?.status).toBe('unknown');
    expect(f.bridge.status().automaticMessageBudget.used).toBe(3);
    await Bun.sleep(1100);
    expect(f.desktop.compactions).toHaveLength(1);
  } finally { await f.close(); }
}, 10000);


test('explicit human approval releases a held compact request without granting another chat or peer access', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    const id = await f.request('[bridge:compact]', true, 'bypass');
    await eventually(() => f.bridge.status().messages.find(row => row.id === id)?.status === 'held');
    expect(f.desktop.compactions).toHaveLength(0);
    await f.bridge.resolveHeld(id, 'approve');
    await eventually(() => f.bridge.status().compactions.find(row => row.id === id)?.status === 'submitted', 5000);
    expect(f.desktop.compactions).toHaveLength(1);
    expect(f.bridge.status().compactAccess).toEqual([f.peerId]);
  } finally { await f.close(); }
}, 10000);

test('bridge text arriving during submitted compact waits until explicit completion', async () => {
  const f = await compactFixture();
  try {
    f.bridge.setCompactAccess(f.peerId, true);
    const compact = await f.request();
    await eventually(() => f.bridge.status().compactions.find(row => row.id === compact)?.status === 'submitted', 5000);
    const next = await f.request('next work item');
    await eventually(() => f.bridge.status().messages.some(row => row.id === next && row.status === 'pending'));
    expect(f.desktop.submissions).toHaveLength(0);
    f.desktop.completeCompaction();
    await eventually(() => f.bridge.status().messages.find(row => row.id === next)?.status === 'started');
    expect(f.desktop.submissions).toHaveLength(1);
  } finally { await f.close(); }
}, 10000);

test('conditional compact at the default threshold skips and an override reaches native dispatch', async () => {
  const f = await compactFixture();
  const server = await appServer(undefined, f.desktop.threadId);
  try {
    f.bridge.setTarget({ kind: 'app-server', path: server.path });
    server.setRollout([
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'turn_context', payload: { model: 'fixture-model' } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { total_tokens: 750 }, model_context_window: 1000,
      } } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]);
    const denied = await f.request('[bridge:compact-if]');
    await eventually(() => f.bridge.status().messages.some(row => row.id === denied && row.status === 'refused'));
    f.bridge.setCompactAccess(f.peerId, true);
    const defaultThreshold = await f.request('[bridge:compact-if]');
    await eventually(() => f.frames.some(frame => frame.type === 'user' && frame.message.content.includes(defaultThreshold)
      && frame.message.content.includes('"reasonCode":"below_threshold"') && frame.message.content.includes('"usedPercent":75')
      && frame.message.content.includes('"abovePercent":75')));
    expect(server.submissions).toHaveLength(0);
    f.db.run('DELETE FROM peer_guard');
    const override = await f.request('[bridge:compact-if abovePercent=74.5]');
    await eventually(() => f.bridge.status().compactions.find(row => row.id === override)?.status === 'submitted', 5500);
    expect(server.submissions.map(submission => submission.method)).toEqual(['thread/compact/start']);
    server.setItems([{ type: 'contextCompaction', id: 'fresh', completedAtMs: Date.now() }]);
    await eventually(() => f.bridge.status().compactions.find(row => row.id === override)?.status === 'completed');
  } finally { await f.close(); await server.close(); }
}, 12000);
