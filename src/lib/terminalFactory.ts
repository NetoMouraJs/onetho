import { nanoid } from 'nanoid'

import { MAX_RECENT_PROJECT_TABS } from '../stores/projectsStore.constants'
import { basename } from './paths'
import type {
  AgentHandoffBootstrap,
  AgentRuntimeProfile,
  AgentType,
  BrowserPaneOptions,
  LayoutMode,
  Project,
  SubTab,
  TabCustomLaunch,
  Terminal,
  WorkspaceContainer,
  WorkspaceRecentTab,
} from './types'

export function newContainer(
  projectId: string,
  paneIds: string[],
  layout: LayoutMode,
): WorkspaceContainer {
  return {
    projectId,
    paneIds,
    lastUsedAt: Date.now(),
    size: 0,
    internalLayout: layout,
    collapsed: false,
  }
}

export function rememberProjectTab(
  recentProjectIds: string[] | undefined,
  projectId: string,
): string[] {
  const current = (recentProjectIds ?? []).slice(0, MAX_RECENT_PROJECT_TABS)
  if (current.includes(projectId)) return current
  if (current.length < MAX_RECENT_PROJECT_TABS) return [...current, projectId]
  return [...current.slice(0, MAX_RECENT_PROJECT_TABS - 1), projectId]
}

export function rememberWorkspaceTab(
  recentTabs: WorkspaceRecentTab[] | undefined,
  tab: WorkspaceRecentTab,
): WorkspaceRecentTab[] {
  const current = (recentTabs ?? []).slice(0, MAX_RECENT_PROJECT_TABS)
  if (current.some((item) => item.kind === tab.kind && item.id === tab.id)) return current
  if (current.length < MAX_RECENT_PROJECT_TABS) return [...current, tab]
  return [...current.slice(0, MAX_RECENT_PROJECT_TABS - 1), tab]
}

export function makeDefaultTerminal(args: {
  name: string
  cwd: string
  firstTab: {
    type: AgentType
    name?: string
    cwd: string
    extraArgs?: string[]
    runAsAdmin?: boolean
    initialInput?: string
    handoff?: AgentHandoffBootstrap
    runtimeProfile?: AgentRuntimeProfile
    useRouter9?: boolean
    ptyId?: string
    customLaunch?: TabCustomLaunch
  }
  worktreeAgentId?: string
  gsdSyncViewer?: boolean
  ephemeralConflictAgent?: boolean
  ephemeralUtility?: boolean
}): Terminal {
  const tabId = nanoid()
  const now = Date.now()
  return {
    id: nanoid(),
    name: args.name,
    cwd: args.cwd,
    activeTabId: tabId,
    disabled: false,
    laneVisible: null,
    lastUsedAt: now,
    worktreeAgentId: args.worktreeAgentId,
    gsdSyncViewer: args.gsdSyncViewer,
    ephemeralConflictAgent: args.ephemeralConflictAgent,
    ephemeralUtility: args.ephemeralUtility,
    tabs: [
      {
        id: tabId,
        type: args.firstTab.type,
        name: args.firstTab.name ?? args.firstTab.type,
        cwd: args.firstTab.cwd,
        lastUsedAt: now,
        ptyId: args.firstTab.ptyId ?? null,
        extraArgs: args.firstTab.extraArgs,
        runAsAdmin: args.firstTab.runAsAdmin,
        initialInput: args.firstTab.initialInput,
        handoff: args.firstTab.handoff,
        runtimeProfile: args.firstTab.runtimeProfile,
        useRouter9: args.firstTab.useRouter9,
        customLaunch: args.firstTab.customLaunch,
      },
    ],
  }
}

const MARKDOWN_FILE_PATTERN = /\.(md|markdown|mdx)$/i
const VIDEO_FILE_PATTERN = /\.(mp4|m4v|mov|avi|mkv|webm|ogv)$/i
const IMAGE_FILE_PATTERN = /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i

function classifyPaneKind(filePath: string): 'markdown' | 'video' | 'image' | 'file' {
  if (VIDEO_FILE_PATTERN.test(filePath)) return 'video'
  if (IMAGE_FILE_PATTERN.test(filePath)) return 'image'
  return MARKDOWN_FILE_PATTERN.test(filePath) ? 'markdown' : 'file'
}

export function makeFilePane(args: { filePath: string; name?: string }): Terminal {
  const filePath = args.filePath.trim().replace(/:\d+(?::\d+)?$/, '')
  return {
    id: nanoid(),
    name: args.name?.trim() || basename(filePath) || filePath,
    cwd: '',
    activeTabId: '',
    disabled: false,
    laneVisible: null,
    lastUsedAt: Date.now(),
    tabs: [],
    kind: classifyPaneKind(filePath),
    filePath,
  }
}

export function makeDiffPane(args: {
  filePath: string
  repoRoot: string
  staged: boolean
  name?: string
}): Terminal {
  const filePath = args.filePath.trim().replace(/:\d+(?::\d+)?$/, '')
  return {
    id: nanoid(),
    name: args.name?.trim() || `Diff: ${basename(filePath) || filePath}`,
    cwd: args.repoRoot,
    activeTabId: '',
    disabled: false,
    laneVisible: null,
    lastUsedAt: Date.now(),
    tabs: [],
    kind: 'diff',
    filePath,
    staged: args.staged,
  }
}

export function makeWebPane(args: BrowserPaneOptions): Terminal {
  const url = args.url.trim()
  let host = url
  try {
    host = new URL(url).hostname
  } catch {
    // Keep the original value as the display name when the URL is incomplete.
  }
  return {
    id: nanoid(),
    name: args.name?.trim() || host,
    cwd: '',
    activeTabId: '',
    disabled: false,
    laneVisible: null,
    lastUsedAt: Date.now(),
    tabs: [],
    kind: 'web',
    url,
    browserConfig: {
      javascriptEnabled: args.javascriptEnabled ?? true,
      zoom: args.zoom ?? 1,
      resourceMode: args.resourceMode ?? 'app-first',
      ...(args.engine ? { engine: args.engine } : {}),
      ...(args.watchTargetId ? { watchTargetId: args.watchTargetId } : {}),
    },
  }
}

export function resolveTerminalCwd(terminal: Terminal | null | undefined): string {
  if (!terminal) return ''
  const activeTab = terminal.tabs.find((t) => t.id === terminal.activeTabId) ?? terminal.tabs[0]
  return activeTab?.cwd?.trim() || terminal.cwd?.trim() || ''
}

export function touchTerminalUsage(terminal: Terminal, tabId = terminal.activeTabId): Terminal {
  const now = Date.now()
  const activeTabId = terminal.tabs.some((tab) => tab.id === tabId) ? tabId : terminal.activeTabId
  return {
    ...terminal,
    lastUsedAt: now,
    activeTabId,
    tabs: terminal.tabs.map((tab) => (tab.id === activeTabId ? { ...tab, lastUsedAt: now } : tab)),
  }
}

/**
 * Sidebar rows prefer a live auto-derived title — Claude's own session title, or the active
 * sub-tab's agent-type name — over the terminal's own `name`. That makes sense for an
 * unrenamed pane, but it silently shadows an explicit rename forever, since the sub-tab name is
 * always truthy. `customName` (set only by the rename action) lets that explicit choice win.
 */
export function sidebarTerminalDisplayName(terminal: Terminal, chatTitle: string | null): string {
  if (terminal.customName) return terminal.name
  const activeTab = terminal.tabs.find((tab) => tab.id === terminal.activeTabId) ?? terminal.tabs[0]
  return chatTitle ?? activeTab?.name ?? terminal.name
}

export function pickMostRecentTab(terminal: Terminal, excludeTabId?: string): SubTab | null {
  const candidates = terminal.tabs.filter((tab) => tab.id !== excludeTabId)
  if (candidates.length === 0) return null
  return (
    [...candidates].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0] ?? candidates[0]
  )
}

export function collectTerminalPtyIds(terminals: Terminal[]): string[] {
  return terminals.flatMap((terminal) =>
    terminal.tabs.map((tab) => tab.ptyId).filter((ptyId): ptyId is string => Boolean(ptyId)),
  )
}

export function clearTerminalPtyIds(terminal: Terminal): Terminal {
  if (terminal.tabs.length === 0) return terminal
  return {
    ...terminal,
    tabs: terminal.tabs.map((tab) => (tab.ptyId ? { ...tab, ptyId: null } : tab)),
  }
}

export function resetTerminalRuntime(terminal: Terminal): Terminal {
  if (terminal.tabs.length === 0) return terminal
  return {
    ...terminal,
    tabs: terminal.tabs.map((tab) => ({
      ...tab,
      ptyId: null,
      sessionId: undefined,
      completionUnread: false,
    })),
  }
}

/** Matches the `.alethe/worktrees/` OR `.alethe/merge-envs/` segment (Windows or
 *  POSIX) anywhere in the path — including nested worktrees, where the
 *  leftmost match still points at the outermost segment (the real root).
 *  Repeated separators (`//`, `\\`) still count. `merge-envs` is the
 *  conflict-resolution agent's ephemeral environment (`conflict_resolution.rs`)
 *  — same class of "isolated path that doesn't represent the project's main
 *  folder" as regular worktrees. */
const ALETHE_WORKTREES_SEGMENT = /[\\/]+\.alethe[\\/]+(?:worktrees|merge-envs)[\\/]+/i

/** App-shell views keep this prefix after save (`orchestrator_shells.rs`). */
const ORCHESTRATOR_SHELL_PTY_PREFIX = 'orchestrator-shell-'

export function isOnethoTaskFolder(cwd: string): boolean {
  return ALETHE_WORKTREES_SEGMENT.test(cwd)
}

function deriveRepoRootFromWorktreeCwd(cwd: string): string {
  const match = cwd.match(ALETHE_WORKTREES_SEGMENT)
  if (!match || match.index === undefined) return ''
  return cwd.slice(0, match.index)
}

function isExistingPtyView(terminal: Terminal): boolean {
  return terminal.tabs.some((tab) => tab.ptyId?.startsWith(ORCHESTRATOR_SHELL_PTY_PREFIX))
}

/** Terminals whose folder may stand for the project. Isolated, worker, ephemeral
 *  and existing-PTY views stay out; both folder helpers share this list. */
function projectFolderTerminals(project: Project): Terminal[] {
  return project.terminals
    .filter(
      (terminal) =>
        terminal.kind !== 'worker' &&
        !terminal.worktreeAgentId &&
        !terminal.gsdSyncViewer &&
        !terminal.ephemeralConflictAgent &&
        !terminal.ephemeralUtility &&
        !isExistingPtyView(terminal),
    )
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
}

function isolatedFolderTerminals(project: Project): Terminal[] {
  return project.terminals
    .filter((terminal) => terminal.kind !== 'worker' && !isExistingPtyView(terminal))
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
}

function cwdFromTerminals(terminals: Terminal[]): string {
  for (const terminal of terminals) {
    const cwd = resolveTerminalCwd(terminal)
    if (cwd) return cwd
  }
  return ''
}

function derivedRootFromTerminals(terminals: Terminal[]): string {
  for (const terminal of terminals) {
    const cwd = resolveTerminalCwd(terminal)
    const derived = cwd && deriveRepoRootFromWorktreeCwd(cwd)
    if (derived) return derived
  }
  return ''
}

export function getProjectDefaultCwd(
  project: Project | null | undefined,
  projects: Project[] = [],
): string {
  if (!project) return ''
  if (project.defaultCwd?.trim()) return project.defaultCwd.trim()
  const candidates = [project]
  if (project.groupId) {
    candidates.push(...projects.filter((p) => p.id !== project.id && p.groupId === project.groupId))
  }

  for (const candidate of candidates) {
    // A project's own isolated terminals say more about it than another project of the group.
    const cwd =
      cwdFromTerminals(projectFolderTerminals(candidate)) ||
      derivedRootFromTerminals(isolatedFolderTerminals(candidate))
    if (cwd) return cwd
  }
  return ''
}

export function getProjectRepoRoot(project: Project | null | undefined): string {
  if (!project) return ''
  const cwd = cwdFromTerminals(projectFolderTerminals(project))
  if (cwd) return cwd
  return derivedRootFromTerminals(isolatedFolderTerminals(project))
}

/** True when the repository path was cut from an isolated task folder, not taken
 *  from `defaultCwd` or a normal terminal. */
export function isDeducedProjectRepoRoot(project: Project | null | undefined): boolean {
  if (!project || project.defaultCwd?.trim()) return false
  if (cwdFromTerminals(projectFolderTerminals(project))) return false
  return Boolean(derivedRootFromTerminals(isolatedFolderTerminals(project)))
}
