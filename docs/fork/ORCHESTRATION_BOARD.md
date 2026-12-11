# Orchestration board interactions

This guide describes the Windows behavior in Onetho 0.1.0-rc04 (306c838c). A running shell card
shows one line of terminal output and controls for stopping, restarting, and opening the terminal.

## From a shell card to its terminal

```mermaid
flowchart TD
    S[Shell card] --> C{Where did you click?}
    C -->|Left-click the card| T{Is text selected?}
    T -->|Yes| K[Keep the text selection]
    T -->|No| V{Does this PTY have a live workspace tab?}
    V -->|Yes| F[Focus the existing tab]
    V -->|No| I[Open the shell terminal in the inspector]
    C -->|Right-click the card| N[No shell context menu]
    C -->|Click Open terminal| W[Close the inspector and look for the PTY tab]
    I -->|Open terminal| W
    W --> X{Is there a live tab?}
    X -->|Yes| F
    X -->|No| Y[Add a workspace tab for the same PTY]
    C -->|Click Stop or Restart| A[Run the selected shell action]
```

The inspector opens over the board and attaches to the shell's PTY. **Open terminal** looks for a
live tab for that PTY across projects. If it finds one, it focuses it. Otherwise, it adds a tab for the
same PTY and replaces a stale reference in the current project if present.
[Shell card](../../src/components/OrchestratorPane/ShellNode.tsx) ·
[Tab and inspector navigation](../../src/components/OrchestratorPane/index.tsx) ·
[Inspector](../../src/components/OrchestratorPane/OrchestratorInspector.tsx)

## Clicks and gestures

| Target | Left mouse button | Right mouse button |
| --- | --- | --- |
| Shell card | Opens the inspector or focuses the existing terminal tab. Selected text suppresses the action. Enter and Space use the same action. | No shell-specific context menu. |
| Running shell controls | **Stop** stops the process. **Restart** starts the command again. **Open terminal** shows the shell in the workspace. | No shell-specific context menu. |
| Stopped or exited shell controls | **Play** runs the command again. **Remove** removes the card from the board. | No shell-specific context menu. |
| Worker card | Opens the worker inspector. Selected text suppresses the action. | Shows **Open**. Workers managed by Onetho also offer **Restart**, and **Stop** while queued, running, or blocked. |
| Worker row in the sidebar | Opens the worker inspector. | Shows the same worker menu. |
| Planner card | Focuses the planner terminal when a target is available and the board is in the main window. | No planner-specific context menu. |
| **Shells** group | Displays the shell count. | No group-specific context menu. |
| Board background | Drag to pan. Ctrl or Cmd with the mouse wheel zooms around the pointer. | Right-drag does not pan. |

The shell card and its controls stop pointer-down events from reaching the canvas so users can
select text or use the controls without starting a pan. The interactive terminal handles its own
context menu. [Text selection guard](../../src/components/OrchestratorPane/cardOpenClick.ts) ·
[Shell controls by status](../../src/lib/orchestratorShells.ts) ·
[Worker menu](../../src/components/OrchestratorPane/WorkerContextMenu.tsx) ·
[Terminal events](../../src/components/XTermView/useXtermSession.ts)

## How the terminal preview updates

```mermaid
flowchart LR
    P[Shell PTY] --> L[Output and scrollback]
    L --> F[Read the last line]
    T[Running shell card] -->|Poll every 2 seconds| F
    F --> A[Strip ANSI and resolve carriage-return rewrites]
    A --> C[Show one line with ellipsis if needed]
    P -->|PTY events| X[Interactive terminal in inspector or workspace]
    E[Shell stops or exits] --> G[Orchestrator saves final output]
    G -->|Read again when shell status changes| F
```

- **Card preview.** The card requests output when it mounts and when the shell status changes. It
  polls every two seconds while the shell is running. The backend extracts one line from the output
  tail and strips ANSI escape sequences. The card displays that line with ellipsis if needed.
  [Polling](../../src/components/OrchestratorPane/ShellNode.tsx) ·
  [Output by shell status](../../src-tauri/src/orchestrator_core.rs) ·
  [Tail extraction](../../src-tauri/src/orchestrator_shells.rs) ·
  [Preview styling](../../src/components/OrchestratorPane/ShellNode.module.css)
- **Interactive terminal.** The inspector and workspace use XTermView with the shell's PTY.
  XTermView receives PTY events and renders terminal screen updates, including interactive layouts.
  [Inspector](../../src/components/OrchestratorPane/OrchestratorInspector.tsx) ·
  [XTermView session](../../src/components/XTermView/useXtermSession.ts)
- **Final output.** On process exit, the shell host waits for pending scrollback writes before
  reporting the exit. A preview request for a stopped or exited shell uses the saved output.
  [Shell host](../../src-tauri/src/orchestrator_shell_host.rs) ·
  [Output by shell status](../../src-tauri/src/orchestrator_core.rs)

## Diagnosing preview lag and navigation

| Symptom | Behavior in the code | What to check in the app |
| --- | --- | --- |
| The preview trails the terminal or skips updates. | Polling samples one line. Output may change several times between samples. | Measure the lag and check whether the preview catches up on the next poll. |
| The preview shows older output or stays unchanged. | Requests in the same polling effect can overlap. A late response can overwrite a newer one. A rejected request leaves the previous preview in place and shows no error. | Check response order and request failures when the lag persists. |
| The inspector shows the prompt, then stops displaying typed input. | In 0.1.0-rc04, resource sampling marked a PTY without a workspace tab as hidden, even when its inspector was open. The shell continued running while live rendering stopped. | Check the same shell in the inspector and the workspace. Leave the inspector open for more than one five-second sample and verify that typed input still appears. |
| A shell card click leads to a different view. | A live tab takes focus. Otherwise the inspector opens. Active text selection suppresses the action. | Reproduce with and without a live tab and with and without selected text. |

The click paths and preview behavior come from the source. Preview lag and out-of-order responses
still require observation in the running app.
