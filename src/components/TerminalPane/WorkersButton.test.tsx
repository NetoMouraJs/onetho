import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useKeybindings } from '../../hooks/useKeybindings'
import { keybindingsSuspended } from '../../lib/keybindingSuspension'
import {
  emitOrchestratorFocusPlanner,
  listenOrchestratorJobActivity,
  listenOrchestratorJobs,
  type OrchestratorActivityItem,
  orchestratorCancelJob,
  orchestratorClearFinished,
  type OrchestratorJob,
  orchestratorJobActivity,
  orchestratorJobs,
  orchestratorMessage,
  orchestratorReply,
  type OrchestratorSnapshot,
} from '../../lib/tauri/orchestrator'
import { EMPTY_PROJECTS_FILE } from '../../lib/types'
import { useOrchestratorFeedStore } from '../../stores/orchestratorFeedStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { TerminalPane } from './index'
import { WorkersButton } from './WorkersButton'

const requestPaneFocus = useUiStore.getState().requestPaneFocus

vi.mock('../../lib/tauri/sessions', () => ({
  getClaudeSessionTitleInfo: vi.fn(async () => null),
  getCodexSessionTitleInfo: vi.fn(async () => null),
}))

vi.mock('../../lib/tauri/orchestrator', () => ({
  orchestratorJobs: vi.fn(),
  listenOrchestratorJobs: vi.fn(async () => () => {}),
  orchestratorCancelJob: vi.fn(async () => ({})),
  orchestratorAnswer: vi.fn(async () => ({ answered: 'ok', decision: 'accept' })),
  orchestratorReply: vi.fn(async () => ({ answered: 'job-2' })),
  orchestratorClearFinished: vi.fn(async () => ({ removed: ['job-2'] })),
  orchestratorRestart: vi.fn(async () => ({})),
  orchestratorMessage: vi.fn(async () => ({})),
  orchestratorJobActivity: vi.fn(async (jobId: string) => ({ jobId, items: [] })),
  listenOrchestratorJobActivity: vi.fn(async () => () => {}),
  emitOrchestratorFocusPlanner: vi.fn(async () => {}),
}))

vi.mock('../XTermView', () => ({
  XTermView: () => (
    <div data-testid="xterm">
      <textarea className="xterm-helper-textarea" />
    </div>
  ),
}))

function snapshot(jobs: OrchestratorJob[]): OrchestratorSnapshot {
  return {
    jobs,
    planners: [],
    running: jobs.filter((job) => job.status === 'running').length,
    queued: jobs.filter((job) => job.status === 'queued').length,
    concurrencyLimit: 4,
    roles: [],
  }
}

function job(partial: Partial<OrchestratorJob> = {}): OrchestratorJob {
  return {
    id: 'job-1',
    plannerId: 'pty-a',
    agent: 'codex',
    runId: 'run-1',
    runLabel: null,
    spec: 'Refactor the parser',
    cwd: 'C:\\repo',
    status: 'running',
    threadId: null,
    outcome: null,
    seconds: 65,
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

function seedProject() {
  const store = useProjectsStore.getState()
  const project = store.createProject({ name: 'App', defaultCwd: 'C:\\repo' })
  const terminal = store.createTerminal(project.id, {
    name: 'Planner',
    cwd: 'C:\\repo',
    firstTab: { type: 'claude', cwd: 'C:\\repo' },
  })
  useProjectsStore.setState((state) => ({
    projects: state.projects.map((entry) =>
      entry.id === project.id
        ? {
            ...entry,
            terminals: entry.terminals.map((item) =>
              item.id === terminal.id
                ? {
                    ...item,
                    tabs: [
                      { ...item.tabs[0], ptyId: 'pty-a' },
                      {
                        ...item.tabs[0],
                        id: 'tab-b',
                        ptyId: 'pty-b',
                      },
                    ],
                  }
                : item,
            ),
          }
        : entry,
    ),
    preferences: {
      ...state.preferences,
      enabledFeatures: { ...state.preferences.enabledFeatures, orchestrator: true },
    },
  }))
  const current = useProjectsStore
    .getState()
    .projects.find((entry) => entry.id === project.id)!
    .terminals.find((item) => item.id === terminal.id)!
  return { projectId: project.id, terminal: current }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([]))
  vi.mocked(listenOrchestratorJobs).mockResolvedValue(() => {})
  vi.mocked(orchestratorMessage).mockResolvedValue({})
  vi.mocked(orchestratorJobActivity).mockImplementation(async (jobId) => ({ jobId, items: [] }))
  vi.mocked(listenOrchestratorJobActivity).mockResolvedValue(() => {})
  vi.mocked(emitOrchestratorFocusPlanner).mockResolvedValue(undefined)
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  useUiStore.setState({
    focusedTerminalId: null,
    selectedPanes: [],
    rightSidebarMode: 'markdown',
    agentsShowAllNonce: 0,
    focusRequest: null,
    orchestratorFocusRequest: null,
    workersListRequest: null,
    requestPaneFocus,
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('WorkersButton', () => {
  it('counts unfinished workers of every tab and names how many wait', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ plannerId: 'pty-a', status: 'running' }),
        job({ id: 'job-2', plannerId: 'pty-b', spec: 'Write the tests', status: 'blocked' }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    const button = await screen.findByRole('button', { name: 'Workers, 1 waiting on you' })
    expect(button).toHaveAttribute('data-waiting', 'true')
    expect(button).toHaveTextContent('2')
  })

  it('hides in preview and when the project has no workers', async () => {
    const { projectId, terminal } = seedProject()
    const { rerender } = render(<WorkersButton projectId={projectId} terminal={terminal} preview />)
    expect(screen.queryByRole('button', { name: /Workers/ })).toBeNull()
    rerender(<WorkersButton projectId={projectId} terminal={terminal} />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: /Workers/ })).toBeNull()
  })

  it('opens on this project when the terminal has no workers of its own', async () => {
    const { projectId, terminal } = seedProject()
    const store = useProjectsStore.getState()
    const sibling = store.createTerminal(projectId, {
      name: 'Other',
      cwd: 'C:\\repo',
      firstTab: { type: 'claude', cwd: 'C:\\repo' },
    })
    useProjectsStore.setState((state) => ({
      projects: state.projects.map((entry) =>
        entry.id === projectId
          ? {
              ...entry,
              terminals: entry.terminals.map((item) =>
                item.id === sibling.id
                  ? { ...item, tabs: item.tabs.map((tab) => ({ ...tab, ptyId: 'pty-sib' })) }
                  : item,
              ),
            }
          : entry,
      ),
    }))
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ plannerId: 'pty-sib', spec: 'Sibling work' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers' }))
    expect(screen.getByRole('button', { name: 'This project 1' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText('Sibling work')).toBeTruthy()
  })

  it('answers, stops, and keeps a half-written reply after the list closes', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ plannerId: 'pty-a', status: 'running' }),
        job({
          id: 'job-2',
          plannerId: 'pty-a',
          spec: 'Write the tests',
          status: 'blocked',
          pendingApproval: {
            kind: 'question',
            questionId: 'q-1',
            question: 'Which folder should I use?',
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 waiting on you' }))
    fireEvent.change(screen.getByPlaceholderText('Write the answer'), {
      target: { value: 'the second one' },
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 waiting on you' }))
    expect(screen.getByPlaceholderText('Write the answer')).toHaveProperty(
      'value',
      'the second one',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    await act(async () => {})
    expect(orchestratorReply).toHaveBeenCalledWith('job-2', 'q-1', 'the second one')

    const running = screen.getByText('Refactor the parser').closest('article')
    fireEvent.click(within(running!).getByRole('button', { name: 'Stop' }))
    await act(async () => {})
    expect(orchestratorCancelJob).toHaveBeenCalledWith('job-1')
  })

  it('clears finished workers of every tab of this terminal only', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ id: 'job-2', plannerId: 'pty-a', spec: 'Old work', status: 'done' }),
        job({ id: 'job-3', plannerId: 'pty-b', spec: 'Older work', status: 'failed' }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear finished agents' }))
    await act(async () => {})
    expect(orchestratorClearFinished).toHaveBeenCalledWith('pty-a')
    expect(orchestratorClearFinished).toHaveBeenCalledWith('pty-b')
    expect(orchestratorClearFinished).not.toHaveBeenCalledWith(null)
  })

  it('does not open the board on double click', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.doubleClick(screen.getByText('Refactor the parser'))
    expect(
      useProjectsStore
        .getState()
        .projects[0].terminals.some((item) => item.kind === 'orchestrator'),
    ).toBe(false)
  })

  it('suspends shortcuts while open and restores them after close and unmount', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    const view = render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(keybindingsSuspended()).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(keybindingsSuspended()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(keybindingsSuspended()).toBe(true)
    view.unmount()
    expect(keybindingsSuspended()).toBe(false)
  })

  it('does not group panes on shift click inside the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    const groupPanes = vi.fn()
    useProjectsStore.setState({ groupPanes })
    useUiStore.setState({
      selectedPanes: [
        { projectId, terminalId: terminal.id },
        { projectId, terminalId: 'other' },
      ],
    })
    render(<TerminalPane projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.pointerDown(screen.getByRole('dialog', { name: 'Workers' }), { shiftKey: true })
    expect(groupPanes).not.toHaveBeenCalled()
  })

  it('leaves fullscreen alone when Escape closes the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useProjectsStore.setState((state) => ({
      preferences: { ...state.preferences, fullscreenContainerId: 'box' },
    }))
    const { useKeybindings } = await import('../../hooks/useKeybindings')
    const { renderHook } = await import('@testing-library/react')
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
    expect(useProjectsStore.getState().preferences.fullscreenContainerId).toBe('box')
  })

  it('does not restart the agent when r is pressed with the list open', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    const restarted = vi.fn()
    window.addEventListener('alethe:terminal-restart-request', restarted)
    const { useKeybindings } = await import('../../hooks/useKeybindings')
    const { renderHook } = await import('@testing-library/react')
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.keyDown(window, { key: 'r' })
    expect(restarted).not.toHaveBeenCalled()
    window.removeEventListener('alethe:terminal-restart-request', restarted)
  })

  it('closes the first list when another terminal opens its own', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(
      <>
        <WorkersButton projectId={projectId} terminal={terminal} />
        <WorkersButton projectId={projectId} terminal={terminal} />
      </>,
    )
    const [first, second] = await screen.findAllByRole('button', { name: 'Workers, 1 unfinished' })
    fireEvent.click(first)
    fireEvent.pointerDown(second)
    fireEvent.click(second)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('releases the shortcuts when the last worker goes away', async () => {
    const { projectId, terminal } = seedProject()
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    await act(async () => push(snapshot([])))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(keybindingsSuspended()).toBe(false)
  })

  it('closes the row menu on a click elsewhere in the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.contextMenu(screen.getByText('Refactor the parser'))
    fireEvent.pointerDown(screen.getByRole('button', { name: 'This project 1' }))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps the sidebar planner filter after an old show-all request', async () => {
    const { projectId, terminal } = seedProject()
    const { recordClaudeLaunch } = await import('../../lib/claudeMcpConfigs')
    const { AgentsPanel } = await import('../RightSidebar/AgentsPanel')
    recordClaudeLaunch('pty-a', true)
    useProjectsStore.getState().setActiveTab(projectId, terminal.id, terminal.tabs[0].id)
    useUiStore.setState({ focusedTerminalId: terminal.id })
    const view = render(<AgentsPanel />)
    act(() => useUiStore.getState().requestAgentsShowAll())
    view.unmount()
    render(<AgentsPanel />)
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('applies a show-all request that arrived before the sidebar mounted', async () => {
    const { projectId, terminal } = seedProject()
    const { recordClaudeLaunch } = await import('../../lib/claudeMcpConfigs')
    const { AgentsPanel } = await import('../RightSidebar/AgentsPanel')
    recordClaudeLaunch('pty-a', true)
    useProjectsStore.getState().setActiveTab(projectId, terminal.id, terminal.tabs[0].id)
    useUiStore.setState({ focusedTerminalId: terminal.id })
    act(() => useUiStore.getState().requestAgentsShowAll())
    const view = render(<AgentsPanel />)
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    view.unmount()
    render(<AgentsPanel />)
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('returns focus to the terminal when Escape closes the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    const focus = vi.fn()
    useUiStore.setState({ requestPaneFocus: focus })
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(focus).toHaveBeenCalledWith(terminal.id)
  })

  it('does not restart the agent when r is pressed after Escape closes the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    const restarted = vi.fn()
    window.addEventListener('alethe:terminal-restart-request', restarted)
    const { useKeybindings } = await import('../../hooks/useKeybindings')
    const { renderHook } = await import('@testing-library/react')
    renderHook(() => useKeybindings())
    HTMLElement.prototype.scrollIntoView = vi.fn()
    render(<TerminalPane projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    const textarea = await waitFor(() => {
      const node = document.querySelector('.xterm-helper-textarea')
      expect(node).toHaveFocus()
      return node as HTMLTextAreaElement
    })
    fireEvent.keyDown(textarea, { key: 'r' })
    expect(restarted).not.toHaveBeenCalled()
    window.removeEventListener('alethe:terminal-restart-request', restarted)
  })

  it('repositions the list when its size changes', async () => {
    let notify: ResizeObserverCallback | undefined
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        notify = callback
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    const button = await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    fireEvent.click(button)
    const dialog = screen.getByRole('dialog', { name: 'Workers' })
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 700,
      top: 700,
      left: 0,
      bottom: 720,
      right: 100,
      width: 100,
      height: 20,
      toJSON: () => ({}),
    })
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 40,
      right: 420,
      width: 420,
      height: 40,
      toJSON: () => ({}),
    })
    act(() => notify?.([], {} as ResizeObserver))
    const shortTop = dialog.style.top
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 400,
      right: 420,
      width: 420,
      height: 400,
      toJSON: () => ({}),
    })
    act(() => notify?.([], {} as ResizeObserver))
    expect(dialog.style.top).not.toBe(shortTop)
  })

  it('names the planner with the chat title in the project view', async () => {
    const { getClaudeSessionTitleInfo } = await import('../../lib/tauri/sessions')
    vi.mocked(getClaudeSessionTitleInfo).mockResolvedValue({
      title: 'Parser rewrite',
      userNamed: true,
    })
    const { projectId, terminal } = seedProject()
    useProjectsStore.setState((state) => ({
      projects: state.projects.map((entry) =>
        entry.id === projectId
          ? {
              ...entry,
              terminals: entry.terminals.map((item) =>
                item.id === terminal.id
                  ? {
                      ...item,
                      tabs: item.tabs.map((tab, index) =>
                        index === 0 ? { ...tab, sessionId: 'session-title-1' } : tab,
                      ),
                    }
                  : item,
              ),
            }
          : entry,
      ),
    }))
    const current = useProjectsStore
      .getState()
      .projects.find((entry) => entry.id === projectId)!
      .terminals.find((item) => item.id === terminal.id)!
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={current} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: 'This project 1' }))
    expect(await screen.findByText('Parser rewrite')).toBeTruthy()
  })

  it('counts queued workers as unfinished in the button label', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ status: 'queued' })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    expect(await screen.findByRole('button', { name: 'Workers, 1 unfinished' })).toBeTruthy()
  })

  it('opens on this project when only an outside session is waiting', async () => {
    const git = await import('../../lib/tauri/git')
    vi.spyOn(git, 'gitExternalRepositoryRoot').mockResolvedValue(null)
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue({
      ...snapshot([
        job({ plannerId: 'pty-a', status: 'running' }),
        job({
          id: 'job-ext',
          plannerId: 'session-one',
          spec: 'Outside question',
          status: 'blocked',
        }),
      ]),
      planners: [{ id: 'session-one', label: 'Outside', agent: 'claude', cwd: 'C:\\repo' }],
    })
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 waiting on you' }))
    expect(screen.getByRole('button', { name: 'This project 2' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText('Outside question')).toBeTruthy()
  })

  it('shows workers outside any project as text when the agents panel is off', async () => {
    const { projectId, terminal } = seedProject()
    useProjectsStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        enabledFeatures: { ...state.preferences.enabledFeatures, agentsPanel: false },
      },
    }))
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job(),
        job({ id: 'job-loose', plannerId: 'pty-gone', spec: 'Loose work', cwd: 'D:\\elsewhere' }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: 'This project 1' }))
    expect(screen.getByText('1 outside any project')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '1 outside any project' })).toBeNull()
  })

  it('opens one row at a time and ignores clicks on buttons and text boxes', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job(), job({ id: 'job-2', spec: 'Write the tests', status: 'queued' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 2 unfinished' }))
    const first = screen.getByRole('button', { name: /Refactor the parser/, expanded: false })
    fireEvent.click(first)
    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Open in pane' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Write the tests/, expanded: false }))
    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByRole('button', { name: 'Open in pane' })).toHaveLength(1)
    const openRow = screen.getByRole('button', { name: /Write the tests/, expanded: true })
    const openArticle = openRow.closest('article')!
    fireEvent.click(within(openArticle).getByRole('button', { name: 'Stop' }))
    expect(openRow).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByPlaceholderText('Write a message'))
    expect(openRow).toHaveAttribute('aria-expanded', 'true')
    fireEvent.mouseUp(screen.getByText('Open in pane'))
    expect(openRow).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows the last non-reasoning activity on a running row and subscribes only while open', async () => {
    const items: OrchestratorActivityItem[] = [
      { id: 'a1', seq: 1, at: 1, kind: 'command', text: 'npm test' },
      { id: 'a2', seq: 2, at: 2, kind: 'reasoning', text: 'Thinking about the parser' },
    ]
    vi.mocked(orchestratorJobActivity).mockResolvedValue({ jobId: 'job-1', items })
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    expect(listenOrchestratorJobActivity).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(await screen.findByText('npm test')).toBeTruthy()
    expect(screen.queryByText('Thinking about the parser')).toBeNull()
    expect(listenOrchestratorJobActivity).toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('sends a running message without steer and corrects only while running', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'keep the tests' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
    expect(orchestratorMessage).toHaveBeenCalledWith('job-1', 'keep the tests', false)
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'stop rewriting' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Correct now' }))
    await act(async () => {})
    expect(orchestratorMessage).toHaveBeenCalledWith('job-1', 'stop rewriting', true)
  })

  it('hides Correct now when the agent cannot steer', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ agent: 'grok' })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Correct now' })).toBeNull()
  })

  it('sends a queued message without steer', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ status: 'queued' })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'after the first task' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
    expect(orchestratorMessage).toHaveBeenCalledWith('job-1', 'after the first task', false)
    expect(screen.queryByRole('button', { name: 'Correct now' })).toBeNull()
  })

  it('sends and resumes a finished worker without steer', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ status: 'done', summary: 'Parser is green' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers' }))
    fireEvent.click(screen.getByRole('button', { name: '1 finished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.getByText('Parser is green')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'add the edge case' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send and resume' }))
    await act(async () => {})
    expect(orchestratorMessage).toHaveBeenCalledWith('job-1', 'add the edge case', false)
  })

  it('shows no message box when a question is open', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          status: 'blocked',
          pendingApproval: {
            kind: 'question',
            questionId: 'q-1',
            question: 'Which folder should I use?',
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 waiting on you' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.getByPlaceholderText('Write the answer')).toBeTruthy()
    expect(screen.queryByPlaceholderText('Write a message')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  })

  it('shows no message box when the worker is blocked', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          status: 'blocked',
          pendingApproval: {
            kind: 'command',
            command: 'npm test',
          },
        }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 waiting on you' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.queryByPlaceholderText('Write a message')).toBeNull()
  })

  it('keeps the text when a send is refused', async () => {
    vi.mocked(orchestratorMessage).mockRejectedValue(new Error('worker limit reached'))
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'try again later' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('worker limit reached')).toBeTruthy()
    expect(screen.getByPlaceholderText('Write a message')).toHaveProperty(
      'value',
      'try again later',
    )
  })

  it('does not send the same text twice while a send is in flight', async () => {
    let finish: (value: unknown) => void = () => {}
    vi.mocked(orchestratorMessage).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'one shot' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(orchestratorMessage).toHaveBeenCalledTimes(1)
    await act(async () => finish({}))
  })

  it('keeps a half-written message after the list closes and clears it after a send', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'still writing' },
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.getByPlaceholderText('Write a message')).toHaveProperty('value', 'still writing')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
    expect(screen.getByPlaceholderText('Write a message')).toHaveProperty('value', '')
  })

  it('opens a worker pane without fullscreen and reuses an existing pane', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in pane' }))
    const panes = () =>
      useProjectsStore
        .getState()
        .projects.find((entry) => entry.id === projectId)!
        .terminals.filter((item) => item.kind === 'worker' && item.workerJobId === 'job-1')
    expect(panes()).toHaveLength(1)
    expect(useProjectsStore.getState().preferences.fullscreenContainerId).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in pane' }))
    expect(panes()).toHaveLength(1)
  })

  it('does not open a ninth worker pane', async () => {
    const { projectId, terminal } = seedProject()
    const store = useProjectsStore.getState()
    for (let index = 0; index < 8; index += 1) {
      store.createWorkerPane(projectId, `other-${index}`, 'C:\\repo')
    }
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in pane' }))
    expect(
      useProjectsStore
        .getState()
        .projects.find((entry) => entry.id === projectId)!
        .terminals.filter((item) => item.kind === 'worker'),
    ).toHaveLength(8)
  })

  it('opens the board on the planner and closes the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'See on board' }))
    await act(async () => {})
    const board = useProjectsStore
      .getState()
      .projects.find((entry) => entry.id === projectId)!
      .terminals.find((item) => item.kind === 'orchestrator')
    expect(board).toBeTruthy()
    expect(useUiStore.getState().orchestratorFocusRequest).toMatchObject({
      boardTerminalId: board!.id,
      plannerPtyId: 'pty-a',
    })
    expect(emitOrchestratorFocusPlanner).toHaveBeenCalledWith({
      boardTerminalId: board!.id,
      plannerPtyId: 'pty-a',
    })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('opens the board without focusing a planner when the job has none', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ plannerId: null })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'See on board' }))
    await act(async () => {})
    expect(
      useProjectsStore
        .getState()
        .projects.find((entry) => entry.id === projectId)!
        .terminals.some((item) => item.kind === 'orchestrator'),
    ).toBe(true)
    expect(useUiStore.getState().orchestratorFocusRequest).toBeNull()
    expect(emitOrchestratorFocusPlanner).not.toHaveBeenCalled()
  })

  it('closes only the row menu on the first Escape', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.contextMenu(screen.getByText('Refactor the parser'))
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Workers' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('decides steer from the state at click time', async () => {
    const { projectId, terminal } = seedProject()
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'already done' },
    })
    const feed = useOrchestratorFeedStore.getState().snapshot
    feed!.jobs.splice(0, feed!.jobs.length, job({ status: 'done' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(screen.getByRole('button', { name: 'Correct now' }))
    await act(async () => {})
    expect(orchestratorMessage).not.toHaveBeenCalled()
    await act(async () => push(snapshot([job({ status: 'done' })])))
    expect(screen.getByPlaceholderText('Write a message')).toHaveProperty('value', 'already done')
    expect(screen.getByRole('button', { name: 'Send and resume' })).toBeTruthy()
  })

  it('a failed worker offers Send and resume', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ status: 'failed', summary: 'Parser still broken' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    expect(screen.getByRole('button', { name: 'Send and resume' })).toBeTruthy()
    expect(screen.getByText('Parser still broken')).toBeTruthy()
  })

  it('keeps the open row in view when its worker finishes', async () => {
    const { projectId, terminal } = seedProject()
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'hello' },
    })
    await act(async () => push(snapshot([job({ status: 'done' })])))
    expect(screen.getByPlaceholderText('Write a message')).toHaveProperty('value', 'hello')
  })

  it('does not send twice when the list is reopened during a send', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    vi.mocked(orchestratorMessage).mockImplementation(() => new Promise(() => {}))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    const trigger = await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.change(screen.getByPlaceholderText('Write a message'), {
      target: { value: 'hello' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(orchestratorMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps the focus on the row it opens', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ status: 'queued' })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    const toggle = screen.getByRole('button', { name: /Refactor the parser/ })
    toggle.focus()
    fireEvent.click(toggle)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Refactor the parser/ }))
  })

  it('opens the pane beside its planner', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in pane' }))
    const pane = useProjectsStore
      .getState()
      .projects.find((entry) => entry.id === projectId)!
      .terminals.find((item) => item.kind === 'worker')
    expect(pane?.workerPlannerId).toBe(terminal.id)
  })

  it('leaves focus mode when opening a pane or the board', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ focusedTerminalId: terminal.id })
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in pane' }))
    expect(useUiStore.getState().focusedTerminalId).toBeNull()
    useUiStore.setState({ focusedTerminalId: terminal.id })
    fireEvent.click(screen.getByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    fireEvent.click(screen.getByRole('button', { name: 'See on board' }))
    expect(useUiStore.getState().focusedTerminalId).toBeNull()
  })

  it('opens and closes the list with Ctrl+Shift+O', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
    expect(screen.getByRole('dialog', { name: 'Workers' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('opens and closes the list with Ctrl+Shift+O from a text box', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    const box = screen.getByPlaceholderText('Write a message')
    box.focus()
    fireEvent.keyDown(box, { key: 'O', ctrlKey: true, shiftKey: true })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('does not consume Ctrl+Shift+O when the terminal has no workers button', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Workers' })).toBeNull()
    expect(fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('ignores a workers list request that arrived before the button mounted', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({
      workersListRequest: { terminalId: terminal.id, ts: 1 },
    })
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()
  })

  it('moves through rows with arrows, Home and End', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ status: 'blocked' }),
        job({ id: 'job-2', spec: 'Write the tests', status: 'running' }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 waiting on you' }))
    const first = screen.getByRole('button', { name: /Refactor the parser/ })
    const second = screen.getByRole('button', { name: /Write the tests/ })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(second).toHaveFocus()
    fireEvent.keyDown(second, { key: 'ArrowDown' })
    expect(second).toHaveFocus()
    fireEvent.keyDown(second, { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'End' })
    expect(second).toHaveFocus()
    fireEvent.keyDown(second, { key: 'ArrowUp' })
    expect(first).toHaveFocus()
  })

  it('leaves arrows to a text box', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job(), job({ id: 'job-2', spec: 'Write the tests' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 2 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    const box = screen.getByPlaceholderText('Write a message')
    box.focus()
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(box).toHaveFocus()
  })

  it('returns focus to the terminal when the shortcut closes the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    const focus = vi.fn()
    useUiStore.setState({ requestPaneFocus: focus })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
    expect(focus).toHaveBeenCalledWith(terminal.id)
  })

  it('keeps Tab inside the list', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    const dialog = screen.getByRole('dialog', { name: 'Workers' })
    const focusable = dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), textarea:not(:disabled)',
    )
    const last = focusable[focusable.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(last)
  })

  it('keeps focus in the message box when the worker finishes', async () => {
    const { projectId, terminal } = seedProject()
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    fireEvent.click(screen.getByRole('button', { name: /Refactor the parser/ }))
    const box = screen.getByPlaceholderText('Write a message')
    box.focus()
    await act(async () => push(snapshot([job({ status: 'done' })])))
    expect(screen.getByPlaceholderText('Write a message')).toHaveFocus()
  })

  it('focuses the first row when the list opens from the keyboard', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ status: 'running' }),
        job({ id: 'job-2', spec: 'Write the tests', status: 'blocked' }),
      ]),
    )
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 waiting on you' })
    fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
    expect(screen.getByRole('button', { name: /Write the tests/ })).toHaveFocus()
  })

  it('takes the shortcut once while the keys are held, and not over a dialog', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job()]))
    useUiStore.setState({ activeTerminal: { projectId, terminalId: terminal.id } })
    renderHook(() => useKeybindings())
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    await screen.findByRole('button', { name: 'Workers, 1 unfinished' })
    const keys = { key: 'O', ctrlKey: true, shiftKey: true }

    useUiStore.setState({ openModal: 'findJump' })
    expect(fireEvent.keyDown(window, keys)).toBe(true)
    expect(screen.queryByRole('dialog', { name: 'Workers' })).toBeNull()

    useUiStore.setState({ openModal: null })
    fireEvent.keyDown(window, keys)
    expect(fireEvent.keyDown(window, { ...keys, repeat: true })).toBe(false)
    expect(screen.getByRole('dialog', { name: 'Workers' })).toBeTruthy()
  })

  it('moves from a button inside a row to the next row', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job(),
        job({ id: 'job-2', spec: 'Write the tests' }),
        job({ id: 'job-3', spec: 'Check the build' }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 3 unfinished' }))
    const second = screen.getByText('Write the tests').closest('article')!
    const stop = within(second).getByRole('button', { name: 'Stop' })
    stop.focus()
    fireEvent.keyDown(stop, { key: 'ArrowDown', shiftKey: true })
    expect(document.activeElement).toBe(stop)
    fireEvent.keyDown(stop, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByText('Check the build').closest('button'))
  })

  it('keeps the message box when its worker finishes and moves below another', async () => {
    const { projectId, terminal } = seedProject()
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    const other = job({ id: 'job-2', spec: 'Write the tests' })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job(), other]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 2 unfinished' }))
    fireEvent.click(screen.getByText('Refactor the parser').closest('button')!)
    const box = await screen.findByPlaceholderText('Write a message')
    box.focus()
    await act(async () => push(snapshot([job({ status: 'done' }), other])))
    expect(screen.getByPlaceholderText('Write a message')).toBe(box)
    expect(document.activeElement).toBe(box)
  })

  it('shows the role and the model of each worker', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ role: 'coder', model: 'grok-4' })]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(screen.getByText('coder · grok-4')).toBeTruthy()
  })

  it('shows the count and the current step on the row, and every step when it opens', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobActivity).mockResolvedValue({
      jobId: 'job-1',
      items: [{ id: 'a', seq: 1, at: 1, kind: 'command', text: 'npm test' }],
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          steps: [
            { id: '1', text: 'Read the files', state: 'done' },
            { id: '2', text: 'Write the fix', state: 'running' },
            { id: '3', text: 'Run the tests', state: 'pending' },
          ],
        }),
      ]),
    )
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(screen.getByText('1/3 · Write the fix')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Steps' })).toBeNull()

    fireEvent.click(screen.getByText('Refactor the parser').closest('button')!)
    const steps = within(await screen.findByRole('list', { name: 'Steps' }))
    expect(
      steps
        .getAllByRole('listitem')
        .map((item) => [
          within(item).getByRole('img').getAttribute('aria-label'),
          item.textContent,
        ]),
    ).toEqual([
      ['Done', 'Read the files'],
      ['In progress', 'Write the fix'],
      ['To do', 'Run the tests'],
    ])
  })

  it('shows a worker without steps as before', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobActivity).mockResolvedValue({
      jobId: 'job-1',
      items: [{ id: 'a', seq: 1, at: 1, kind: 'command', text: 'npm test' }],
    })
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ steps: [] })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(await screen.findByText('npm test')).toBeTruthy()
    fireEvent.click(screen.getByText('Refactor the parser').closest('button')!)
    await screen.findByPlaceholderText('Write a message')
    expect(screen.queryByRole('list', { name: 'Steps' })).toBeNull()
  })

  it('goes back to the activity while a worker runs past a complete checklist', async () => {
    const { projectId, terminal } = seedProject()
    vi.mocked(orchestratorJobActivity).mockResolvedValue({
      jobId: 'job-1',
      items: [{ id: 'a', seq: 1, at: 1, kind: 'command', text: 'npm test' }],
    })
    let push: (next: OrchestratorSnapshot) => void = () => {}
    vi.mocked(listenOrchestratorJobs).mockImplementation(async (listener) => {
      push = listener
      return () => {}
    })
    const steps = [{ id: '1', text: 'Read the files', state: 'done' as const }]
    vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([job({ steps })]))
    render(<WorkersButton projectId={projectId} terminal={terminal} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Workers, 1 unfinished' }))
    expect(await screen.findByText('npm test')).toBeTruthy()
    await act(async () => push(snapshot([job({ steps, status: 'failed' })])))
    expect(screen.getByText('1/1')).toBeTruthy()
  })
})
