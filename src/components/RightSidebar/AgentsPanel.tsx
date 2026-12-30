import { Bot, ChevronRight, Eraser, FolderX, Maximize2, Settings2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { useFocusedPlannerPtyId } from '../../hooks/useAgentsSidebarAutoOpen'
import { useSidebarChatTitle } from '../../hooks/useSidebarChatTitle'
import {
  type AgentsPlannerGroup,
  type AgentsProjectGroup,
  groupAgentJobs,
  sumJobCost,
} from '../../lib/agentsPanelGroups'
import { fmtUsd } from '../../lib/costFormat'
import { isExternalPlanner, useExternalProjectView } from '../../lib/externalPlannerProject'
import { useT } from '../../lib/i18n'
import { nativeSubagentJobs } from '../../lib/orchestratorSubagents'
import { orchestratorClearFinished } from '../../lib/tauri/orchestrator'
import { sidebarTerminalDisplayName } from '../../lib/terminalFactory'
import type { Project, Theme } from '../../lib/types'
import { useAgentCanvasStore } from '../../stores/agentCanvasStore'
import { useNodeCostPolling, useNodeCostStore } from '../../stores/nodeCostStore'
import {
  retainOrchestratorFeed,
  useOrchestratorFeedStore,
} from '../../stores/orchestratorFeedStore'
import { selectActiveProject, useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentGlyph } from '../OrchestratorPane/nodeFormat'
import { Monogram } from '../ProjectSidebar/normalSidebarPrimitives'
import { AgentJobRow } from '../WorkerList/AgentJobRow'
import { LIVE_STATUSES } from '../WorkerList/jobStatuses'
import { useOpenBoard } from '../WorkerList/useOpenBoard'
import { useRevealTerminal } from '../WorkerList/useRevealTerminal'
import styles from './AgentsPanel.module.css'
import { AgentsSettingsModal } from './AgentsSettingsModal'

export function AgentsPanel() {
  const t = useT()
  const snapshot = useOrchestratorFeedStore((s) => s.snapshot)
  const plannerPtyId = useFocusedPlannerPtyId()
  const [showAll, setShowAll] = useState(false)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const subagentNodes = useAgentCanvasStore((s) => s.nodes)
  const nodeCosts = useNodeCostStore((s) => s.byNodeId)
  const projects = useProjectsStore((s) => s.projects)
  const activeProject = useProjectsStore(selectActiveProject)
  const theme = useProjectsStore((s) => s.preferences.uiTheme)
  const openBoard = useOpenBoard()
  const pushToast = useUiStore((s) => s.pushToast)
  const agentsShowAllNonce = useUiStore((s) => s.agentsShowAllNonce)
  const consumeAgentsShowAll = useUiStore((s) => s.consumeAgentsShowAll)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [clearing, setClearing] = useState(false)

  useEffect(() => retainOrchestratorFeed(), [])

  useEffect(() => setShowAll(false), [plannerPtyId])

  useEffect(() => {
    if (agentsShowAllNonce === 0) return
    setShowAll(true)
    consumeAgentsShowAll()
  }, [agentsShowAllNonce, consumeAgentsShowAll])

  useNodeCostPolling(subagentNodes)

  const scoped = plannerPtyId !== null && !showAll

  const jobs = useMemo(() => {
    const native = nativeSubagentJobs(subagentNodes, nodeCosts)
    const all = native.length > 0 ? [...(snapshot?.jobs ?? []), ...native] : (snapshot?.jobs ?? [])
    const visible = all.filter((job) => !job.supersededBy)
    return scoped ? visible.filter((job) => job.plannerId === plannerPtyId) : visible
  }, [snapshot, subagentNodes, nodeCosts, plannerPtyId, scoped])

  const resolveExternalProject = useExternalProjectView(projects, snapshot?.planners)
  const groups = useMemo(
    () =>
      groupAgentJobs(
        jobs,
        projects,
        snapshot?.planners ?? [],
        activeProject?.id ?? null,
        resolveExternalProject,
      ),
    [jobs, projects, snapshot?.planners, activeProject?.id, resolveExternalProject],
  )

  const runningCount = jobs.filter((job) => job.status === 'running').length
  const waitingCount = jobs.filter((job) => job.status === 'blocked').length
  const queuedCount = jobs.filter((job) => job.status === 'queued').length
  const totalCost = sumJobCost(jobs)
  const finishedCount = jobs.filter((job) => !job.native && !LIVE_STATUSES.has(job.status)).length

  const clearHistory = async () => {
    setClearing(true)
    try {
      const { removed } = await orchestratorClearFinished(scoped ? plannerPtyId : null)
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

  const toggleProject = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <section className={styles.panel} aria-label={t('agentsPanel.title')}>
      <header className={styles.header}>
        <Bot size={15} />
        <span className={styles.headerTitle}>{t('agentsPanel.title')}</span>
        <span className={styles.headerSpacer} />
        {plannerPtyId ? (
          <div className={styles.scopeSwitch} role="group" aria-label={t('agentsPanel.scopeLabel')}>
            <button
              type="button"
              className={styles.scopeOption}
              aria-pressed={!showAll}
              onClick={() => setShowAll(false)}
            >
              {t('agentsPanel.scopeFocused')}
            </button>
            <button
              type="button"
              className={styles.scopeOption}
              aria-pressed={showAll}
              onClick={() => setShowAll(true)}
            >
              {t('agentsPanel.scopeAll')}
            </button>
          </div>
        ) : null}
        <button
          type="button"
          className={styles.iconAction}
          onClick={() => void clearHistory()}
          disabled={clearing || finishedCount === 0}
          title={t('agentsPanel.clearHistory')}
          aria-label={t('agentsPanel.clearHistory')}
        >
          <Eraser size={13} />
        </button>
        <button
          type="button"
          className={styles.iconAction}
          onClick={() => setSettingsOpen(true)}
          title={t('agentsPanel.settings')}
          aria-label={t('agentsPanel.settings')}
        >
          <Settings2 size={13} />
        </button>
        <button
          type="button"
          className={styles.iconAction}
          onClick={() => activeProject && openBoard(activeProject)}
          disabled={!activeProject}
          title={t('agentsPanel.expand')}
          aria-label={t('agentsPanel.expand')}
        >
          <Maximize2 size={13} />
        </button>
      </header>
      <AgentsSettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {jobs.length > 0 ? (
        <div className={styles.summary}>
          {waitingCount > 0 ? (
            <span className={styles.summaryWaiting}>
              {t('agentsPanel.waiting', { count: waitingCount })}
            </span>
          ) : null}
          {runningCount > 0 ? (
            <span className={styles.summaryRunning}>
              {t('orchestrator.running', { count: runningCount })}
            </span>
          ) : null}
          {queuedCount > 0 ? <span>{t('orchestrator.queued', { count: queuedCount })}</span> : null}
          {waitingCount + runningCount + queuedCount === 0 ? (
            <span>{t('agentsPanel.allSettled')}</span>
          ) : null}
          {totalCost !== null ? (
            <span className={styles.summaryCost} title={t('orchestrator.costTitle')}>
              {fmtUsd(totalCost)}
            </span>
          ) : null}
        </div>
      ) : null}

      {jobs.length === 0 ? (
        <div className={styles.empty}>
          <Bot size={20} />
          <strong>{t('agentsPanel.emptyTitle')}</strong>
          <span>{t('agentsPanel.emptyBody')}</span>
        </div>
      ) : (
        <div className={styles.list}>
          {groups.map((group) => (
            <ProjectSection
              key={group.key}
              group={group}
              theme={theme}
              collapsed={collapsed.has(group.key)}
              onToggle={() => toggleProject(group.key)}
              onOpenBoard={openBoard}
            />
          ))}
        </div>
      )}
    </section>
  )
}

type ProjectSectionProps = {
  group: AgentsProjectGroup
  theme: Theme
  collapsed: boolean
  onToggle: () => void
  onOpenBoard: (project: Project) => void
}

function ProjectSection({ group, theme, collapsed, onToggle, onOpenBoard }: ProjectSectionProps) {
  const t = useT()
  const { project } = group
  const name = project?.name ?? t('agentsPanel.noProject')

  return (
    <section className={styles.project} aria-label={name}>
      <div className={styles.projectHeader}>
        <button
          type="button"
          className={styles.projectToggle}
          onClick={onToggle}
          aria-expanded={!collapsed}
        >
          <ChevronRight size={12} className={styles.chevron} data-open={!collapsed} />
          {project ? (
            <Monogram
              name={project.name}
              iconUrl={project.iconUrl}
              color={project.color}
              size={16}
            />
          ) : (
            <span className={styles.noProjectIcon} aria-hidden>
              <FolderX size={12} />
            </span>
          )}
          <span className={styles.projectName}>{name}</span>
          {group.waiting > 0 ? (
            <span
              className={styles.projectWaiting}
              title={t('agentsPanel.waiting', { count: group.waiting })}
            >
              {group.waiting}
            </span>
          ) : null}
          {group.running > 0 ? (
            <span
              className={styles.projectRunning}
              title={t('orchestrator.running', { count: group.running })}
            >
              <span className={styles.runningDot} aria-hidden />
              {group.running}
            </span>
          ) : null}
          {group.costUsd !== null ? (
            <span className={styles.projectCost} title={t('orchestrator.costTitle')}>
              {fmtUsd(group.costUsd)}
            </span>
          ) : null}
        </button>
        {project ? (
          <button
            type="button"
            className={styles.iconAction}
            onClick={() => onOpenBoard(project)}
            title={t('agentsPanel.openBoard')}
            aria-label={t('agentsPanel.openBoard')}
          >
            <Maximize2 size={12} />
          </button>
        ) : null}
      </div>
      {collapsed ? null : (
        <div className={styles.projectBody}>
          {group.planners.map((planner) => (
            <PlannerBlock
              key={planner.key}
              planner={planner}
              projectId={project?.id ?? null}
              theme={theme}
              onOpenBoard={project ? () => onOpenBoard(project) : null}
            />
          ))}
        </div>
      )}
    </section>
  )
}

type PlannerBlockProps = {
  planner: AgentsPlannerGroup
  projectId: string | null
  theme: Theme
  onOpenBoard: (() => void) | null
}

function PlannerBlock({ planner, projectId, theme, onOpenBoard }: PlannerBlockProps) {
  const t = useT()
  const reveal = useRevealTerminal()
  const [showFinished, setShowFinished] = useState(false)
  const { terminal } = planner
  const activeTab =
    terminal?.tabs.find((tab) => tab.id === terminal.activeTabId) ?? terminal?.tabs[0]
  const chatTitle = useSidebarChatTitle(activeTab)
  const external = isExternalPlanner(planner.plannerId)
  const name = terminal
    ? sidebarTerminalDisplayName(terminal, chatTitle)
    : (planner.label ??
      (external
        ? planner.plannerId
        : planner.plannerId
          ? t('agentsPanel.plannerClosed')
          : t('agentsPanel.noPlanner')))
  const canReveal = terminal !== null && projectId !== null
  const total = planner.active.length + planner.finished.length

  return (
    <div className={styles.planner}>
      <button
        type="button"
        className={styles.plannerHeader}
        disabled={!canReveal}
        onClick={() => canReveal && reveal(projectId, terminal.id)}
        title={
          canReveal
            ? t('orchestrator.plannerNodeTitle')
            : external
              ? t('orchestrator.externalPlanner')
              : planner.plannerId
                ? t('orchestrator.plannerGone')
                : undefined
        }
      >
        <AgentGlyph agent={planner.agent} theme={theme} size={13} className={styles.glyph} />
        <span className={styles.plannerName}>
          {name}
          {external && ' · ' + t('orchestrator.externalPlanner')}
        </span>
        <span className={styles.plannerCount}>{total}</span>
      </button>
      <div className={styles.plannerJobs}>
        {planner.active.map((job) => (
          <AgentJobRow key={job.id} job={job} theme={theme} onOpenBoard={onOpenBoard} />
        ))}
        {planner.finished.length > 0 ? (
          <button
            type="button"
            className={styles.finishedToggle}
            onClick={() => setShowFinished((value) => !value)}
            aria-expanded={showFinished}
          >
            <ChevronRight size={11} className={styles.chevron} data-open={showFinished} />
            {t('agentsPanel.finished', { count: planner.finished.length })}
          </button>
        ) : null}
        {showFinished
          ? planner.finished.map((job) => (
              <AgentJobRow key={job.id} job={job} theme={theme} onOpenBoard={onOpenBoard} />
            ))
          : null}
      </div>
    </div>
  )
}
