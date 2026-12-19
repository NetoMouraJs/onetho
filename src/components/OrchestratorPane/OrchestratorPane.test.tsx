import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { OrchestratorShell } from '../../lib/tauri'

const fixtures = vi.hoisted(() => {
  const project = {
    id: 'project-1',
    defaultCwd: 'C:\\repo',
    paneGroups: [] as { id: string; kind: 'orchestration'; paneIds: string[] }[],
    terminals: [
      {
        id: 'planner-terminal',
        activeTabId: 'tab-1',
        tabs: [{ id: 'tab-1', ptyId: 'planner-pty' as string | null, type: 'codex' }],
      },
    ],
  }
  const job = {
    id: 'job-1',
    plannerId: 'planner-pty',
    agent: 'codex',
    runId: 'run-1',
    runLabel: null,
    rules: null,
    spec: 'Build a thing',
    cwd: 'C:\\repo',
    status: 'running',
    threadId: null,
    outcome: null,
    seconds: 3,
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
  }
  return {
    project,
    projects: [project],
    quotaWarnings: [] as import('../../hooks/useOrchestratorQuotaWarnings').QuotaWarning[],
    alivePtys: new Set(['planner-pty']),
    snapshot: {
      jobs: [job],
      planners: [{ id: 'planner-pty', label: 'Planner', agent: 'codex' }],
      running: 1,
      queued: 0,
      concurrencyLimit: 4,
      shells: [] as OrchestratorShell[],
      roles: [],
    },
    jobs: vi.fn(),
    ptyExists: vi.fn(async (_id: string) => false),
    exitHandlers: new Map<string, () => void>(),
    listenPtyExit: vi.fn(async (id: string, handler: () => void) => {
      fixtures.exitHandlers.set(id, handler)
      return () => fixtures.exitHandlers.delete(id)
    }),
    push: undefined as ((snapshot: unknown) => void) | undefined,
    listen: vi.fn((handler: (snapshot: unknown) => void) => {
      fixtures.push = handler
      return Promise.resolve(() => {})
    }),
  }
})

vi.mock('../../hooks/useOrchestratorQuotaWarnings', () => ({
  useOrchestratorQuotaWarnings: () => fixtures.quotaWarnings,
}))
vi.mock('../../lib/i18n', async () => {
  const { en } = await import('../../lib/i18n/messages/en')
  const translate = (key: string, values?: Record<string, string | number>) => {
    if (key === 'orchestrator.disambiguatedPlanner') {
      return en[key].replace(/\{(\w+)\}/g, (_, field) => String(values?.[field]))
    }
    if (key === 'orchestrator.percent') return `${values?.value}%`
    return values ? `${key} ${Object.values(values).join(' ')}` : key
  }
  return { useT: () => translate }
})
vi.mock('../../lib/tauri', () => ({
  listenOrchestratorJobs: fixtures.listen,
  listenOrchestratorFocusPlanner: vi.fn(async () => () => undefined),
  orchestratorJobs: fixtures.jobs,
  orchestratorAnswer: vi.fn(),
  orchestratorCancelJob: vi.fn(),
  orchestratorJobDiff: vi.fn(),
  orchestratorShellRemove: vi.fn(),
  orchestratorShellRestart: vi.fn(),
  orchestratorShellStop: vi.fn(),
  orchestratorRestart: vi.fn(),
  openOrchestrationWindow: vi.fn(),
  ptyExists: fixtures.ptyExists,
  listenPtyExit: fixtures.listenPtyExit,
}))
vi.mock('../../lib/agentCanvasMirror', () => ({ startAgentCanvasMirror: vi.fn() }))
vi.mock('../../stores/agentCanvasStore', () => ({
  useAgentCanvasStore: (select: (state: unknown) => unknown) => select({ nodes: [] }),
}))
vi.mock('../../stores/nodeCostStore', () => ({
  useNodeCostPolling: () => {},
  useNodeCostStore: Object.assign(
    (select: (state: unknown) => unknown) => select({ byNodeId: {} }),
    {
      getState: () => ({ refresh: vi.fn() }),
    },
  ),
}))
vi.mock('../../stores/projectsStore', () => {
  const state = {
    preferences: { uiTheme: 'dark', terminalTheme: 'dark', orchestratorShortcuts: [] },
    get projects() {
      return fixtures.projects
    },
    closePane: vi.fn(),
    openTerminalWorkspace: vi.fn(),
    createTerminal: vi.fn(),
    deleteTerminal: vi.fn(),
    setActiveTab: vi.fn(),
  }
  return { useProjectsStore: (select: (state: unknown) => unknown) => select(state) }
})
function terminalsState() {
  return {
    byPtyId: Object.fromEntries([...fixtures.alivePtys].map((id) => [id, { alive: true }])),
  }
}
vi.mock('../../stores/terminalsStore', () => ({
  useTerminalsStore: Object.assign(
    (select: (state: unknown) => unknown) => select(terminalsState()),
    {
      getState: terminalsState,
    },
  ),
}))
vi.mock('../../stores/uiStore', () => {
  const state = {
    pushToast: vi.fn(),
    openModal_: vi.fn(),
    setActiveTerminal: vi.fn(),
    setActiveView: vi.fn(),
    requestPaneFocus: vi.fn(),
    setInspectorPty: vi.fn(),
  }
  return { useUiStore: (select: (state: unknown) => unknown) => select(state) }
})
vi.mock('../modals/Modal', () => ({ Modal: () => null }))
vi.mock('./OrchestratorInspector', () => ({ OrchestratorInspector: () => null }))
vi.mock('./ShellNode', () => ({
  ShellNode: ({ shell }: { shell: OrchestratorShell }) => <span>{shell.name}</span>,
}))
vi.mock('./WorkerContextMenu', () => ({ WorkerContextMenu: () => null }))
vi.mock('../XTermView/terminalWrite', () => ({ writePtyChunked: vi.fn() }))

import { OrchestratorPane, PLANNER_PTY_RETRY_MS } from './index'

let resizeCallback: ResizeObserverCallback | undefined

beforeEach(() => {
  fixtures.jobs.mockResolvedValue(fixtures.snapshot)
  class MockResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      resizeCallback = callback
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  HTMLElement.prototype.setPointerCapture ??= vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= vi.fn(() => false)
  HTMLElement.prototype.releasePointerCapture ??= vi.fn()
})

afterEach(() => {
  fixtures.quotaWarnings = []
  fixtures.projects = [fixtures.project]
  fixtures.alivePtys = new Set(['planner-pty'])
  fixtures.ptyExists.mockReset()
  fixtures.ptyExists.mockResolvedValue(false)
  fixtures.listenPtyExit.mockClear()
  fixtures.exitHandlers.clear()
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resizeCallback = undefined
  fixtures.snapshot.jobs[0].routing = null
})

const board = <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />

function plannerShell(name: string, plannerId: string | null, cwd = 'C:\\repo'): OrchestratorShell {
  return {
    id: name,
    name,
    ptyId: `orchestrator-${name}`,
    owner: plannerId ? { kind: 'planner', id: plannerId } : null,
    command: 'npm run dev',
    cwd,
    status: 'running',
    exitCode: null,
    startedAtMs: 0,
  }
}

describe('OrchestratorPane planner ownership', () => {
  it('keeps foreign work off a standalone board and recovers ownerless and historical work by folder', async () => {
    fixtures.projects = [
      fixtures.project,
      {
        ...fixtures.project,
        id: 'project-2',
        terminals: [
          {
            id: 'foreign-terminal',
            activeTabId: 'foreign-tab',
            tabs: [{ id: 'foreign-tab', type: 'claude', ptyId: 'foreign-pty' }],
          },
        ],
      },
    ]
    const [job] = fixtures.snapshot.jobs
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: 'foreign-pty', label: 'Foreign planner', agent: 'claude' },
        { id: 'gone-pty', label: 'Former planner', agent: 'claude' },
      ],
      jobs: [
        { ...job, cwd: 'C:\\elsewhere' },
        { ...job, id: 'foreign-job', plannerId: 'foreign-pty', spec: 'Foreign job' },
        { ...job, id: 'old-job', plannerId: 'gone-pty', spec: 'Historical job', cwd: 'c:/REPO/sub' },
        { ...job, id: 'unowned-job', plannerId: null, spec: 'Ownerless job', cwd: 'c:/REPO' },
        { ...job, id: 'sibling-job', plannerId: null, spec: 'Sibling job', cwd: 'C:\\repo2' },
      ],
      shells: [
        plannerShell('Own shell', 'planner-pty', 'C:\\elsewhere'),
        plannerShell('Foreign shell', 'foreign-pty'),
        plannerShell('Historical shell', 'gone-pty', 'c:/REPO/sub'),
        plannerShell('Historical shell outside the project', 'gone-pty', 'C:\\repo2'),
        plannerShell('Ownerless shell', null, 'c:/REPO'),
        plannerShell('Sibling shell', null, 'C:\\repo2'),
      ],
    })
    render(board)

    await screen.findByText('Build a thing')
    expect(screen.getByText('Own shell')).toBeVisible()
    expect(screen.getByText('Historical shell')).toBeVisible()
    expect(screen.getByText('Ownerless shell')).toBeVisible()
    expect(screen.queryByText('Foreign shell')).toBeNull()
    expect(screen.queryByText('Sibling shell')).toBeNull()
    expect(screen.queryByText('Foreign planner')).toBeNull()
    expect(screen.getAllByRole('tab')).toHaveLength(3)

    const formerPlanner = screen.getByRole('tab', { name: 'Former planner' })
    expect(formerPlanner).toHaveTextContent(/^Former planner1$/)
    fireEvent.click(formerPlanner)
    expect(screen.getByText('Historical job')).toBeVisible()
    expect(screen.queryByText('Historical shell outside the project')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'orchestrator.noPlanner' }))
    expect(screen.getByText('Ownerless job')).toBeVisible()
    expect(screen.queryByText('Sibling job')).toBeNull()
    expect(screen.queryByText('Foreign job')).toBeNull()
  })

  it.each(['pending-pty', null])('waits for its grouped planner to register (initial PTY: %s)', async (ptyId) => {
    const [other] = fixtures.project.terminals
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      shells: [plannerShell('Other shell', 'planner-pty')],
    })
    const { rerender } = render(board)
    await act(async () => {})

    expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByText('Build a thing')).toBeNull()
    expect(screen.queryByText('Other shell')).toBeNull()

    const ownPty = 'pending-pty'
    fixtures.projects = [
      {
        ...fixtures.projects[0],
        terminals: [
          other,
          { ...groupedTerminal, tabs: [{ ...groupedTerminal.tabs[0], ptyId: ownPty }] },
        ],
      },
    ]
    fixtures.alivePtys.add(ownPty)
    rerender(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)
    await act(async () => {
      fixtures.push?.({
        ...fixtures.snapshot,
        planners: [
          ...fixtures.snapshot.planners,
          { id: ownPty, label: 'Zulu planner', agent: 'claude' },
        ],
      })
    })
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Zulu planner')
    expect(screen.getByText('orchestrator.emptyPlanner')).toBeVisible()
    expect(screen.queryByText('Build a thing')).toBeNull()

    const otherTab = screen.getByRole('tab', { selected: false })
    fireEvent.click(otherTab)
    expect(otherTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Build a thing')).toBeVisible()
  })

  it('waits on a restored planner registration until its PTY runs again', async () => {
    const [other] = fixtures.project.terminals
    const restoredPty = 'restored-pty'
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId: restoredPty }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: restoredPty, label: 'Restored planner', agent: 'claude' },
      ],
      shells: [plannerShell('Other shell', 'planner-pty')],
    })
    const { rerender } = render(board)
    await act(async () => {})

    expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByText('Build a thing')).toBeNull()
    expect(screen.queryByText('Other shell')).toBeNull()

    fixtures.alivePtys.add(restoredPty)
    rerender(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)

    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Restored planner')
    expect(screen.getByText('orchestrator.emptyPlanner')).toBeVisible()
    expect(screen.queryByText('Build a thing')).toBeNull()
  })

  it('asks the backend whether a detached grouped board\'s restored planner runs', async () => {
    const [other] = fixtures.project.terminals
    const restoredPty = 'restored-pty'
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId: restoredPty }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    // The detached webview's runtime store never sees the planner PTY.
    fixtures.alivePtys = new Set()
    const restored = {
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: restoredPty, label: 'Restored planner', agent: 'claude' },
      ],
    }
    fixtures.jobs.mockResolvedValue(restored)
    render(
      <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
    )
    await act(async () => {})

    expect(fixtures.ptyExists).toHaveBeenCalledWith(restoredPty)
    expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()
    expect(screen.queryByRole('tab')).toBeNull()

    fixtures.ptyExists.mockResolvedValue(true)
    await act(async () => {
      fixtures.push?.({ ...restored, planners: [...restored.planners] })
    })
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Restored planner')

    const calls = fixtures.ptyExists.mock.calls.length
    await act(async () => {
      fixtures.push?.({ ...restored, planners: [...restored.planners] })
    })
    expect(fixtures.ptyExists).toHaveBeenCalledTimes(calls)
  })

  it('retries a detached grouped board\'s planner PTY until it spawns, without a new snapshot', async () => {
    vi.useFakeTimers()
    const [other] = fixtures.project.terminals
    const restoredPty = 'restored-pty'
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId: restoredPty }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.alivePtys = new Set()
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: restoredPty, label: 'Restored planner', agent: 'claude' },
      ],
    })
    try {
      const { unmount } = render(
        <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
      )
      await act(async () => {})
      expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS)
      })
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('tab')).toBeNull()

      fixtures.ptyExists.mockResolvedValue(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS)
      })
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Restored planner')

      const confirmedCalls = fixtures.ptyExists.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS * 3)
      })
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(confirmedCalls)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('readies a detached board whose planner registered before its PTY spawned, with no later snapshot', async () => {
    vi.useFakeTimers()
    const [other] = fixtures.project.terminals
    const codexPty = 'codex-pty'
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'codex', ptyId: codexPty }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.alivePtys = new Set()
    try {
      render(
        <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
      )
      await act(async () => {})
      expect(fixtures.ptyExists).not.toHaveBeenCalled()

      // The Codex MCP config write registers the planner, pushing this last snapshot, before
      // spawnPty resolves.
      await act(async () => {
        fixtures.push?.({
          ...fixtures.snapshot,
          planners: [
            ...fixtures.snapshot.planners,
            { id: codexPty, label: 'Codex planner', agent: 'codex' },
          ],
        })
      })
      expect(fixtures.ptyExists).toHaveBeenCalledWith(codexPty)
      expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()

      fixtures.ptyExists.mockResolvedValue(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS)
      })
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Codex planner')
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends a detached board back to waiting when its planner PTY exits and readies it on restart', async () => {
    vi.useFakeTimers()
    const [other] = fixtures.project.terminals
    const plannerPty = 'restored-pty'
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId: plannerPty }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.alivePtys = new Set()
    fixtures.ptyExists.mockResolvedValue(true)
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: plannerPty, label: 'Restored planner', agent: 'claude' },
      ],
    })
    try {
      const { unmount } = render(
        <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
      )
      await act(async () => {})
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Restored planner')
      const confirmedCalls = fixtures.ptyExists.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS * 3)
      })
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(confirmedCalls)

      // The exit lands while the backend still holds the session, so ptyExists still says true.
      await act(async () => {
        fixtures.exitHandlers.get(plannerPty)?.()
      })
      expect(screen.getByText('orchestrator.emptyTitle')).toBeVisible()
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(confirmedCalls)

      fixtures.ptyExists.mockResolvedValue(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS)
      })
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(confirmedCalls + 1)
      expect(screen.queryByRole('tab')).toBeNull()

      fixtures.ptyExists.mockResolvedValue(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS)
      })
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Restored planner')

      unmount()
      await act(async () => {})
      expect(fixtures.exitHandlers.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops retrying a waiting detached board\'s planner PTY once it unmounts', async () => {
    vi.useFakeTimers()
    const [other] = fixtures.project.terminals
    const groupedTerminal = {
      id: 'grouped-terminal',
      activeTabId: 'grouped-tab',
      tabs: [{ id: 'grouped-tab', type: 'claude', ptyId: 'restored-pty' }],
    }
    fixtures.projects = [
      {
        ...fixtures.project,
        paneGroups: [
          { id: 'group', kind: 'orchestration', paneIds: [groupedTerminal.id, 'board-terminal'] },
        ],
        terminals: [other, groupedTerminal],
      },
    ]
    fixtures.alivePtys = new Set()
    fixtures.jobs.mockResolvedValue({
      ...fixtures.snapshot,
      planners: [
        ...fixtures.snapshot.planners,
        { id: 'restored-pty', label: 'Restored planner', agent: 'claude' },
      ],
    })
    try {
      const { unmount } = render(
        <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
      )
      await act(async () => {})
      unmount()
      const calls = fixtures.ptyExists.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS * 3)
      })
      expect(fixtures.ptyExists).toHaveBeenCalledTimes(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not poll the backend for a standalone or attached board', async () => {
    vi.useFakeTimers()
    try {
      render(board)
      await act(async () => {})
      render(
        <OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} detached />,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLANNER_PTY_RETRY_MS * 3)
      })
      expect(fixtures.ptyExists).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('labels same-name live and historical planners consistently across snapshot order changes', async () => {
    const [terminal] = fixtures.project.terminals
    fixtures.projects = [
      {
        ...fixtures.project,
        terminals: [
          {
            ...terminal,
            tabs: [...terminal.tabs, { id: 'tab-2', ptyId: 'planner-peer', type: 'codex' }],
          },
        ],
      },
    ]
    const [job] = fixtures.snapshot.jobs
    const planners = [
      { id: 'planner-pty', label: 'Planner', agent: 'codex' },
      { id: 'planner-peer', label: 'Planner', agent: 'codex' },
      { id: 'planner-old', label: 'Planner', agent: 'claude' },
      { id: 'other-pty', label: 'Unique planner', agent: 'cursor' },
    ]
    const jobs = [
      job,
      { ...job, id: 'old-job', plannerId: 'planner-old' },
      { ...job, id: 'other-job', plannerId: 'other-pty' },
    ]
    fixtures.jobs.mockResolvedValue({ ...fixtures.snapshot, planners, jobs })
    render(board)
    await screen.findAllByRole('tab')

    const labels = () => screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))
    const before = labels()
    expect(before).toEqual([
      'planner-pe · Codex · Planner',
      'planner-pt · Codex · Planner',
      'planner-o · Claude Code · Planner',
      'Unique planner',
    ])
    for (const label of before) {
      expect(screen.getByRole('tab', { name: label ?? '' })).toHaveTextContent(label ?? '')
    }
    await act(async () => {
      fixtures.push?.({
        ...fixtures.snapshot,
        planners: [...planners].reverse(),
        jobs: [...jobs].reverse(),
      })
    })
    expect(labels()).toEqual(before)
  })
})

describe('OrchestratorPane quota pills', () => {
  it.each([
    [40, 'normal'],
    [50, 'low'],
    [80, 'critical'],
  ] as const)('uses the title bar color level for a %s percent warning', async (pct, level) => {
    fixtures.quotaWarnings = [{ agent: 'claude', pct, window: 'week', resetsAt: null }]
    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)
    await screen.findByText('Build a thing')
    expect(screen.getByLabelText(/^orchestrator.quotaWarning claude/).dataset.level).toBe(level)
  })

  it('shows the title bar agent logos and only percentages, with quota details in tooltips', async () => {
    fixtures.quotaWarnings = [
      { agent: 'claude', pct: 99, window: 'week', resetsAt: null },
      { agent: 'codex', pct: 84, window: '5h', resetsAt: null },
    ]
    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)

    await screen.findByText('Build a thing')
    for (const warning of fixtures.quotaWarnings) {
      const pill = screen.getByLabelText(new RegExp(`^orchestrator.quotaWarning ${warning.agent}`))
      expect(pill.textContent).toBe(`${warning.pct}%`)
      expect(pill.querySelector('img')?.getAttribute('src')).toContain(
        warning.agent === 'claude' ? 'claude-code.png' : 'codex.png',
      )
      expect(pill.querySelector('img')?.getAttribute('width')).toBe('13')
      expect(pill.title).toContain(warning.agent)
      expect(pill.title).toContain(
        warning.agent === 'claude' ? 'quotaWindowWeekly' : 'quotaWindowSession',
      )
    }
  })

  it('renders no quota pills when no quota warning is available', async () => {
    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)
    await screen.findByText('Build a thing')
    expect(screen.queryByLabelText(/^orchestrator.quotaWarning /)).toBeNull()
  })
})

describe('OrchestratorPane view fitting', () => {
  it('fits initially and preserves the world transform after a pan and resize notification', async () => {
    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)

    const board = await screen
      .findByText('Build a thing')
      .then((element) => element.closest('[class*="board"]') as HTMLElement)
    const world = board.querySelector('[class*="world"]') as HTMLElement
    await waitFor(() => expect(world.style.transform).not.toBe('translate(0px, 0px) scale(1)'))

    fireEvent.pointerDown(board, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(board, { pointerId: 1, clientX: 145, clientY: 130 })
    fireEvent.pointerUp(board, { pointerId: 1 })
    const pannedTransform = world.style.transform
    expect(pannedTransform).not.toBe('')

    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver)
    })
    expect(world.style.transform).toBe(pannedTransform)
  })

  it('keeps a pan made after re-selecting the active planner when a live update grows the board', async () => {
    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)

    const board = await screen
      .findByText('Build a thing')
      .then((element) => element.closest('[class*="board"]') as HTMLElement)
    const world = board.querySelector('[class*="world"]') as HTMLElement
    await waitFor(() => expect(world.style.transform).not.toBe('translate(0px, 0px) scale(1)'))

    fireEvent.click(screen.getByRole('tab', { selected: true }))
    fireEvent.pointerDown(board, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(board, { pointerId: 1, clientX: 145, clientY: 130 })
    fireEvent.pointerUp(board, { pointerId: 1 })
    const pannedTransform = world.style.transform

    const [first] = fixtures.snapshot.jobs
    await act(async () => {
      fixtures.push?.({
        ...fixtures.snapshot,
        jobs: [first, { ...first, id: 'job-2', spec: 'Build another thing' }],
        running: 2,
      })
    })
    await screen.findByText('Build another thing')
    expect(world.style.transform).toBe(pannedTransform)
  })
})

describe('OrchestratorPane routing notes', () => {
  it('renders a routing rule label with its role', async () => {
    fixtures.snapshot.jobs[0].routing = { verdict: 'rule', rule: 'frontend', role: 'worker' }

    render(<OrchestratorPane projectId="project-1" terminal={{ id: 'board-terminal' } as never} />)

    const note = await screen.findByText('orchestrator.routingRule worker')
    expect(note.textContent).not.toContain('undefined')
    expect(note).toHaveAttribute('data-verdict', 'rule')
  })
})
