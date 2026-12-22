import { useEffect } from 'react'

import { startOrchestratorJobNotice } from '../lib/orchestratorJobNotice'
import { useProjectsStore } from '../stores/projectsStore'

/** Toasts when a job ends or blocks for a planner that is not woken by worker-wait. */
export function useOrchestratorJobNotice(): void {
  const hydrated = useProjectsStore((state) => state.hydrated)
  const enabled = useProjectsStore((state) => state.preferences.enabledFeatures.orchestrator)

  useEffect(() => {
    if (!hydrated || !enabled) return
    return startOrchestratorJobNotice()
  }, [hydrated, enabled])
}
