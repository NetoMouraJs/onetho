import type { Project } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { useRevealTerminal } from './useRevealTerminal'

export function useOpenBoard() {
  const createOrchestratorPane = useProjectsStore((s) => s.createOrchestratorPane)
  const setActiveView = useUiStore((s) => s.setActiveView)
  const reveal = useRevealTerminal()
  return (project: Project) => {
    const existing = project.terminals.find((terminal) => terminal.kind === 'orchestrator')
    if (existing) {
      reveal(project.id, existing.id)
      return
    }
    createOrchestratorPane(project.id, project.defaultCwd ?? project.terminals[0]?.cwd ?? '')
    setActiveView('workspace')
  }
}
