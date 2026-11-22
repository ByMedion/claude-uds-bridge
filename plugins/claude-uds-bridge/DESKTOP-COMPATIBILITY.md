# Desktop IPC compatibility

Checked on 2026-11-15 against the installed official macOS app, version 26.1111.21308, build 27194. These checks establish behavior for this build, not a public compatibility promise.

## macOS build 29803 and the shared app-server

Observed on November 21–22, 2026, with Claude UDS Bridge 0.2.16. Build **29030** was the last observed build with the legacy router on the test Mac. Desktop **26.1117.41037 (build 29803)** with bundled CLI **0.171.0-alpha.13** was the first confirmed break. The old `~/.codex/ipc/ipc.sock` remained on disk and returned `ECONNREFUSED`. The legacy `codex-ipc/ipc-<uid>.sock` was absent. The app bundle still computed the legacy socket paths, and the inspected code lacked the old router startup and follower handlers used by the bridge. An active IDE-owned legacy socket is covered in [IPC troubleshooting](IPC-TROUBLESHOOTING.md).

| Launch mode | Observed behavior on build 29803 |
| --- | --- |
| Ordinary Desktop launch | Desktop starts its own `app-server` over `stdio`. The native `codex_app` tools start, and the bridge cannot reach those live chats through the old router. |
| `CODEX_APP_SERVER_USE_LOCAL_DAEMON=1` | Desktop received the flag and still selected `stdio`. The daemon branch requires an empty set of local launch overrides, and Desktop supplies an override for `codex_app`. `features.daemon_auto_start` applies to CLI/TUI startup. The stock server accepts one `--listen` transport. [Upstream issue #41014](https://github.com/openai/codex/issues/41014) |
| Explicit `CODEX_APP_SERVER_WS_URL` | Desktop and the bridge attach to the same daemon over `ws+unix`. The existing chat retained its ID, the receiver reported ready, and a read-only check confirmed thread-scoped `SessionStart` trust. The live check covered transport and hook trust. |

The shared launch uses the daemon's socket for the same Codex profile. With a custom profile, take `socketPath` from that profile's `daemon bootstrap` output and use it in the URL. The tested setup used a local-only Unix socket with remote control and auto-update disabled.

Desktop normally passes `CODEX_APP_TOOLS_PIPE_PATH` to the Core process it starts. An independently started daemon misses that environment variable, so the `codex_app` MCP fails to start and native tools such as `list_threads` and `send_message_to_thread` are unavailable. The upstream report also documents a peer identity check on the Desktop socket. The app-server's public `thread/list` returned chats in a read-only probe. The bridge's Codex-to-Claude tools remain available on the shared daemon. [Upstream issue #47425](https://github.com/openai/codex/issues/47425) · [App Server API](https://learn.chatgpt.com/docs/app-server)

### Retest after Desktop updates

1. Record the installed app version and build, bundled CLI version, and running daemon version. Start Desktop normally and use `diagnose` in one existing chat. Check both the bridge connection and the native `codex_app` tool list or startup status.
2. If ordinary launch still leaves the bridge unreachable, use the [shared launch steps](skills/codex-claude-bridge/SKILL.md#restore-the-macos-desktop-transport). Confirm that the same chat is loaded on the target server, the receiver is ready and `SessionStart` is trusted. A `notLoaded` result means the daemon sees a saved chat that still needs loading before receiver recovery.
3. Check the current launch in `~/Library/Logs/com.openai.codex/` for `transportKind=stdio` or `transportKind=websocket`. Check the `codex_app` startup result for `CODEX_APP_TOOLS_PIPE_PATH`. A newer version may restore compatibility. Verify native tool availability and, when authorized, an actual message round trip before reporting full recovery.

## What the stream version means

`packet.version` is the compatibility version of one Desktop IPC method, separate from MCP's protocol version. Static reading of the installed app's `app.asar` found this method table:

| Method | Version |
| --- | --- |
| `thread-stream-state-changed` | 13 |
| `thread-owner-discovery` | 1 |
| `thread-follower-start-turn` | 2 |
| `thread-follower-steer-turn` | 1 |
| `thread-follower-set-queued-follow-ups-state` | 3 |
| `thread-follower-remove-queued-message` | 1 |

The adapter accepts stream versions 11 and 13 and retains the existing owner, conversation ID, payload, socket, and permission checks. Passing a version guard alone does not establish semantic compatibility. Runtime/permission observation and receiver startup were verified on the real app; tests exercise supported and rejected versions, malformed permissions, input attribution, and uncertain acknowledgements.

The public [openai/codex source](https://github.com/openai/codex/tree/b7056f3408522716b6643c8b3e23ce7c9b53b041) was searched at that SHA. Its IDE-context IPC client mentions the stream in a test, but the Desktop stream implementation and 11-to-13 schema history were not present. The checked public changelog and latest 40 GitHub releases did not explain the version bump. The exact upstream schema delta remains unknown.

## Recovery boundaries

Discovery probes only the primary Desktop endpoint and the known per-user legacy endpoint. It tries the legacy endpoint only after a missing/refused primary socket. Incompatible protocols and unsafe ownership fail closed. This can recover a compatible alternate router, but cannot repair an incompatible IDE/Desktop router or a missing Desktop owner.

`recover_receiver` reuses an active lifecycle recorded by `SessionStart`; it never grants hook trust, changes inbox policy, resumes another chat, or replays an uncertain delivery. Held-message deadlines remain in force. A transient Desktop disconnect suspends permission-based acceptance until a fresh snapshot arrives.

## Queue rollback (0.2.8)

The earlier queue-admission integration has been reverted. Native queue endpoint versions in the evidence table describe the installed Desktop protocol, not a supported bridge delivery mode. The bridge no longer calls the admission/removal endpoints. See [TODO](../../TODO.md#revisit-queue-delivery) for observed coordination failures and the sender controls required before revisiting this feature. Existing native queued work is not modified by the rollback.
