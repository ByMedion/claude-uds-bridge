---
name: codex-claude-bridge
description: Coordinate with local Claude or Codex sessions, diagnose and recover bridge receivers, and use the bridge when native Codex chat tools are unavailable.
---

# Connect Codex to Claude

1. Use `claude_uds_bridge.list_sessions` and `status` to identify the intended **Claude** session by ID, title and project and check this chat's receiver. Names and directories can repeat.
2. If the receiver is missing or its version differs from MCP, call `diagnose`, then `recover_receiver`. Follow any reported blocker or human hook-review requirement; recovery never grants trust or changes inbox permissions. See [receiver recovery](../../RECEIVER-RECOVERY.md) for exceptional cases.
3. Send the authorized message with `send_message`. Continue independent work while waiting for the separate reply. The tool description explains transport outcomes, idle subscription and send limits.

## Coordinate with another Codex chat

Prefer native `list_threads`, `read_thread`, `wait_threads` and `send_message_to_thread`. Discover deferred tools by name. When the native route is unavailable, use the bridge for an authorized local target.

1. Find the target with `list_sessions` and confirm its Codex identity, project and fresh `sessionId`. Check `supportsCodexFallback` in the listing and in this chat's `status`.
2. Call `send_message` using that ID. `socket-written` reports a write. `consumed` confirms the input appeared in the recipient's native history. The reply arrives separately.
3. Check `status` by message ID if delivery is uncertain. Honor permission denials, inbox settings and send limits on either route. Keep earlier uncertain inputs out of automatic retries.

## Recover several local Codex chats

For user-authorized batch recovery, select the local chat IDs with native `list_threads`. Group chats by checkout and put a loaded chat first. Use the bundled [recovery script](../../dist/recover-receivers.js) from this installed plugin in one shell call. Resolve its path relative to this skill and pass absolute paths.

```sh
bun /absolute/plugin/path/dist/recover-receivers.js --cwd /absolute/checkout THREAD_ID ...
```

The script needs a loaded chat and a trusted hook. Open a `notLoaded` chat through native Codex navigation if needed for the requested recovery. Report each result from the script's JSON and stop on a shared IPC preflight error. See [receiver recovery](../../RECEIVER-RECOVERY.md#batch-recovery) for limits.

## Restore the macOS Desktop transport

Desktop **26.1117.41037 (build 29803)** was the first tested build where the legacy socket stopped serving the bridge. After updating Desktop, try an ordinary launch and check `diagnose` first. If the bridge still has no reachable transport, coordinate a Desktop restart with the user and use the shared local app-server.

Run `bootstrap` once to set up the daemon. Use `start` as needed and wait for `version` to show `status: running`.

```sh
CODEX_DESKTOP_CLI='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
"$CODEX_DESKTOP_CLI" app-server daemon bootstrap
"$CODEX_DESKTOP_CLI" app-server daemon start
"$CODEX_DESKTOP_CLI" app-server daemon version
```

Fully quit Desktop before relaunching. For the default Codex profile, run:

```sh
/usr/bin/open --env \
  "CODEX_APP_SERVER_WS_URL=ws+unix://localhost${HOME}/.codex/app-server-control/app-server-control.sock:/rpc" \
  -a /Applications/ChatGPT.app
```

Open the same chat and check `diagnose` for a reachable `app-server` and a ready receiver with a reply address. Use normal receiver recovery if needed. On build 29803 the shared launch makes native `codex_app` chat tools unavailable. To restore ordinary launch, fully quit Desktop and launch it from the Dock or run `/usr/bin/open -a /Applications/ChatGPT.app`. See [Desktop compatibility](../../DESKTOP-COMPATIBILITY.md#macos-build-29803-and-the-shared-app-server) for the investigation and the checks to repeat on newer builds.

## Compaction and troubleshooting

Use `inbox` with `view: "send_limit"` to open the human form for the profile-wide automatic send limit. It is off by default.

To configure Claude-requested context compaction, use the bundled `bridge-compact-access` skill or call `compact_access` directly to open its human form. See [compaction](../../COMPACTION.md) for protocol and native API details. Tool descriptions and status explain grants, progress and final results.

For an IPC router conflict involving JetBrains Air, see [the shared troubleshooting reference](../../IPC-TROUBLESHOOTING.md). Machine-specific preferences belong in local guidance and take precedence over generic troubleshooting options.
