import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'

export function useRevealTerminal() {
  const openTerminalWorkspace = useProjectsStore((s) => s.openTerminalWorkspace)
  const setActiveTerminal = useUiStore((s) => s.setActiveTerminal)
  const requestPaneFocus = useUiStore((s) => s.requestPaneFocus)
  const setActiveView = useUiStore((s) => s.setActiveView)
  return (projectId: string, terminalId: string) => {
    openTerminalWorkspace(projectId, terminalId)
    setActiveTerminal(projectId, terminalId)
    requestPaneFocus(terminalId)
    setActiveView('workspace')
  }
}
