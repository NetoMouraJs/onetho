import { Bot, ChevronRight, Eraser } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { useSidebarChatTitle } from '../../hooks/useSidebarChatTitle'
import { type AgentsPlannerGroup, groupAgentJobs } from '../../lib/agentsPanelGroups'
import { isExternalPlanner, useExternalProjectView } from '../../lib/externalPlannerProject'
import { useT } from '../../lib/i18n'
import { suspendKeybindings } from '../../lib/keybindingSuspension'
import {
  orchestratorClearFinished,
  type OrchestratorJob,
  type OrchestratorPlanner,
} from '../../lib/tauri/orchestrator'
import { sidebarTerminalDisplayName } from '../../lib/terminalFactory'
import {
  isFinishedWorker,
  jobsForProject,
  jobsForTerminal,
  jobsWithoutProject,
  listableJobs,
  sortWorkers,
  terminalPlannerIds,
  WORKERS_LIST_GAP,
  WORKERS_LIST_MARGIN,
  WORKERS_LIST_MAX_WIDTH,
  WORKERS_LIST_Z_INDEX,
  workersButtonState,
  type WorkersView,
} from '../../lib/terminalWorkers'
import type { Project, Terminal, Theme } from '../../lib/types'
import {
  retainOrchestratorFeed,
  useOrchestratorFeedStore,
} from '../../stores/orchestratorFeedStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentJobRow } from '../WorkerList/AgentJobRow'
import { LIVE_STATUSES } from '../WorkerList/jobStatuses'
import styles from './WorkersButton.module.css'

const EMPTY_JOBS: OrchestratorJob[] = []
const EMPTY_PLANNERS: OrchestratorPlanner[] = []

type WorkersButtonProps = {
  projectId: string
  terminal: Terminal
  preview?: boolean
}

export function WorkersButton({ projectId, terminal, preview = false }: WorkersButtonProps) {
  const t = useT()
  const snapshot = useOrchestratorFeedStore((s) => s.snapshot)
  const projects = useProjectsStore((s) => s.projects)
  const project = projects.find((entry) => entry.id === projectId) ?? null
  const orchestratorEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.orchestrator)
  const theme = useProjectsStore((s) => s.preferences.uiTheme)
  const resolveExternalProject = useExternalProjectView(projects, snapshot?.planners)
  const jobs = snapshot?.jobs ?? EMPTY_JOBS
  const planners = snapshot?.planners ?? EMPTY_PLANNERS
  const state = project
    ? workersButtonState({
        jobs,
        project,
        terminal,
        projects,
        planners,
        resolveExternalProject,
        orchestratorEnabled,
        preview,
      })
    : { kind: 'hidden' as const }

  const [open, setOpen] = useState(false)
  const [view, setView] = useState<WorkersView>('terminal')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const hidden = state.kind === 'hidden' || !project

  useEffect(() => retainOrchestratorFeed(), [])

  useEffect(() => {
    if (hidden) setOpen(false)
  }, [hidden])

  if (state.kind === 'hidden' || !project) return null

  const label =
    state.waiting > 0
      ? t('terminalWorkers.waiting', { count: state.waiting })
      : state.unfinished > 0
        ? t('terminalWorkers.unfinished', { count: state.unfinished })
        : t('terminalWorkers.label')

  const openList = () => {
    setView(state.openView)
    setOpen((value) => !value)
  }

  return (
    <div ref={rootRef} className={styles.root}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${state.waiting > 0 ? styles.waiting : ''} ${state.kind === 'project' ? styles.discreet : ''}`}
        data-waiting={state.waiting > 0 ? 'true' : undefined}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={openList}
      >
        <Bot size={12} />
        {state.unfinished > 0 ? <span className={styles.count}>{state.unfinished}</span> : null}
        {state.unfinished > 0 ? <span className={styles.compactDot} aria-hidden /> : null}
        {state.waiting > 0 ? <span className={styles.dot} aria-hidden /> : null}
      </button>
      {open ? (
        <WorkersList
          project={project}
          terminal={terminal}
          jobs={jobs}
          projects={projects}
          planners={planners}
          resolveExternalProject={resolveExternalProject}
          theme={theme}
          waiting={state.waiting}
          view={view}
          onView={setView}
          drafts={drafts}
          onDraft={(questionId, text) =>
            setDrafts((current) => ({ ...current, [questionId]: text }))
          }
          rootRef={rootRef}
          triggerRef={triggerRef}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

function WorkersList({
  project,
  terminal,
  jobs,
  projects,
  planners,
  resolveExternalProject,
  theme,
  waiting,
  view,
  onView,
  drafts,
  onDraft,
  rootRef,
  triggerRef,
  onClose,
}: {
  project: Project
  terminal: Terminal
  jobs: OrchestratorJob[]
  projects: Project[]
  planners: OrchestratorPlanner[]
  resolveExternalProject: ReturnType<typeof useExternalProjectView>
  theme: Theme
  waiting: number
  view: WorkersView
  onView: (view: WorkersView) => void
  drafts: Record<string, string>
  onDraft: (questionId: string, text: string) => void
  rootRef: RefObject<HTMLDivElement | null>
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const t = useT()
  const [position, setPosition] = useState({ left: 0, top: 0 })
  const [clearing, setClearing] = useState(false)
  const popoverRef = useRef<HTMLElement>(null)
  const pushToast = useUiStore((s) => s.pushToast)
  const agentsPanelEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.agentsPanel)

  const terminalJobs = useMemo(() => sortWorkers(jobsForTerminal(jobs, terminal)), [jobs, terminal])
  const projectJobs = useMemo(
    () => jobsForProject(jobs, project, projects, planners, resolveExternalProject),
    [jobs, project, projects, planners, resolveExternalProject],
  )
  const outsideCount = jobsWithoutProject(jobs, projects, planners, resolveExternalProject).length
  const projectGroups = useMemo(
    () =>
      groupAgentJobs(
        listableJobs(jobs).filter((job) => projectJobs.some((entry) => entry.id === job.id)),
        projects,
        planners,
        project.id,
        resolveExternalProject,
      ).filter((group) => group.project?.id === project.id),
    [jobs, project, projectJobs, projects, planners, resolveExternalProject],
  )

  useEffect(() => suspendKeybindings(), [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      onClose()
      useUiStore.getState().requestPaneFocus(terminal.id)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, terminal.id])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('[role="menu"]')) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [onClose, rootRef])

  useLayoutEffect(() => {
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const popoverWidth = Math.min(
        WORKERS_LIST_MAX_WIDTH,
        window.innerWidth - WORKERS_LIST_MARGIN * 2,
      )
      const popoverHeight = popoverRef.current?.getBoundingClientRect().height ?? 0
      const below = rect.bottom + WORKERS_LIST_GAP
      const above = rect.top - WORKERS_LIST_GAP - popoverHeight
      const fitsBelow = below + popoverHeight <= window.innerHeight - WORKERS_LIST_MARGIN
      setPosition({
        left: Math.max(
          WORKERS_LIST_MARGIN,
          Math.min(
            rect.right - popoverWidth,
            window.innerWidth - popoverWidth - WORKERS_LIST_MARGIN,
          ),
        ),
        top: Math.max(
          WORKERS_LIST_MARGIN,
          Math.min(
            fitsBelow ? below : above,
            window.innerHeight - popoverHeight - WORKERS_LIST_MARGIN,
          ),
        ),
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    const popover = popoverRef.current
    const observer =
      popover && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : null
    if (popover && observer) observer.observe(popover)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      observer?.disconnect()
    }
  }, [triggerRef, view])

  const clearFinished = async () => {
    setClearing(true)
    try {
      const removed: string[] = []
      for (const plannerId of terminalPlannerIds(terminal)) {
        const result = await orchestratorClearFinished(plannerId)
        removed.push(...result.removed)
      }
      pushToast({
        title:
          removed.length > 0
            ? t('agentsPanel.cleared', { count: removed.length })
            : t('agentsPanel.nothingToClear'),
        body: '',
      })
    } catch {
      pushToast({ title: t('agentsPanel.clearFailed'), body: '' })
    } finally {
      setClearing(false)
    }
  }

  const openOutside = () => {
    const projectsState = useProjectsStore.getState()
    if (!projectsState.preferences.rightSidebarVisible) {
      projectsState.setPreferences({ rightSidebarVisible: true })
    }
    useUiStore.getState().requestAgentsShowAll()
    onClose()
  }

  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation()
  const canClear = terminalJobs.some((job) => !LIVE_STATUSES.has(job.status))

  return createPortal(
    <section
      ref={popoverRef}
      className={styles.popover}
      style={{
        left: position.left,
        top: position.top,
        zIndex: WORKERS_LIST_Z_INDEX,
      }}
      role="dialog"
      aria-label={t('terminalWorkers.label')}
      onClick={stop}
      onDoubleClick={stop}
    >
      <header className={styles.header}>
        <span>{t('terminalWorkers.label')}</span>
        {waiting > 0 ? (
          <span className={styles.waitingText}>{t('agentsPanel.waiting', { count: waiting })}</span>
        ) : null}
      </header>
      <div className={styles.views} role="group" aria-label={t('terminalWorkers.views')}>
        <button
          type="button"
          className={styles.view}
          aria-pressed={view === 'terminal'}
          onClick={() => onView('terminal')}
        >
          {t('terminalWorkers.thisTerminal', { count: terminalJobs.length })}
        </button>
        <button
          type="button"
          className={styles.view}
          aria-pressed={view === 'project'}
          onClick={() => onView('project')}
        >
          {t('terminalWorkers.thisProject', { count: projectJobs.length })}
        </button>
        {view === 'terminal' ? (
          <button
            type="button"
            className={styles.clear}
            onClick={() => void clearFinished()}
            disabled={clearing || !canClear}
            title={t('agentsPanel.clearHistory')}
            aria-label={t('agentsPanel.clearHistory')}
          >
            <Eraser size={13} />
          </button>
        ) : null}
      </div>
      <div className={styles.list}>
        {view === 'terminal' ? (
          <JobStack jobs={terminalJobs} theme={theme} drafts={drafts} onDraft={onDraft} />
        ) : (
          <>
            {projectGroups.map((group) =>
              group.planners.map((planner) => (
                <PlannerGroup
                  key={planner.key}
                  planner={planner}
                  theme={theme}
                  drafts={drafts}
                  onDraft={onDraft}
                />
              )),
            )}
            {outsideCount > 0 ? (
              agentsPanelEnabled ? (
                <button type="button" className={styles.outside} onClick={openOutside}>
                  {t('terminalWorkers.outsideProjects', { count: outsideCount })}
                </button>
              ) : (
                <span className={styles.outsidePlain}>
                  {t('terminalWorkers.outsideProjects', { count: outsideCount })}
                </span>
              )
            ) : null}
          </>
        )}
      </div>
    </section>,
    document.body,
  )
}

function PlannerGroup({
  planner,
  theme,
  drafts,
  onDraft,
}: {
  planner: AgentsPlannerGroup
  theme: Theme
  drafts: Record<string, string>
  onDraft: (questionId: string, text: string) => void
}) {
  const t = useT()
  const activeTab =
    planner.terminal?.tabs.find((tab) => tab.id === planner.terminal?.activeTabId) ??
    planner.terminal?.tabs[0]
  const chatTitle = useSidebarChatTitle(activeTab)
  const name = planner.terminal
    ? sidebarTerminalDisplayName(planner.terminal, chatTitle)
    : (planner.label ??
      (isExternalPlanner(planner.plannerId)
        ? planner.plannerId
        : planner.plannerId
          ? t('agentsPanel.plannerClosed')
          : t('agentsPanel.noPlanner')))
  return (
    <div className={styles.planner}>
      <div className={styles.plannerName}>
        {name}
        {isExternalPlanner(planner.plannerId) ? ` · ${t('orchestrator.externalPlanner')}` : ''}
      </div>
      <JobStack
        jobs={[...planner.active, ...planner.finished]}
        theme={theme}
        drafts={drafts}
        onDraft={onDraft}
      />
    </div>
  )
}

function JobStack({
  jobs,
  theme,
  drafts,
  onDraft,
}: {
  jobs: OrchestratorJob[]
  theme: Theme
  drafts: Record<string, string>
  onDraft: (questionId: string, text: string) => void
}) {
  const t = useT()
  const [showFinished, setShowFinished] = useState(false)
  const active = jobs.filter((job) => !isFinishedWorker(job))
  const finished = jobs.filter((job) => isFinishedWorker(job))
  const row = (job: OrchestratorJob) => {
    const questionId =
      job.pendingApproval?.kind === 'question' ? job.pendingApproval.questionId : null
    return (
      <AgentJobRow
        key={job.id}
        job={job}
        theme={theme}
        onOpenBoard={null}
        boardOnDoubleClick={false}
        replyDraft={questionId ? (drafts[questionId] ?? '') : undefined}
        onReplyDraftChange={questionId ? (text) => onDraft(questionId, text) : undefined}
      />
    )
  }
  return (
    <>
      {active.map(row)}
      {finished.length > 0 ? (
        <button
          type="button"
          className={styles.finishedToggle}
          onClick={() => setShowFinished((value) => !value)}
          aria-expanded={showFinished}
        >
          <ChevronRight size={11} />
          {t('agentsPanel.finished', { count: finished.length })}
        </button>
      ) : null}
      {showFinished ? finished.map(row) : null}
    </>
  )
}
