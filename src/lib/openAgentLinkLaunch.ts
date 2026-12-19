import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { getLocale, translate } from './i18n'
import { openAgentLinkTerminalSetup } from './tauri/orchestrator'

export async function openAgentLinkTerminalArgs(
  agent: string | null | undefined,
  cwd: string | null | undefined,
): Promise<string[]> {
  if (!cwd || (agent !== 'codex' && agent !== 'grok')) return []
  const enabled = useProjectsStore.getState().preferences.enabledFeatures.openAgentLink
  // Grok needs a preparation call when disabled to clear the managed project entry.
  if (!enabled && agent === 'codex') return []
  try {
    return await openAgentLinkTerminalSetup(agent, cwd, enabled)
  } catch {
    const locale = getLocale()
    useUiStore.getState().pushToast({
      title: translate(locale, 'features.openAgentLink.title'),
      body: translate(locale, 'features.openAgentLink.launchFailed'),
    })
    return []
  }
}
