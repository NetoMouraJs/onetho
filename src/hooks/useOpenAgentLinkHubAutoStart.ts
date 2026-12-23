import { useEffect, useRef } from 'react'

import { openAgentLinkHubStart, openAgentLinkHubStatus } from '../lib/tauri/orchestrator'
import { useProjectsStore } from '../stores/projectsStore'

/** Starts the configured Hub once per launch when the feature, the preference and canStart allow it. */
export function useOpenAgentLinkHubAutoStart(hydrated: boolean): void {
  const attemptedRef = useRef(false)

  useEffect(() => {
    if (!hydrated || attemptedRef.current) return
    const preferences = useProjectsStore.getState().preferences
    if (!preferences.enabledFeatures.openAgentLink || !preferences.openAgentLinkHubAutoStart) return
    attemptedRef.current = true

    void openAgentLinkHubStatus()
      .then((status) => {
        if (!status.canStart) return
        return openAgentLinkHubStart()
      })
      .catch(() => undefined)
  }, [hydrated])
}
