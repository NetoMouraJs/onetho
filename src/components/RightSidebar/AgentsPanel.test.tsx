import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { recordClaudeLaunch } from '../../lib/claudeMcpConfigs'
import * as git from '../../lib/tauri/git'
import {
  listenOrchestratorJobs,
  orchestratorAnswer,
  orchestratorCancelJob,
  orchestratorClearFinished,
  type OrchestratorJob,
  orchestratorJobs,
  orchestratorReply,
  orchestratorRestart,
  type OrchestratorSnapshot,
} from '../../lib/tauri/orchestrator'
import { EMPTY_PROJECTS_FILE } from '../../lib/types'
import { useAgentCanvasStore } from '../../stores/agentCanvasStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentsPanel } from './AgentsPanel'

vi.mock('../../lib/tauri/orchestrator', () => ({
  orchestratorJobs: vi.fn(),
  listenOrchestratorJobs: vi.fn(async () => () => {}),
  orchestratorCancelJob: vi.fn(async () => ({})),
  orchestratorAnswer: vi.fn(async () => ({ answered: 'ok', decision: 'accept' })),
  orchestratorReply: vi.fn(async () => ({ answered: 'job-2' })),
  orchestratorClearFinished: vi.fn(async () => ({ removed: ['job-2'] })),
  orchestratorRestart: vi.fn(async () => ({})),
}))

function snapshot(jobs: OrchestratorJob[]): OrchestratorSnapshot {
  return {
    jobs,
    planners: [],
    running: jobs.filter((j) => j.status === 'running').length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    concurrencyLimit: 4,
    roles: [],
  }
}

function job(partial: Partial<OrchestratorJob> = {}): OrchestratorJob {
  return {
    id: 'job-1',
    plannerId: null,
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

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(orchestratorJobs).mockResolvedValue(snapshot([]))
  vi.mocked(listenOrchestratorJobs).mockResolvedValue(() => {})
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  useUiStore.setState({
    focusedTerminalId: null,
    rightSidebarMode: 'agents',
    agentsSidebarPrev: null,
  })
  useAgentCanvasStore.setState({ nodes: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
  recordClaudeLaunch('pty-planner', false)
})

describe('AgentsPanel', () => {
  it('explains the panel when nothing is delegated yet', async () => {
    render(<AgentsPanel />)

    expect(await screen.findByText('No agents in use')).toBeTruthy()
  })

  it('renders a compact card per worker with status, model, elapsed and cost', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ model: 'gpt-6.1-sol', costUsd: 1 }),
        job({
          id: 'job-2',
          spec: 'Write the tests',
          status: 'blocked',
          seconds: 12,
          pendingApproval: {
            rpcId: 'rpc-1',
            kind: 'command',
            command: 'npm test',
            cwd: 'C:\\repo',
            reason: null,
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )
    render(<AgentsPanel />)

    expect(await screen.findByText('Refactor the parser')).toBeTruthy()
    expect(screen.getByText('No project')).toBeTruthy()
    expect(screen.getByText('gpt-6.1-sol')).toBeTruthy()
    expect(screen.getByText('1m 05s')).toBeTruthy()
    const card = screen.getByText('Refactor the parser').closest('article')
    expect(within(card!).getByText('$1.00')).toBeTruthy()
    expect(screen.getByText('Write the tests')).toBeTruthy()
  })

  it('answers a blocked worker and cancels a live one', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job(),
        job({
          id: 'job-2',
          spec: 'Write the tests',
          status: 'blocked',
          capabilities: {
            send: true,
            resume: true,
            steer: true,
            answer: true,
            readOnly: true,
            askForApproval: true,
            isolate: true,
          },
          pendingApproval: {
            rpcId: 'rpc-1',
            kind: 'command',
            command: 'npm test',
            cwd: null,
            reason: null,
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )
    render(<AgentsPanel />)
    await screen.findByText('Write the tests')

    fireEvent.click(screen.getByRole('button', { name: 'Approve once' }))
    await act(async () => {})
    expect(orchestratorAnswer).toHaveBeenCalledWith('job-2', 'accept')

    const runningCard = screen.getByText('Refactor the parser').closest('article')
    expect(runningCard).not.toBeNull()
    fireEvent.click(within(runningCard!).getByRole('button', { name: 'Stop' }))
    await act(async () => {})
    expect(orchestratorCancelJob).toHaveBeenCalledWith('job-1')
  })

  it('shows a question and sends the reply', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          id: 'job-2',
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
    render(<AgentsPanel />)
    expect(await screen.findByText('Which folder should I use?')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull()
    const send = screen.getByRole('button', { name: 'Send answer' })
    expect(send).toHaveProperty('disabled', true)
    fireEvent.change(screen.getByPlaceholderText('Write the answer'), {
      target: { value: 'the second one' },
    })
    fireEvent.click(send)
    await act(async () => {})
    expect(orchestratorReply).toHaveBeenCalledWith('job-2', 'q-1', 'the second one')
  })

  it('hides approval buttons when capabilities.answer is false', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          agent: 'cursor',
          status: 'blocked',
          capabilities: {
            send: true,
            resume: true,
            steer: false,
            answer: false,
            readOnly: true,
            askForApproval: false,
            isolate: true,
          },
          pendingApproval: {
            rpcId: 'rpc-1',
            kind: 'command',
            command: 'npm test',
            cwd: null,
            reason: null,
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )
    render(<AgentsPanel />)
    await screen.findByText('Refactor the parser')
    expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull()
    expect(
      screen.getByText(
        'This worker cannot take approval answers (not supported for its agent or state).',
      ),
    ).toBeTruthy()
  })

  it('scopes the list to the focused planner when one is in focus mode', async () => {
    const store = useProjectsStore.getState()
    const project = store.createProject({ name: 'App' })
    const terminal = store.createTerminal(project.id, {
      name: 'Planner',
      cwd: 'C:\\repo',
      firstTab: { type: 'claude', cwd: 'C:\\repo' },
    })
    useProjectsStore.setState((state) => ({
      projects: state.projects.map((p) => ({
        ...p,
        terminals: p.terminals.map((entry) =>
          entry.id === terminal.id
            ? { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, ptyId: 'pty-planner' })) }
            : entry,
        ),
      })),
    }))
    recordClaudeLaunch('pty-planner', true)
    useUiStore.setState({ focusedTerminalId: terminal.id })
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ plannerId: 'pty-planner', spec: 'Mine' }),
        job({ id: 'job-2', plannerId: 'pty-other', spec: 'Someone else' }),
      ]),
    )

    render(<AgentsPanel />)

    expect(await screen.findByText('Mine')).toBeTruthy()
    expect(screen.queryByText('Someone else')).toBeNull()
    expect(screen.getByRole('button', { name: 'This planner' }).getAttribute('aria-pressed')).toBe(
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(await screen.findByText('Someone else')).toBeTruthy()
  })

  it('labels external sessions in the registered project without a closed terminal warning', async () => {
    const store = useProjectsStore.getState()
    const lookup = vi.spyOn(git, 'gitExternalRepositoryRoot')
    let resolve!: (root: string) => void
    lookup.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    lookup.mockImplementation(async (path) => path)
    store.createProject({ name: 'Repo', defaultCwd: 'C:/repo' })
    store.createProject({ name: 'Other', defaultCwd: 'C:/other' })
    vi.mocked(orchestratorJobs).mockResolvedValue({
      ...snapshot([job({ plannerId: 'session-one', cwd: 'C:/other' })]),
      planners: [
        { id: 'session-one', label: 'Claude session', agent: 'claude', cwd: 'C:/repo-feature' },
      ],
    })
    render(<AgentsPanel />)
    expect(await screen.findByRole('region', { name: 'No project' })).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Other' })).toBeNull()
    await act(async () => resolve('C:/repo'))
    const repo = await screen.findByRole('region', { name: 'Repo' })
    const header = within(repo).getByRole('button', { name: /Claude session/ })
    expect(header).toHaveTextContent('Outside Onetho')
    expect(header).toHaveAttribute('title', 'Outside Onetho')
    expect(header).not.toHaveTextContent('Closed terminal')
    expect(header).not.toHaveAttribute(
      'title',
      'The terminal this planner ran in is no longer open',
    )
    expect(within(repo).getByText('Refactor the parser')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Other' })).toBeNull()
  })

  it('groups workers under their project and planner, with finished ones folded away', async () => {
    const store = useProjectsStore.getState()
    const project = store.createProject({ name: 'Billing' })
    const terminal = store.createTerminal(project.id, {
      name: 'Planner',
      cwd: 'C:\\billing',
      firstTab: { type: 'claude', cwd: 'C:\\billing' },
    })
    useProjectsStore.setState((state) => ({
      projects: state.projects.map((p) => ({
        ...p,
        terminals: p.terminals.map((entry) =>
          entry.id === terminal.id
            ? { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, ptyId: 'pty-billing' })) }
            : entry,
        ),
      })),
    }))
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ plannerId: 'pty-billing', spec: 'Live work' }),
        job({ id: 'job-2', plannerId: 'pty-billing', spec: 'Old work', status: 'done' }),
        job({ id: 'job-3', cwd: 'D:\\elsewhere', spec: 'Loose work' }),
      ]),
    )

    render(<AgentsPanel />)

    const billing = await screen.findByRole('region', { name: 'Billing' })
    expect(within(billing).getByText('Live work')).toBeTruthy()
    expect(within(billing).queryByText('Old work')).toBeNull()
    fireEvent.click(within(billing).getByRole('button', { name: /1 finished/ }))
    expect(within(billing).getByText('Old work')).toBeTruthy()

    const loose = screen.getByRole('region', { name: 'No project' })
    expect(within(loose).getByText('Loose work')).toBeTruthy()

    fireEvent.click(within(billing).getByRole('button', { expanded: true, name: /Billing/ }))
    expect(within(billing).queryByText('Live work')).toBeNull()
  })

  it('shows what a blocked worker is asking to run', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({
          status: 'blocked',
          pendingApproval: {
            rpcId: 'rpc-1',
            kind: 'command',
            command: 'npm run migrate',
            cwd: null,
            reason: null,
            askedAtMs: Date.now(),
          },
        }),
      ]),
    )

    render(<AgentsPanel />)

    expect(await screen.findByText('npm run migrate')).toBeTruthy()
    expect(screen.getByText('1 waiting on you')).toBeTruthy()
  })

  it('clears finished agents and resumes an interrupted one', async () => {
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ id: 'job-2', spec: 'Old work', status: 'interrupted', seconds: 7_000_000 })]),
    )
    render(<AgentsPanel />)
    const card = (await screen.findByText('Old work')).closest('article')
    expect(within(card!).queryByText(/\d+d \d+h/)).toBeNull()
    fireEvent.click(within(card!).getByRole('button', { name: 'Resume' }))
    await act(async () => {})
    expect(orchestratorRestart).toHaveBeenCalledWith('job-2')

    fireEvent.click(screen.getByRole('button', { name: 'Clear finished agents' }))
    await act(async () => {})
    expect(orchestratorClearFinished).toHaveBeenCalledWith(null)
  })

  it('shows why a restart was refused, including when the action is Resume', async () => {
    vi.mocked(orchestratorRestart).mockRejectedValue(new Error('restart_gained_write:reviewer'))
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([
        job({ id: 'job-2', spec: 'Review the parser', status: 'failed' }),
        job({ id: 'job-3', spec: 'Old work', status: 'interrupted' }),
      ]),
    )
    render(<AgentsPanel />)

    const failed = (await screen.findByText('Review the parser')).closest('article')
    fireEvent.click(within(failed!).getByRole('button', { name: 'Restart' }))
    await act(async () => {})
    expect(useUiStore.getState().toasts.at(-1)?.body).toBe(
      'Role reviewer can now write, and this work was read-only. Restore the role, or ask the planner for new work.',
    )

    const interrupted = screen.getByText('Old work').closest('article')
    fireEvent.click(within(interrupted!).getByRole('button', { name: 'Resume' }))
    await act(async () => {})
    expect(useUiStore.getState().toasts.at(-1)?.body).toBe(
      'Role reviewer can now write, and this work was read-only. Restore the role, or ask the planner for new work.',
    )
  })

  it('shows the restart error when the refusal is not the write check', async () => {
    vi.mocked(orchestratorRestart).mockRejectedValue(new Error('unknown role gone'))
    vi.mocked(orchestratorJobs).mockResolvedValue(
      snapshot([job({ id: 'job-2', spec: 'Review the parser', status: 'failed' })]),
    )
    render(<AgentsPanel />)

    const card = (await screen.findByText('Review the parser')).closest('article')
    fireEvent.click(within(card!).getByRole('button', { name: 'Restart' }))
    await act(async () => {})
    expect(useUiStore.getState().toasts.at(-1)?.body).toBe('unknown role gone')
  })
})
