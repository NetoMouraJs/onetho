import { useT } from '../../lib/i18n'
import { canSendJob, canSteerJob } from '../../lib/jobCapabilities'
import { findPlannerTerminal } from '../../lib/orchestratorRuns'
import {
  emitOrchestratorFocusPlanner,
  type OrchestratorActivityItem,
  type OrchestratorJob,
  orchestratorMessage,
} from '../../lib/tauri/orchestrator'
import type { Project } from '../../lib/types'
import { MAX_WORKER_PANES } from '../../lib/workersOnScreen'
import { useOrchestratorFeedStore } from '../../stores/orchestratorFeedStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { LIVE_STATUSES } from './jobStatuses'
import { useOpenBoard } from './useOpenBoard'
import { useRevealTerminal } from './useRevealTerminal'
import styles from './WorkerJobDetails.module.css'
import { WorkerSteps } from './WorkerSteps'

const RECENT_ACTIVITY = 5

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function currentJob(job: OrchestratorJob): OrchestratorJob {
  return (
    useOrchestratorFeedStore.getState().snapshot?.jobs.find((entry) => entry.id === job.id) ?? job
  )
}

function canMessageJob(job: OrchestratorJob): boolean {
  return !job.pendingApproval && job.status !== 'blocked' && canSendJob(job)
}

function leaveFocusMode() {
  const ui = useUiStore.getState()
  if (ui.focusedTerminalId) ui.setFocusedTerminal(null)
}

type WorkerJobDetailsProps = {
  job: OrchestratorJob
  project: Project
  items: readonly OrchestratorActivityItem[]
  draft: string
  onDraft: (text: string) => void
  sending: boolean
  failure: string
  onSending: (sending: boolean) => void
  onFailure: (reason: string) => void
  onSent: () => void
  onCloseList: () => void
}

export function WorkerJobDetails({
  job,
  project,
  items,
  draft,
  onDraft,
  sending,
  failure,
  onSending,
  onFailure,
  onSent,
  onCloseList,
}: WorkerJobDetailsProps) {
  const t = useT()
  const openBoard = useOpenBoard()
  const reveal = useRevealTerminal()
  const createWorkerPane = useProjectsStore((s) => s.createWorkerPane)
  const live = currentJob(job)
  const settled = !LIVE_STATUSES.has(live.status)
  const showMessage = canMessageJob(live)
  const text = draft.trim()
  const recent = items.slice(-RECENT_ACTIVITY)

  const send = async (steer: boolean) => {
    if (!text || sending) return
    const latest = currentJob(job)
    if (!canMessageJob(latest)) return
    const settledNow = !LIVE_STATUSES.has(latest.status)
    if (steer) {
      if (latest.status !== 'running' || !canSteerJob(latest)) return
    } else if (settled !== settledNow) {
      return
    }
    onSending(true)
    onFailure('')
    try {
      await orchestratorMessage(latest.id, text, steer)
      onSent()
    } catch (error) {
      onFailure(errorText(error) || t('terminalWorkers.messageFailed'))
    } finally {
      onSending(false)
    }
  }

  const openPane = () => {
    const latest = currentJob(job)
    const current = useProjectsStore.getState().projects.find((entry) => entry.id === project.id)
    if (!current) return
    const panes = current.terminals.filter((terminal) => terminal.kind === 'worker')
    const existing = panes.find((terminal) => terminal.workerJobId === latest.id)
    if (!existing && panes.length >= MAX_WORKER_PANES) {
      onFailure(t('terminalWorkers.paneLimit', { count: MAX_WORKER_PANES }))
      return
    }
    const planner = latest.plannerId
      ? findPlannerTerminal(useProjectsStore.getState().projects, latest.plannerId)
      : null
    const plannerTerminal = planner
      ? useProjectsStore
          .getState()
          .projects.find((entry) => entry.id === planner.projectId)
          ?.terminals.find((terminal) => terminal.id === planner.terminalId)
      : undefined
    const pane = createWorkerPane(project.id, latest.id, latest.cwd, {
      plannerTerminalId: plannerTerminal?.id,
      gridId: plannerTerminal?.gridId,
    })
    leaveFocusMode()
    reveal(project.id, pane.id)
    onCloseList()
  }

  const seeOnBoard = () => {
    const latest = currentJob(job)
    const current =
      useProjectsStore.getState().projects.find((entry) => entry.id === project.id) ?? project
    leaveFocusMode()
    openBoard(current)
    const board = useProjectsStore
      .getState()
      .projects.find((entry) => entry.id === project.id)
      ?.terminals.find((terminal) => terminal.kind === 'orchestrator')
    if (board && latest.plannerId) {
      useUiStore.getState().requestOrchestratorFocus(board.id, latest.plannerId)
      void emitOrchestratorFocusPlanner({
        boardTerminalId: board.id,
        plannerPtyId: latest.plannerId,
      }).catch(() => undefined)
    }
    onCloseList()
  }

  return (
    <div className={styles.details}>
      {live.steps?.length ? (
        <div className={styles.block}>
          <span className={styles.label}>{t('terminalWorkers.steps')}</span>
          <WorkerSteps steps={live.steps} />
        </div>
      ) : null}
      {recent.length > 0 ? (
        <div className={styles.block}>
          <span className={styles.label}>{t('terminalWorkers.recentActivity')}</span>
          {recent.map((item) => (
            <p key={item.id} className={styles.line}>
              {item.text}
            </p>
          ))}
        </div>
      ) : null}
      {settled && live.summary ? (
        <div className={styles.block}>
          <span className={styles.label}>{t('terminalWorkers.result')}</span>
          <p className={`${styles.line} ${styles.result}`}>{live.summary}</p>
        </div>
      ) : null}
      {showMessage ? (
        <div className={styles.block}>
          <textarea
            className={styles.message}
            value={draft}
            disabled={sending}
            placeholder={t('terminalWorkers.messagePlaceholder')}
            onChange={(event) => onDraft(event.target.value)}
          />
          {failure ? <span className={styles.failure}>{failure}</span> : null}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.action}
              disabled={sending || text.length === 0}
              onClick={() => void send(false)}
            >
              {settled ? t('terminalWorkers.sendAndResume') : t('terminalWorkers.send')}
            </button>
            {live.status === 'running' && canSteerJob(live) ? (
              <button
                type="button"
                className={styles.action}
                disabled={sending || text.length === 0}
                onClick={() => void send(true)}
              >
                {t('terminalWorkers.correctNow')}
              </button>
            ) : null}
          </div>
        </div>
      ) : failure ? (
        <span className={styles.failure}>{failure}</span>
      ) : null}
      <div className={styles.actions}>
        <button type="button" className={styles.action} onClick={openPane}>
          {t('terminalWorkers.openInPane')}
        </button>
        <button type="button" className={styles.action} onClick={seeOnBoard}>
          {t('terminalWorkers.seeOnBoard')}
        </button>
      </div>
    </div>
  )
}
