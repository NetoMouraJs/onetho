import { groupAgentJobs, STATUS_ORDER } from './agentsPanelGroups'
import { isExternalPlanner } from './externalPlannerProject'
import { LANE_OF } from './orchestratorRuns'
import type { OrchestratorJob, OrchestratorPlanner } from './tauri/orchestrator'
import type { Project, Terminal } from './types'

export const WORKERS_LIST_MAX_WIDTH = 420
export const WORKERS_LIST_MARGIN = 12
export const WORKERS_LIST_GAP = 7
export const WORKERS_LIST_Z_INDEX = 120
export const WORKERS_BAR_COMPACT_WIDTH = 340
export const WORKERS_LIST_SHORTCUT = 'Ctrl+Shift+O'

const visibleWorkersButtons = new Set<string>()

export function setWorkersButtonVisible(terminalId: string, visible: boolean) {
  if (visible) visibleWorkersButtons.add(terminalId)
  else visibleWorkersButtons.delete(terminalId)
}

export function workersButtonVisible(terminalId: string): boolean {
  return visibleWorkersButtons.has(terminalId)
}

const UNFINISHED_STATUSES: ReadonlySet<OrchestratorJob['status']> = new Set([
  'queued',
  'running',
  'blocked',
])

export type WorkersView = 'terminal' | 'project'

export type WorkersButtonState =
  | { kind: 'hidden' }
  | {
      kind: 'terminal' | 'project'
      unfinished: number
      waiting: number
      openView: WorkersView
    }

type ResolveExternalProject = (
  planner: OrchestratorPlanner | undefined,
  cwd: string,
) => Project | null | undefined

export function listableJobs(jobs: readonly OrchestratorJob[]): OrchestratorJob[] {
  return jobs.filter((job) => !job.supersededBy && !job.native)
}

export function terminalPlannerIds(terminal: Terminal): ReadonlySet<string> {
  return new Set(terminal.tabs.flatMap((tab) => (tab.ptyId ? [tab.ptyId] : [])))
}

export function jobsForTerminal(
  jobs: readonly OrchestratorJob[],
  terminal: Terminal,
): OrchestratorJob[] {
  const plannerIds = terminalPlannerIds(terminal)
  return listableJobs(jobs).filter((job) => job.plannerId !== null && plannerIds.has(job.plannerId))
}

function groupedJobs(
  jobs: readonly OrchestratorJob[],
  projects: readonly Project[],
  planners: readonly OrchestratorPlanner[],
  resolveExternalProject?: ResolveExternalProject,
) {
  return groupAgentJobs(listableJobs(jobs), projects, planners, null, resolveExternalProject)
}

function flattenGroup(group: {
  planners: { active: OrchestratorJob[]; finished: OrchestratorJob[] }[]
}) {
  return group.planners.flatMap((planner) => [...planner.active, ...planner.finished])
}

export function jobsForProject(
  jobs: readonly OrchestratorJob[],
  project: Project,
  projects: readonly Project[],
  planners: readonly OrchestratorPlanner[],
  resolveExternalProject?: ResolveExternalProject,
): OrchestratorJob[] {
  const group = groupedJobs(jobs, projects, planners, resolveExternalProject).find(
    (entry) => entry.project?.id === project.id,
  )
  return group ? flattenGroup(group) : []
}

export function jobsWithoutProject(
  jobs: readonly OrchestratorJob[],
  projects: readonly Project[],
  planners: readonly OrchestratorPlanner[],
  resolveExternalProject?: ResolveExternalProject,
): OrchestratorJob[] {
  const group = groupedJobs(jobs, projects, planners, resolveExternalProject).find(
    (entry) => entry.project === null,
  )
  return group ? flattenGroup(group) : []
}

export function unfinishedCount(jobs: readonly OrchestratorJob[]): number {
  return jobs.filter((job) => UNFINISHED_STATUSES.has(job.status)).length
}

export function waitingCount(jobs: readonly OrchestratorJob[]): number {
  return jobs.filter((job) => job.status === 'blocked').length
}

export function isFinishedWorker(job: OrchestratorJob): boolean {
  return LANE_OF[job.status] === 'finished'
}

export function sortWorkers(jobs: readonly OrchestratorJob[]): OrchestratorJob[] {
  return [...jobs].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
}

export function workersButtonState(input: {
  jobs: readonly OrchestratorJob[]
  project: Project
  terminal: Terminal
  projects: readonly Project[]
  planners: readonly OrchestratorPlanner[]
  resolveExternalProject?: ResolveExternalProject
  orchestratorEnabled: boolean
  preview: boolean
}): WorkersButtonState {
  if (!input.orchestratorEnabled || input.preview) return { kind: 'hidden' }
  const projectJobs = jobsForProject(
    input.jobs,
    input.project,
    input.projects,
    input.planners,
    input.resolveExternalProject,
  )
  if (projectJobs.length === 0) return { kind: 'hidden' }

  const terminalJobs = jobsForTerminal(input.jobs, input.terminal)
  const terminalWaiting = waitingCount(terminalJobs)
  const outsideWaiting = waitingCount(projectJobs.filter((job) => isExternalPlanner(job.plannerId)))
  const waiting = terminalWaiting + outsideWaiting
  const openView: WorkersView =
    terminalJobs.length === 0 || (outsideWaiting > 0 && terminalWaiting === 0)
      ? 'project'
      : 'terminal'
  if (terminalJobs.length === 0) {
    return { kind: 'project', unfinished: 0, waiting, openView }
  }
  return {
    kind: 'terminal',
    unfinished: unfinishedCount(terminalJobs),
    waiting,
    openView,
  }
}
