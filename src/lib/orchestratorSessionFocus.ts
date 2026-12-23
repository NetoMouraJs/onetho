import type { Project, SubTab, Terminal } from './types'

/** Agent tabs that can own a planner flow on the orchestration board. */
export const ORCHESTRATOR_FOCUS_AGENTS = ['claude', 'codex'] as const
export type OrchestratorFocusAgent = (typeof ORCHESTRATOR_FOCUS_AGENTS)[number]

export type OrchestratorSessionAction =
  | {
      action: 'focus'
      projectId: string
      boardTerminalId: string
      plannerPtyId: string
      /** True when this agent terminal is already in the board's orchestration group. */
      linked: boolean
    }
  | {
      action: 'link'
      projectId: string
      terminalId: string
      ptyId: string
      agent: OrchestratorFocusAgent
      /** Existing project board to attach to; omit when a new board must be created. */
      boardTerminalId?: string
    }
  | {
      action: 'unavailable'
      reason: 'no-pty' | 'unsupported-agent' | 'handoff' | 'viewer' | 'no-project'
    }

function isFocusAgent(type: string): type is OrchestratorFocusAgent {
  return (ORCHESTRATOR_FOCUS_AGENTS as readonly string[]).includes(type)
}

/** The project's orchestration board pane, if one already exists. */
export function findProjectOrchestratorBoard(project: Project): Terminal | undefined {
  return project.terminals.find((terminal) => terminal.kind === 'orchestrator')
}

/** Orchestration group that already pairs this agent terminal with a board. */
export function findOrchestrationGroupForTerminal(project: Project, terminalId: string) {
  return project.paneGroups?.find(
    (group) => group.kind === 'orchestration' && group.paneIds.includes(terminalId),
  )
}

/** Board pane id inside an orchestration group (the non-agent pane). */
export function boardIdFromOrchestrationGroup(
  project: Project,
  group: { paneIds: string[] },
  agentTerminalId: string,
): string | null {
  const boardId = group.paneIds.find((id) => id !== agentTerminalId)
  if (!boardId) return null
  const board = project.terminals.find(
    (terminal) => terminal.id === boardId && terminal.kind === 'orchestrator',
  )
  return board?.id ?? null
}

/**
 * Decides whether the active agent tab can Focus an existing board planner, Link to the project's
 * board, or must report why the action is unavailable. Matching uses the tab's `ptyId` only —
 * never the display title or cwd (#33).
 */
export function resolveOrchestratorSessionAction({
  project,
  terminalId,
  activeTab,
  gsdSyncViewer,
}: {
  project: Project | undefined
  terminalId: string
  activeTab: (Pick<SubTab, 'type' | 'ptyId'> & { handoff?: unknown }) | null | undefined
  gsdSyncViewer?: boolean
}): OrchestratorSessionAction {
  if (!project) return { action: 'unavailable', reason: 'no-project' }
  if (gsdSyncViewer) return { action: 'unavailable', reason: 'viewer' }
  if (!activeTab) return { action: 'unavailable', reason: 'no-pty' }
  if (activeTab.handoff) return { action: 'unavailable', reason: 'handoff' }
  const ptyId = activeTab.ptyId?.trim()
  if (!ptyId) return { action: 'unavailable', reason: 'no-pty' }
  if (!isFocusAgent(activeTab.type)) {
    return { action: 'unavailable', reason: 'unsupported-agent' }
  }

  const group = findOrchestrationGroupForTerminal(project, terminalId)
  const groupedBoardId = group ? boardIdFromOrchestrationGroup(project, group, terminalId) : null
  const projectBoard = findProjectOrchestratorBoard(project)
  const boardTerminalId = groupedBoardId ?? projectBoard?.id ?? null

  if (boardTerminalId) {
    return {
      action: 'focus',
      projectId: project.id,
      boardTerminalId,
      plannerPtyId: ptyId,
      linked: Boolean(groupedBoardId),
    }
  }

  return {
    action: 'link',
    projectId: project.id,
    terminalId,
    ptyId,
    agent: activeTab.type,
  }
}
