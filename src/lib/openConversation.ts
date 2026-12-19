import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { customLaunchBinary } from './projectCustomAgents'
import { namesFixedConversation, typedSessionId } from './sessionLaunch'
import type { Project, SubTab } from './types'

type CustomTab = Pick<SubTab, 'type' | 'extraArgs' | 'customLaunch'>

export type OpenConversation = { projectId: string; terminalId: string; tabId: string }

/** The conversation a tab follows, or the one its command names when it has not started yet. */
function conversationOf(tab: SubTab): string | undefined {
  if (tab.sessionId) return tab.sessionId
  return tab.customLaunch ? typedSessionId(tab.type, tab.extraArgs ?? []) : undefined
}

function runsSameCommand(tab: CustomTab, other: CustomTab): boolean {
  const args = tab.extraArgs ?? []
  const otherArgs = other.extraArgs ?? []
  return (
    tab.customLaunch?.agentId === other.customLaunch?.agentId &&
    tab.type === other.type &&
    customLaunchBinary(tab.customLaunch) === customLaunchBinary(other.customLaunch) &&
    args.length === otherArgs.length &&
    args.every((arg, index) => arg === otherArgs[index])
  )
}

function findTab(
  projects: readonly Project[],
  matches: (tab: SubTab) => boolean,
): OpenConversation | null {
  for (const project of projects) {
    for (const terminal of project.terminals) {
      const tab = terminal.tabs.find(matches)
      if (tab) return { projectId: project.id, terminalId: terminal.id, tabId: tab.id }
    }
  }
  return null
}

/**
 * The tab that already holds the conversation a custom agent is about to open. A session id is
 * unique, so it is looked up in every project; `--continue` and the like depend on the project.
 */
export function findOpenConversation(
  projects: readonly Project[],
  projectId: string,
  next: CustomTab,
): OpenConversation | null {
  const args = next.extraArgs ?? []
  if (!next.customLaunch || !namesFixedConversation(next.type, args)) return null
  const live = projects.filter((project) => !project.archived)
  const sessionId = typedSessionId(next.type, args)?.toLowerCase()
  if (sessionId) {
    return findTab(
      live,
      (tab) => tab.type === next.type && conversationOf(tab)?.toLowerCase() === sessionId,
    )
  }
  return findTab(
    live.filter((project) => project.id === projectId),
    (tab) => runsSameCommand(tab, next),
  )
}

/** Goes to the tab that already holds the conversation. False when there is none to go to. */
export function focusOpenConversation(projectId: string, next: CustomTab): boolean {
  const projects = useProjectsStore.getState()
  const found = findOpenConversation(projects.projects, projectId, next)
  if (!found) return false
  projects.setActiveProjectOnly(found.projectId)
  projects.focusWorkspaceTerminal(found.projectId, found.terminalId)
  projects.setActiveTab(found.projectId, found.terminalId, found.tabId)
  const ui = useUiStore.getState()
  ui.setActiveView('workspace')
  ui.setActiveTerminal(found.projectId, found.terminalId)
  ui.requestPaneFocus(found.terminalId)
  ui.requestPaneFlash(found.terminalId)
  return true
}
