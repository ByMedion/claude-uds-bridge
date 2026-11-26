import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { tmpdir } from 'node:os';
import { AppServer, AppServerDisconnected, ThreadUnavailable, withAppServer } from './app-server';
import { observeDesktopTurnFailures, type TurnFailureHandler } from './turn-failure';
import { observeAppServerReplyBlocks, observeDesktopReplyBlocks, type ReplyBlockedHandler } from './reply-blocked';
import { privateDirectory, queueRemoved, DeliveryUnsupported, type DeliveryMode } from './claude';
import { deliverToDesktop, DesktopDisconnected, readDesktopInputs, readDesktopRuntime, readDesktopContext, readDesktopCompactions, compactDesktop, watchDesktop, type Runtime } from './desktop';

export const targetSchema = z.object({ kind: z.enum(['app-server', 'desktop']), path: z.string() });
export type Target = z.infer<typeof targetSchema>;

export function appServerSocket(codexHome: string) {
  const path = join(codexHome, 'app-server-control', 'app-server-control.sock');
  privateDirectory(dirname(path));
  const destination = lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : path;
  return join(realpathSync(dirname(destination)), basename(destination));
}

export async function discoverTarget(ipcPath: string, threadId: string): Promise<Target> {
  try {
    const target = { kind: 'app-server' as const, path: appServerSocket(dirname(dirname(ipcPath))) };
    await withAppServer(target.path, threadId, server => server.runtime());
    return target;
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && ['ENOENT', 'ECONNREFUSED'].includes(String(error.code));
    if (!missing && !(error instanceof ThreadUnavailable)) throw error;
  }
  return discoverDesktopTarget(desktopSocketPaths(ipcPath), threadId);
}

export function desktopSocketPaths(ipcPath: string, temporaryDirectory = tmpdir(), uid = process.getuid?.()) {
  return [...new Set([ipcPath, ...(uid === undefined ? [] : [join(temporaryDirectory, 'codex-ipc', uid ? `ipc-${uid}.sock` : 'ipc.sock')])])];
}

export async function discoverDesktopTarget(paths: string[], threadId: string): Promise<Target> {
  const unavailable: string[] = [];
  for (const path of paths) {
    try {
      await readDesktopRuntime(path, threadId);
      return { kind: 'desktop', path };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ECONNREFUSED'].includes(String(error.code)))) throw error;
      unavailable.push(`${path} (${error.code})`);
    }
  }
  throw new Error(`No reachable Desktop IPC socket: ${unavailable.join(', ')}. Check socket ownership and the trusted SessionStart hook. If Desktop reused an incompatible IDE router, inspect listener ownership and IPC-TROUBLESHOOTING.md; do not automatically stop the IDE or unlink its live socket.`);
}

export async function watchCodex(target: Target, threadId: string, onState: (state: Runtime) => void, onDisconnect: () => void,
  onTurnFailure?: TurnFailureHandler, onReplyBlocked?: ReplyBlockedHandler) {
  let server: AppServer | undefined;
  let closeDesktop: (() => void) | undefined;
  let stopped = false;
  let ready = false;
  let recovering = false;
  const observeFailure: TurnFailureHandler | undefined = onTurnFailure && (failure => { if (!stopped) onTurnFailure(failure); });
  const observeReply: ReplyBlockedHandler | undefined = onReplyBlocked && (event => { if (!stopped) onReplyBlocked(event); });
  const inspectFailure = target.kind === 'desktop' && observeFailure && observeDesktopTurnFailures(observeFailure);
  const inspectReply = target.kind === 'desktop' && observeReply && observeDesktopReplyBlocks(observeReply);
  const inspectDesktop = inspectFailure || inspectReply ? (state: { turns?: unknown; turnHistory?: unknown }) => {
    if (inspectFailure) inspectFailure(state);
    if (inspectReply) inspectReply(state);
  } : undefined;
  const inspectAppServer = observeReply && target.kind === 'app-server' ? observeAppServerReplyBlocks(observeReply) : undefined;
  const close = () => { stopped = true; server?.close(); closeDesktop?.(); };
  const attach = async () => {
    if (target.kind === 'desktop') {
      closeDesktop = await watchDesktop(target.path, threadId, state => { if (!stopped) onState(state); },
        error => { if (ready) void recover(error); }, inspectDesktop);
      if (stopped) closeDesktop();
      return;
    }
    server = new AppServer(target.path, threadId, error => { if (ready) void recover(error); });
    await server.connect();
    await server.observe(state => { if (!stopped) onState(state); }, observeFailure, inspectAppServer);
    if (stopped) server.close();
  };
  const recover = async (error: unknown) => {
    if (stopped || recovering) return;
    recovering = true;
    onState({ status: 'unknown', mode: 'unknown' });
    const deadline = Date.now() + 30000;
    let delay = 250;
    while (!stopped && reconnectable(error) && Date.now() < deadline) {
      await Bun.sleep(delay);
      if (stopped) return;
      try { await attach(); recovering = false; return; }
      catch (failure) { server?.close(); closeDesktop?.(); error = failure; delay = Math.min(delay * 2, 2000); }
    }
    if (!stopped) { close(); onDisconnect(); }
  };
  try { await attach(); ready = true; return close; }
  catch (error) { close(); throw error; }
}

function reconnectable(error: unknown) {
  return error instanceof AppServerDisconnected || error instanceof DesktopDisconnected || (error instanceof Error && 'code' in error
    && ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(String(error.code)));
}

export function readCodexRuntime(target: Target, threadId: string) {
  return target.kind === 'desktop' ? readDesktopRuntime(target.path, threadId)
    : withAppServer(target.path, threadId, server => server.runtime());
}

export function readCodexInputs(target: Target, threadId: string, awaiting: string[]) {
  return target.kind === 'desktop' ? readDesktopInputs(target.path, threadId)
    : withAppServer(target.path, threadId, server => server.inputs(awaiting));
}

export function deliverToCodex(target: Target, threadId: string, inputId: string, text: string, delivery: DeliveryMode = 'steer') {
  if (delivery !== 'steer') return Promise.reject(new DeliveryUnsupported(queueRemoved));
  if (target.kind === 'desktop') return deliverToDesktop(target.path, threadId, inputId, text);
  return withAppServer(target.path, threadId, server => server.submit(inputId, text));
}

export type CodexContext = { cwd: string; owner: string; runtime: Runtime; hasExecutionEnvironments: boolean };
export function readCodexContext(target: Target, threadId: string): Promise<CodexContext> {
  return target.kind === 'desktop' ? readDesktopContext(target.path, threadId)
    : withAppServer(target.path, threadId, server => server.context());
}

export function readCompactions(target: Target, threadId: string, includeUsage = false) {
  return target.kind === 'desktop' ? readDesktopCompactions(target.path, threadId)
    : withAppServer(target.path, threadId, server => server.compactionState(includeUsage));
}
export function compactCodex(target: Target, threadId: string, expectedMode?: Runtime['mode'], abovePercent?: number) {
  return target.kind === 'desktop'
    ? abovePercent === undefined ? compactDesktop(target.path, threadId, expectedMode) : Promise.resolve(false)
    : withAppServer(target.path, threadId, server => server.compact(expectedMode, abovePercent));
}
