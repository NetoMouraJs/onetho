import { describe, expect, it } from 'vitest'

import { STATUS_ORDER } from './agentsPanelGroups'
import { en } from './i18n/messages/en'
import { ptBR } from './i18n/messages/pt-BR'
import { zhCN } from './i18n/messages/zh-CN'
import type { OrchestratorJob, OrchestratorPlanner } from './tauri/orchestrator'
import {
  jobsForProject,
  jobsForTerminal,
  jobsWithoutProject,
  listableJobs,
  sortWorkers,
  workersButtonState,
} from './terminalWorkers'
import type { Project, Terminal } from './types'

function terminal(id: string, ptyIds: string[]): Terminal {
  return {
    id,
    name: id,
    cwd: 'C:\\repo',
    tabs: ptyIds.map((ptyId, index) => ({
      id: `${id}-tab-${index}`,
      type: 'claude',
      name: id,
      cwd: 'C:\\repo',
      ptyId,
    })),
    activeTabId: `${id}-tab-0`,
    disabled: false,
    laneVisible: true,
    lastUsedAt: 0,
  } as Terminal
}

function project(id: string, terminals: Terminal[]): Project {
  return {
    id,
    name: id,
    groupId: null,
    defaultCwd: 'C:\\repo',
    terminals,
    layoutMode: 'auto',
    collapsed: false,
    createdAt: 0,
  } as Project
}

function job(partial: Partial<OrchestratorJob>): OrchestratorJob {
  return {
    id: 'job',
    plannerId: null,
    agent: 'codex',
    runId: 'run',
    runLabel: null,
    rules: null,
    spec: 'task',
    cwd: 'C:\\repo',
    status: 'running',
    threadId: null,
    outcome: null,
    seconds: null,
    plan: [],
    tokens: null,
    costUsd: null,
    quota: null,
    routing: null,
    worktree: null,
    role: null,
    model: null,
    effort: null,
    readOnly: false,
    pendingApproval: null,
    hasDiff: false,
    summary: '',
    ...partial,
  }
}

const planner = (id: string, cwd: string): OrchestratorPlanner => ({
  id,
  label: id,
  agent: 'claude',
  cwd,
})

describe('listableJobs', () => {
  it('drops superseded workers and native subagents', () => {
    const kept = job({ id: 'kept', plannerId: 'pty-a' })
    expect(
      listableJobs([
        kept,
        job({ id: 'old', supersededBy: 'kept' }),
        job({ id: 'native', native: true }),
      ]),
    ).toEqual([kept])
  })
})

describe('jobsForTerminal', () => {
  it('includes workers from every tab of the terminal', () => {
    const pane = terminal('term', ['pty-a', 'pty-b'])
    const jobs = [
      job({ id: 'a', plannerId: 'pty-a' }),
      job({ id: 'b', plannerId: 'pty-b', status: 'blocked' }),
      job({ id: 'other', plannerId: 'pty-other' }),
    ]
    expect(jobsForTerminal(jobs, pane).map((entry) => entry.id)).toEqual(['a', 'b'])
  })
})

describe('jobsForProject', () => {
  it('keeps this project, including outside sessions, and leaves other terminals of the project in', () => {
    const mine = terminal('mine', ['pty-mine'])
    const sibling = terminal('sib', ['pty-sib'])
    const app = project('app', [mine, sibling])
    const other = project('other', [terminal('away', ['pty-away'])])
    other.defaultCwd = 'C:\\other'
    const jobs = [
      job({ id: 'mine', plannerId: 'pty-mine' }),
      job({ id: 'sib', plannerId: 'pty-sib' }),
      job({ id: 'away', plannerId: 'pty-away', cwd: 'C:\\other' }),
      job({ id: 'ext', plannerId: 'session-one', cwd: 'C:\\repo' }),
    ]
    const ids = jobsForProject(
      jobs,
      app,
      [app, other],
      [planner('session-one', 'C:\\repo')],
      () => app,
    ).map((entry) => entry.id)
    expect(ids).toEqual(['mine', 'sib', 'ext'])
  })
})

describe('jobsWithoutProject', () => {
  it('returns workers whose folder belongs to no project', () => {
    const app = project('app', [terminal('mine', ['pty-mine'])])
    const jobs = [
      job({ id: 'mine', plannerId: 'pty-mine' }),
      job({ id: 'loose', plannerId: 'pty-gone', cwd: 'D:\\elsewhere' }),
    ]
    expect(jobsWithoutProject(jobs, [app], []).map((entry) => entry.id)).toEqual(['loose'])
  })
})

describe('terminalWorkers vocabulary', () => {
  it('names unfinished workers and uses the agreed locale wording', () => {
    expect(en['terminalWorkers.unfinished']).toBe('Workers, {count} unfinished')
    expect(ptBR['terminalWorkers.unfinished']).toBe('Workers, {count} por concluir')
    expect(ptBR['terminalWorkers.views']).toBe('Visualizações dos workers')
    expect(zhCN['terminalWorkers.unfinished']).toBe('工作者，{count} 个未完成')
    expect(zhCN['terminalWorkers.label']).toBe('工作者')
    expect(
      Object.entries(zhCN)
        .filter(([key]) => key.startsWith('terminalWorkers.'))
        .some(([, value]) => value.includes('工人')),
    ).toBe(false)
  })
})

describe('sortWorkers', () => {
  it('orders workers with the shared status order', () => {
    const ordered = sortWorkers([
      job({ id: 'done', status: 'done' }),
      job({ id: 'queued', status: 'queued' }),
      job({ id: 'blocked', status: 'blocked' }),
    ])
    expect(ordered.map((entry) => entry.id)).toEqual(['blocked', 'queued', 'done'])
    expect(STATUS_ORDER.blocked).toBeLessThan(STATUS_ORDER.queued)
  })
})

describe('workersButtonState', () => {
  const pane = terminal('mine', ['pty-mine', 'pty-hidden'])
  const app = project('app', [pane])

  it('hides when orchestration is off, the pane is a preview, or the project has no workers', () => {
    const jobs = [job({ plannerId: 'pty-mine' })]
    expect(
      workersButtonState({
        jobs,
        project: app,
        terminal: pane,
        projects: [app],
        planners: [],
        orchestratorEnabled: false,
        preview: false,
      }).kind,
    ).toBe('hidden')
    expect(
      workersButtonState({
        jobs,
        project: app,
        terminal: pane,
        projects: [app],
        planners: [],
        orchestratorEnabled: true,
        preview: true,
      }).kind,
    ).toBe('hidden')
    expect(
      workersButtonState({
        jobs: [],
        project: app,
        terminal: pane,
        projects: [app],
        planners: [],
        orchestratorEnabled: true,
        preview: false,
      }).kind,
    ).toBe('hidden')
  })

  it('counts unfinished workers of every tab and marks waiting', () => {
    const state = workersButtonState({
      jobs: [
        job({ id: 'run', plannerId: 'pty-mine', status: 'running' }),
        job({ id: 'wait', plannerId: 'pty-hidden', status: 'blocked' }),
        job({ id: 'queue', plannerId: 'pty-mine', status: 'queued' }),
        job({ id: 'done', plannerId: 'pty-mine', status: 'done' }),
        job({ id: 'fail', plannerId: 'pty-mine', status: 'failed' }),
      ],
      project: app,
      terminal: pane,
      projects: [app],
      planners: [],
      orchestratorEnabled: true,
      preview: false,
    })
    expect(state).toMatchObject({
      kind: 'terminal',
      unfinished: 3,
      waiting: 1,
      openView: 'terminal',
    })
  })

  it('shows only the icon after this terminal workers have finished', () => {
    expect(
      workersButtonState({
        jobs: [job({ plannerId: 'pty-mine', status: 'done' })],
        project: app,
        terminal: pane,
        projects: [app],
        planners: [],
        orchestratorEnabled: true,
        preview: false,
      }),
    ).toMatchObject({ kind: 'terminal', unfinished: 0, waiting: 0, openView: 'terminal' })
  })

  it('opens on the project view when this terminal has none but the project has workers', () => {
    const other = terminal('sib', ['pty-sib'])
    const grouped = project('app', [pane, other])
    expect(
      workersButtonState({
        jobs: [job({ plannerId: 'pty-sib', status: 'running' })],
        project: grouped,
        terminal: pane,
        projects: [grouped],
        planners: [],
        orchestratorEnabled: true,
        preview: false,
      }),
    ).toMatchObject({ kind: 'project', unfinished: 0, waiting: 0, openView: 'project' })
  })

  it('opens on the project view when only an outside session is waiting', () => {
    expect(
      workersButtonState({
        jobs: [
          job({ id: 'mine', plannerId: 'pty-mine', status: 'running' }),
          job({ id: 'ext', plannerId: 'session-one', status: 'blocked', cwd: 'C:\\repo' }),
        ],
        project: app,
        terminal: pane,
        projects: [app],
        planners: [planner('session-one', 'C:\\repo')],
        resolveExternalProject: () => app,
        orchestratorEnabled: true,
        preview: false,
      }),
    ).toMatchObject({ kind: 'terminal', unfinished: 1, waiting: 1, openView: 'project' })
  })

  it('marks waiting on project terminals when an outside session is blocked', () => {
    expect(
      workersButtonState({
        jobs: [job({ id: 'ext', plannerId: 'session-one', status: 'blocked', cwd: 'C:\\repo' })],
        project: app,
        terminal: pane,
        projects: [app],
        planners: [planner('session-one', 'C:\\repo')],
        resolveExternalProject: () => app,
        orchestratorEnabled: true,
        preview: false,
      }),
    ).toMatchObject({ kind: 'project', waiting: 1, openView: 'project' })
  })
})
