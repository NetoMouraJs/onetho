import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { keybindingsSuspended } from '../../lib/keybindingSuspension'
import {
  listenOrchestratorJobs,
  orchestratorCancelJob,
  orchestratorClearFinished,
  type OrchestratorJob,
  orchestratorJobs,
  orchestratorReply,
  type OrchestratorSnapshot,
} from '../../lib/tauri/orchestrator'
import { EMPTY_PROJECTS_FILE } from '../../lib/types'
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
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  useUiStore.setState({
    focusedTerminalId: null,
    selectedPanes: [],
    rightSidebarMode: 'markdown',
    agentsShowAllNonce: 0,
    focusRequest: null,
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
})
