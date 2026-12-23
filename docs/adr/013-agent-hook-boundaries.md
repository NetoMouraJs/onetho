# ADR-013: Bound hook requests and settings to their intended scope

Status: accepted

## Context

The local agent listener carries a per-process token. Main already writes Claude settings
privately, but each planner and voice/orchestrator variant has its own file. Prefix routing and
an implicit hook fallback accept unintended request targets. Logging selected payload fields
still exposes untrusted content, even when tool inputs are omitted.

## Decision

Validate POST and exact route names at one request boundary before authentication or body
handling. Keep the existing MCP, spawn, Codex, OpenCode and hook handlers behind that boundary.
Log only the received byte count for hook payloads, with no event names, tool names or agent ids.
Track successfully written Claude settings paths under a process-local mutex. On ExitRequested
and Exit, stop further settings writes and replace the content of only those tracked files with
`{}`, retrying failures at the later exit event. Claude Code stores `--settings <path>` with a
session and repeats it on resume, so the path must outlive the app
([#159](https://github.com/NetoMouraJs/onetho/issues/159)). On start, remove settings files that
hold exactly `{}`, were emptied more than 30 days ago and carry the port this app now listens on:
no other running app writes those. Keep main's permission release, voice hooks and Codex configuration.

## Alternatives rejected

- Prefix matching or falling back to hooks lets unrelated paths trigger handlers.
- Redacting only known sensitive events misses session prompts, future events and metadata.
- Keeping one settings path misses files belonging to other planners or hook variants.
- Deleting tracked files on exit, the first version of this decision, left sessions that Claude
  Code could no longer resume.
- Deleting files with content found in the runtime directory risks other app instances' files; on
  Windows the existing directory is the user's shared temporary folder.

## Consequences

Clients must send POST to an exact supported path, without trailing slashes or query suffixes.
Authentication remains mandatory. Logs retain request size and fixed failure messages, reducing
content available for debugging. Cleanup is idempotent and cannot race a late tracked write.
Abnormal process termination can still leave settings files with content behind; their token is
no longer valid. A session resumed outside the app after it closed runs without Onetho's hooks. One
resumed only outside the app for more than 30 days loses its file. On Linux the runtime folder may
be cleared at logout, which this change does not cover. This change does not alter
persisted workspace data or remove Codex's install-scoped forwarding scripts.

## Source references

- Route validation: [hook_route](../../src-tauri/src/agent_events.rs#L1708).
- Request boundary: [accept_hook_request](../../src-tauri/src/agent_events.rs#L1744).
- Redacted diagnostics: [hook_log_line](../../src-tauri/src/agent_events.rs#L231).
- Settings ownership: [HookSettingsFiles](../../src-tauri/src/agent_events.rs#L528).
- Settings writer: [agent_hooks_settings_path](../../src-tauri/src/agent_events.rs#L626).
- Exit cleanup: [cleanup_settings_files](../../src-tauri/src/agent_events.rs#L606) and
  [run event handling](../../src-tauri/src/lib.rs#L784).
- Start cleanup: [prune_emptied_settings_files](../../src-tauri/src/agent_events.rs#L616).
