import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { groupAgentJobs, NO_PROJECT_KEY, projectForCwd, sumJobCost } from './agentsPanelGroups'
import {
  externalProjectFor,
  useExternalProjectView,
  useExternalRepositoryRoots,
} from './externalPlannerProject'
import * as git from './tauri/git'
import type { OrchestratorJob } from './tauri/orchestrator'
import type { Project, Terminal } from './types'

function terminal(id: string, cwd: string, ptyId: string | null): Terminal {
  return {
    id,
    name: id,
    cwd,
    tabs: [{ id: `${id}-tab`, type: 'claude', name: id, cwd, ptyId }],
    activeTabId: `${id}-tab`,
    disabled: false,
    laneVisible: true,
    lastUsedAt: 0,
  } as Terminal
}

function project(id: string, cwd: string, terminals: Terminal[] = []): Project {
  return {
    id,
    name: id,
    groupId: null,
    defaultCwd: cwd,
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
    cwd: '',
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

describe('projectForCwd', () => {
  it('picks the deepest project root that contains the path', () => {
    const outer = project('outer', 'C:\\repo')
    const inner = project('inner', 'C:\\repo\\packages\\api')
    expect(projectForCwd([outer, inner], 'c:/repo/packages/api/src')?.id).toBe('inner')
    expect(projectForCwd([outer, inner], 'C:\\repo\\docs')?.id).toBe('outer')
  })

  it('does not match a sibling folder that only shares a prefix', () => {
    expect(projectForCwd([project('repo', 'C:\\repo')], 'C:\\repo-two')).toBeNull()
  })
})

describe('groupAgentJobs', () => {
  it('keeps the published project through repeated errors without notifying consumers', async () => {
    vi.useFakeTimers()
    const projects = [project('outer', 'C:/work')]
    const session = {
      id: 'session-missing',
      label: 'External',
      agent: 'claude',
      cwd: 'C:/work/deleted',
    }
    const work = job({ plannerId: session.id, cwd: 'C:/other' })
    let sessionLookups = 0
    const lookup = vi.spyOn(git, 'gitExternalRepositoryRoot').mockImplementation(async (path) => {
      if (path !== session.cwd) return null
      sessionLookups += 1
      if (sessionLookups === 1) throw new Error('missing worktree')
      return null
    })
    const render = vi.fn(() => {
      const roots = useExternalRepositoryRoots(projects, [session])
      return { roots, owner: externalProjectFor(projects, session, work.cwd, roots)?.id }
    })
    const view = renderHook(render)
    try {
      await act(async () => {})
      expect(view.result.current.owner).toBeUndefined()
      render.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(lookup.mock.calls.filter(([path]) => path === session.cwd)).toHaveLength(2)
      const previous = view.result.current.roots
      expect(view.result.current.owner).toBe('outer')
      render.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000)
      })
      expect(lookup.mock.calls.filter(([path]) => path === session.cwd)).toHaveLength(2)
      expect(view.result.current.roots).toBe(previous)
      expect(view.result.current.owner).toBe('outer')
      expect(render).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('stops retrying unused folders and resumes on the next consumer', async () => {
    vi.useFakeTimers()
    const session = { id: 'session-unused', label: 'External', agent: 'claude', cwd: 'C:/gone' }
    const lookup = vi
      .spyOn(git, 'gitExternalRepositoryRoot')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue('C:/gone')
    const useRoots = () => useExternalRepositoryRoots([], [session])
    const first = renderHook(useRoots)
    const second = renderHook(useRoots)
    try {
      await act(async () => {})
      expect(lookup).toHaveBeenCalledTimes(1)
      first.unmount()
      second.unmount()
      expect(vi.getTimerCount()).toBe(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000)
      })
      expect(lookup).toHaveBeenCalledTimes(1)
      const resumed = renderHook(useRoots)
      expect(resumed.result.current.get(session.cwd)).toBeUndefined()
      await act(async () => {})
      expect(lookup).toHaveBeenCalledTimes(2)
      expect(resumed.result.current.get(session.cwd)).toBe('C:/gone')
      resumed.unmount()
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('keeps the assigned project while a newly added project is still pending', async () => {
    const main = project('main', 'C:/app')
    const added = project('added', 'C:/app/sub')
    const session = { id: 'session-new', label: 'External', agent: 'claude', cwd: 'C:/app/sub/src' }
    let resolve!: (root: string) => void
    const delayed = new Promise<string>((done) => {
      resolve = done
    })
    const lookup = vi
      .spyOn(git, 'gitExternalRepositoryRoot')
      .mockImplementation(async (path) => (path === added.defaultCwd ? delayed : 'C:/app'))
    const view = renderHook(
      (projects: Project[]) => {
        const owner = useExternalProjectView(projects, [session])
        return owner(session, 'C:/other')?.id
      },
      { initialProps: [main] },
    )
    try {
      await act(async () => {})
      expect(view.result.current).toBe('main')
      view.rerender([main, added])
      expect(lookup).toHaveBeenCalledWith(added.defaultCwd)
      expect(view.result.current).toBe('main')
      await act(async () => resolve('C:/app'))
      expect(view.result.current).toBe('added')
    } finally {
      view.unmount()
      vi.restoreAllMocks()
    }
  })

  it('uses the folder after a Git error and retries once after 30 seconds', async () => {
    vi.useFakeTimers()
    const projects = [project('outer', 'C:/retry-base'), project('main', 'C:/retry-base/app')]
    const session = {
      id: 'session-retry',
      label: 'External',
      agent: 'claude',
      cwd: 'C:/retry-base/retry',
    }
    const work = job({ plannerId: session.id, cwd: 'C:/other' })
    let resolve!: (root: string) => void
    const delayed = new Promise<string>((done) => {
      resolve = done
    })
    const lookup = vi
      .spyOn(git, 'gitExternalRepositoryRoot')
      .mockRejectedValueOnce(new Error('drive unavailable'))
      .mockImplementation(async (path) =>
        path === 'C:/retry-base/app' ? delayed : path === session.cwd ? 'C:/retry-base/app' : null,
      )
    const view = renderHook(() => {
      const owner = useExternalProjectView(projects, [session])
      return groupAgentJobs([work], projects, [session], null, owner)[0].key
    })
    try {
      await act(async () => {})
      expect(view.result.current).toBe('\u0000project')
      view.rerender()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(29_999)
      })
      expect(lookup).toHaveBeenCalledTimes(3)
      expect(lookup).toHaveBeenCalledWith('C:/retry-base/app')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(view.result.current).toBe('\u0000project')
      await act(async () => resolve('C:/retry-base/app'))
      expect(view.result.current).toBe('main')
      expect(lookup.mock.calls.filter(([path]) => path === session.cwd)).toHaveLength(2)
      view.rerender()
      expect(lookup).toHaveBeenCalledTimes(4)
    } finally {
      view.unmount()
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('prefers the repository over a containing folder and waits for all relevant roots', () => {
    const outer = project('outer', 'C:/work')
    const main = project('main', 'C:/work/app')
    const nested = project('nested', 'C:/work/app/sub')
    const other = project('other', 'C:/other')
    const projects = [outer, nested, main, other]
    const session = {
      id: 'session-one',
      label: 'External',
      agent: 'claude',
      cwd: 'C:/work/app-feature',
    }
    const work = job({ plannerId: session.id, cwd: 'C:/other' })
    const roots = new Map<string, string | null>([
      ['C:/work', null],
      ['C:/work/app', 'C:/work/app'],
      ['C:/work/app/sub', 'C:/work/app'],
      ['C:/other', 'C:/other'],
    ])
    const owner = (cwd: string) =>
      externalProjectFor(projects, { ...session, cwd }, work.cwd, roots)?.id ?? NO_PROJECT_KEY

    expect(owner(session.cwd)).toBe(NO_PROJECT_KEY)
    roots.set(session.cwd, 'c:/WORK/app')
    roots.delete(main.defaultCwd!)
    expect(owner(session.cwd)).toBe(NO_PROJECT_KEY)
    roots.set('C:/work/app', 'C:/work/app')
    expect(owner(session.cwd)).toBe('main')
    roots.set('C:/work/app/sub/src', 'C:/work/app')
    expect(owner('C:/work/app/sub/src')).toBe('nested')
    roots.set('C:/work/unrelated', 'C:/unrelated')
    expect(owner('C:/work/unrelated')).toBe('outer')
    roots.set('C:/linked', null)
    expect(owner('C:/linked')).toBe('other')
  })

  it('buckets by the planner terminal first and by cwd when the planner is unknown', () => {
    const app = project('app', 'C:\\app', [terminal('t1', 'C:\\app', 'pty-1')])
    const web = project('web', 'C:\\web')
    const groups = groupAgentJobs(
      [
        job({ id: 'a', plannerId: 'pty-1', cwd: 'C:\\web' }),
        job({ id: 'b', plannerId: 'pty-gone', cwd: 'C:\\web\\src' }),
        job({ id: 'c', cwd: 'D:\\nowhere' }),
      ],
      [app, web],
      [{ id: 'pty-gone', label: 'Old planner', agent: 'codex' }],
      null,
    )

    expect(groups.map((group) => group.key)).toEqual(['app', 'web', NO_PROJECT_KEY])
    expect(groups[0].planners[0].terminal?.id).toBe('t1')
    expect(groups[0].planners[0].agent).toBe('claude')
    expect(groups[1].planners[0].label).toBe('Old planner')
    expect(groups[1].planners[0].agent).toBe('codex')
  })

  it('puts the active project first and splits finished work from live work', () => {
    const groups = groupAgentJobs(
      [
        job({ id: 'a', cwd: 'C:\\a' }),
        job({ id: 'b', cwd: 'C:\\b', status: 'done' }),
        job({ id: 'c', cwd: 'C:\\b', status: 'blocked' }),
        job({ id: 'd', cwd: 'C:\\b', status: 'queued' }),
      ],
      [project('a', 'C:\\a'), project('b', 'C:\\b')],
      [],
      'b',
    )

    expect(groups.map((group) => group.key)).toEqual(['b', 'a'])
    const planner = groups[0].planners[0]
    expect(planner.active.map((entry) => entry.id)).toEqual(['c', 'd'])
    expect(planner.finished.map((entry) => entry.id)).toEqual(['b'])
    expect(groups[0].waiting).toBe(1)
    expect(groups[1].running).toBe(1)
  })
})

describe('sumJobCost', () => {
  it('is null when no worker reports a price', () => {
    expect(sumJobCost([job({}), job({ id: 'b' })])).toBeNull()
    expect(
      sumJobCost([job({ costUsd: 0.5 }), job({ id: 'b', costUsd: 1 }), job({ id: 'c' })]),
    ).toBe(1.5)
  })
})
