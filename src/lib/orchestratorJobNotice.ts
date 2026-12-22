import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { getLocale, translate } from './i18n'
import {
  listenOrchestratorJobs,
  type OrchestratorJob,
  orchestratorJobs,
  type OrchestratorSnapshot,
} from './tauri/orchestrator'

const WOKEN_BY_WAIT = new Set(['claude', 'grok'])
const ENDED = new Set(['done', 'failed', 'cancelled', 'interrupted', 'released', 'attached'])
const NOTICE_STATUSES = new Set(['done', 'failed', 'cancelled', 'interrupted', 'blocked'])

export type JobNotice = {
  planner: string
  id: string
  status: OrchestratorJob['status']
}

/** Jobs that finished or blocked since the previous snapshot, for planners the wait command does not wake. */
export function jobNoticeChanges(
  previous: OrchestratorSnapshot | null,
  next: OrchestratorSnapshot,
): JobNotice[] {
  if (!previous) return []
  const before = new Map(previous.jobs.map((job) => [job.id, job.status]))
  const planners = new Map(next.planners.map((planner) => [planner.id, planner]))
  const changes: JobNotice[] = []
  for (const job of next.jobs) {
    if (!job.plannerId || !NOTICE_STATUSES.has(job.status)) continue
    const was = before.get(job.id)
    if (was === job.status || (was && ENDED.has(was))) continue
    const planner = planners.get(job.plannerId)
    if (!planner || WOKEN_BY_WAIT.has(planner.agent)) continue
    changes.push({
      planner: planner.label || planner.id,
      id: job.id,
      status: job.status,
    })
  }
  return changes
}

export function startOrchestratorJobNotice(): () => void {
  let cancelled = false
  let previous: OrchestratorSnapshot | null = null
  let unlisten: (() => void) | undefined

  const receive = (snapshot: OrchestratorSnapshot) => {
    if (cancelled) return
    if (!useProjectsStore.getState().preferences.enabledFeatures.orchestrator) {
      previous = snapshot
      return
    }
    const changes = jobNoticeChanges(previous, snapshot)
    previous = snapshot
    if (changes.length === 0) return
    const locale = getLocale()
    const body = changes
      .map((change) =>
        translate(locale, 'orchestrator.jobNotice.line', {
          planner: change.planner,
          id: change.id,
          status: translate(locale, `orchestrator.status.${change.status}`),
        }),
      )
      .join('\n')
    useUiStore.getState().pushToast({
      title: translate(locale, 'orchestrator.jobNotice.title'),
      body,
    })
  }

  void listenOrchestratorJobs(receive)
    .then((off) => {
      if (cancelled) off()
      else unlisten = off
    })
    .catch(() => {})

  void orchestratorJobs()
    .then((snapshot) => {
      if (!cancelled && previous === null) receive(snapshot)
    })
    .catch(() => {})

  return () => {
    cancelled = true
    unlisten?.()
  }
}
