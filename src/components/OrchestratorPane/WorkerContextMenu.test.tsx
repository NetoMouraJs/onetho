import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OrchestratorJob } from '../../lib/tauri/orchestrator'
import { WorkerContextMenu } from './WorkerContextMenu'

function job(overrides: Partial<OrchestratorJob>): OrchestratorJob {
  return {
    id: 'job-07',
    plannerId: 'pty-1',
    agent: 'codex',
    runId: 'run-03',
    runLabel: 'fix the parser',
    spec: 'Make the parser accept trailing commas.',
    cwd: 'C:\\repo',
    status: 'running',
    threadId: 'thread-1',
    outcome: null,
    routing: null,
    seconds: 12,
    plan: [],
    tokens: null,
    costUsd: null,
    quota: null,
    worktree: null,
    pendingApproval: null,
    hasDiff: false,
    summary: '',
    ...overrides,
  }
}

function openMenu(worker: OrchestratorJob, onClearFinishedSubagents?: () => void) {
  const handlers = {
    onOpen: vi.fn(),
    onStop: vi.fn(),
    onRestart: vi.fn(),
    onRemoveSubagent: vi.fn(),
    onClose: vi.fn(),
  }
  render(
    <WorkerContextMenu
      job={worker}
      x={10}
      y={20}
      {...handlers}
      onClearFinishedSubagents={onClearFinishedSubagents}
    />,
  )
  const labels = screen.getAllByRole('menuitem').map((item) => item.textContent)
  return { handlers, labels }
}

afterEach(cleanup)

// Right-clicking a worker on the board or in the Executions list (#242).
describe('WorkerContextMenu', () => {
  it('offers open, stop and restart for a delegated worker that is still running', () => {
    const { handlers, labels } = openMenu(job({ status: 'running' }))
    expect(labels).toEqual(['Open', 'Stop', 'Restart'])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }))
    expect(handlers.onStop).toHaveBeenCalledWith('job-07')
    expect(handlers.onClose).toHaveBeenCalled()
  })

  it('only restarts and opens a delegated worker that already ended', () => {
    for (const status of ['done', 'failed', 'cancelled', 'released', 'interrupted'] as const) {
      const { labels } = openMenu(job({ status }))
      expect(labels).toEqual(['Open', 'Restart'])
      cleanup()
    }
  })

  it('only opens a subagent or shell that runs inside the planner', () => {
    const { handlers, labels } = openMenu(job({ status: 'running', native: true }))
    expect(labels).toEqual(['Open'])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }))
    expect(handlers.onOpen).toHaveBeenCalledWith('job-07')
  })

  it('removes a finished subagent and clears the finished ones (#110)', () => {
    const finished = job({ id: 'subagent:a1', status: 'done', native: true })
    const clear = vi.fn()
    const { handlers, labels } = openMenu(finished, clear)
    expect(labels).toEqual(['Open', 'Remove', 'Clear finished subagents'])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
    expect(handlers.onRemoveSubagent).toHaveBeenCalledWith('subagent:a1')
    expect(clear).not.toHaveBeenCalled()
    cleanup()

    openMenu(finished, clear)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear finished subagents' }))
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('keeps a running subagent but can clear its finished siblings', () => {
    const { labels } = openMenu(job({ status: 'running', native: true }), vi.fn())
    expect(labels).toEqual(['Open', 'Clear finished subagents'])
  })

  it('never offers the subagent actions for a delegated worker', () => {
    const { labels } = openMenu(job({ status: 'done' }), vi.fn())
    expect(labels).toEqual(['Open', 'Restart'])
  })

  it('restarts the worker it was opened on', () => {
    const { handlers } = openMenu(job({ status: 'failed' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restart' }))
    expect(handlers.onRestart).toHaveBeenCalledWith('job-07')
  })
})
