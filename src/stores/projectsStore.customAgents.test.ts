import { beforeEach, describe, expect, it, vi } from 'vitest'

import { relaunchAgentPty } from '../lib/agentRelaunch'
import { customAgentTab } from '../lib/projectCustomAgents'
import { gitExternalRepositoryRoot, gitInit, listenEventBus, worktreeProvision } from '../lib/tauri'
import { getProjectRepoRoot } from '../lib/terminalFactory'
import { EMPTY_PROJECTS_FILE, type Project, type SubTab } from '../lib/types'
import { useProjectsStore } from './projectsStore'
import { migrate } from './projectsStore.migrations'
import { useSchedulerStore } from './schedulerStore'

vi.mock('../lib/agentRelaunch', () => ({ relaunchAgentPty: vi.fn(async () => ({ args: [] })) }))
vi.mock('../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/tauri')>()),
  listenEventBus: vi.fn(async () => () => {}),
  publishEvent: vi.fn(async () => {}),
  getSchedulerTasks: vi.fn(async () => []),
  worktreeProvision: vi.fn(async () => ({ path: 'D:/worktree' })),
  gitInit: vi.fn(async () => undefined),
  gitExternalRepositoryRoot: vi.fn(async (path: string) => path),
}))

const UUID = '11111111-1111-4111-8111-111111111111'
const store = () => useProjectsStore.getState()
const projectById = (id: string) => store().projects.find((project) => project.id === id)!

beforeEach(() => {
  vi.mocked(relaunchAgentPty).mockClear()
  vi.mocked(worktreeProvision).mockReset()
  vi.mocked(worktreeProvision).mockImplementation(async () => ({ path: 'D:/worktree' }))
  vi.mocked(gitInit).mockClear()
  vi.mocked(gitExternalRepositoryRoot).mockReset()
  vi.mocked(gitExternalRepositoryRoot).mockImplementation(async (path: string) => path)
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: false })
})

/** A project with one custom agent and a tab opened from it. */
function projectWithTab(command = `claude --resume ${UUID} --model opus`) {
  const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
  const agent = store().addProjectCustomAgent(project.id, { label: 'Opus', command })!
  const terminal = store().createTerminal(project.id, {
    name: 'Opus',
    cwd: 'D:/repo',
    firstTab: { cwd: 'D:/repo', ...customAgentTab(agent)! },
  })
  return { project, agent, terminal }
}

describe('project custom agents in the store', () => {
  it('adds an agent to one project only', () => {
    const other = store().createProject({ name: 'Other' })
    const { project, agent } = projectWithTab()

    expect(projectById(project.id).customAgents).toEqual([agent])
    expect(projectById(other.id)).not.toHaveProperty('customAgents')
  })

  it('refuses an invalid entry, on creation and on edit', () => {
    const { project, agent } = projectWithTab()

    expect(store().addProjectCustomAgent(project.id, { label: 'X', command: 'a | b' })).toBeNull()
    expect(store().addProjectCustomAgent('gone', { label: 'X', command: 'claude' })).toBeNull()
    expect(store().updateProjectCustomAgent(project.id, agent.id, { label: ' ' })).toBe(false)
    expect(projectById(project.id).customAgents).toEqual([agent])
  })

  it('duplicates an agent next to the original, under its own id', () => {
    const { project, agent } = projectWithTab()
    const last = store().addProjectCustomAgent(project.id, { label: 'Dev', command: 'npm run dev' })

    const copy = store().duplicateProjectCustomAgent(project.id, agent.id)!

    expect(copy).toEqual({ ...agent, id: copy.id, label: 'Opus (2)' })
    expect(copy.id).not.toBe(agent.id)
    expect(projectById(project.id).customAgents).toEqual([agent, copy, last])
  })

  it('leaves open tabs alone when the agent is edited and deleted', () => {
    const { project, agent } = projectWithTab()
    const before = projectById(project.id).terminals

    expect(
      store().updateProjectCustomAgent(project.id, agent.id, {
        command: 'codex',
        cwd: 'D:/elsewhere',
      }),
    ).toBe(true)
    expect(projectById(project.id).customAgents).toEqual([
      { ...agent, command: 'codex', cwd: 'D:/elsewhere' },
    ])
    expect(projectById(project.id).terminals).toEqual(before)

    store().removeProjectCustomAgent(project.id, agent.id)
    expect(projectById(project.id).customAgents).toEqual([])
    expect(projectById(project.id).terminals).toEqual(before)
  })

  it('keeps the project folder for an existing shell but moves it for a new shell', () => {
    const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
    const cwd = 'D:/elsewhere'
    const view = store().createTerminal(project.id, {
      name: 'Existing shell',
      cwd,
      firstTab: { type: 'shell', cwd, ptyId: 'orchestrator-shell-1' },
    })
    expect(view.tabs[0].ptyId).toBe('orchestrator-shell-1')
    expect(view.cwd).toBe(cwd)
    expect(projectById(project.id).defaultCwd).toBe('D:/repo')
    store().createTerminal(project.id, { name: 'New shell', cwd, firstTab: { type: 'shell', cwd } })
    expect(projectById(project.id).defaultCwd).toBe(cwd)
  })

  it.each([
    ['keeps the folder of the project for a custom agent', 'claude --model opus', 'D:/repo'],
    ['moves it for a built-in agent, as before', null, 'D:/elsewhere'],
  ])('%s', async (_name, command, expected) => {
    const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
    const tab = command ? customAgentTab({ id: 'a1', command })! : { type: 'claude' as const }

    const terminal = await store().createAgentTerminal(project.id, {
      name: 'Claude',
      cwd: 'D:/elsewhere',
      firstTab: { cwd: 'D:/elsewhere', ...tab },
    })

    expect(terminal.cwd).toBe('D:/elsewhere')
    expect(projectById(project.id).defaultCwd).toBe(expected)
  })

  it('copies the launch into every kind of new tab', async () => {
    const { project, agent, terminal } = projectWithTab('claude agents --cwd .')
    const tab = customAgentTab(agent)!
    const expected = { agentId: agent.id, command: 'claude' }

    const subTab = store().createSubTab(project.id, terminal.id, { cwd: 'D:/repo', ...tab })
    const created = await store().createAgentTerminal(project.id, {
      name: 'Agents',
      cwd: 'D:/repo',
      firstTab: { cwd: 'D:/repo', ...tab },
    })

    expect(terminal.tabs[0].customLaunch).toEqual(expected)
    expect(subTab.customLaunch).toEqual(expected)
    expect(created.tabs[0].customLaunch).toEqual(expected)
  })

  it('forgets the typed session when the tab moves to another folder', async () => {
    const { project, agent, terminal } = projectWithTab()
    store().setSubTabPtyId(project.id, terminal.id, terminal.activeTabId, 'pty-1')

    const result = await store().relocateMergeAgentTerminal(project.id, terminal.id, {
      keepSession: false,
    })

    expect(result).toEqual({ ok: true })
    expect(relaunchAgentPty).toHaveBeenCalledWith(
      expect.objectContaining({
        extraArgs: ['--model', 'opus'],
        cwd: 'D:/worktree',
        customLaunch: { agentId: agent.id },
      }),
    )
    // Stored too, so that the next restart does not bring the old conversation back.
    expect(projectById(project.id).terminals[0].tabs[0]).toMatchObject({
      extraArgs: ['--model', 'opus'],
      cwd: 'D:/worktree',
      sessionId: undefined,
    })
  })
})

describe('Onetho task folders', () => {
  const root = 'D:/repo'
  const modes = ['gitWorktree', 'localCopy'] as const

  it.each(modes)('keeps the project folder on a scheduled %s task', (mode) => {
    const project = store().createProject({ name: 'Repo', defaultCwd: root })
    store().setWorktreeMode(project.id, mode)
    const cwd = root + '/.alethe/worktrees/' + mode
    const stop = useSchedulerStore.getState().initListener()
    try {
      const notify = vi.mocked(listenEventBus).mock.calls.at(-1)![0]
      notify({
        event_type: 'AgentSpawnRequested',
        timestamp_ms: 0,
        correlation_id: 'test',
        task_id: project.id,
        agent_id: mode,
        data: { task_id: mode, worktree_path: cwd, task_title: 'Task' },
      })
      expect(projectById(project.id).terminals[0].cwd).toBe(cwd)
      expect(projectById(project.id).defaultCwd).toBe(root)
    } finally {
      stop()
    }
  })

  describe.each(modes)('%s', (mode) => {
    it.each([
      ['review', 'claude', { ephemeralUtility: true }],
      ['pr-review', 'claude', {}],
      ['test', 'shell', { ephemeralUtility: true }],
      ['manual', 'claude', {}],
    ] as const)('opens %s in the task folder without moving the project', (name, type, flags) => {
      const project = store().createProject({ name: 'Repo', defaultCwd: root })
      store().setWorktreeMode(project.id, mode)
      const cwd = root + '/.alethe/worktrees/' + mode
      const terminal = store().createTerminal(project.id, {
        name,
        cwd,
        firstTab: { type, cwd, ...(name === 'manual' ? {} : { initialInput: 'Task' }) },
        ...flags,
      })
      expect(terminal).toMatchObject({ cwd, tabs: [{ cwd }] })
      expect(projectById(project.id).defaultCwd).toBe(root)
    })
  })

  it.each(['conflict', 'retry'])('keeps the project folder during merge %s', (name) => {
    const project = store().createProject({ name: 'Repo', defaultCwd: root })
    const cwd = 'D:\\repo\\.alethe\\merge-envs\\task'
    const terminal = store().createTerminal(project.id, {
      name,
      cwd,
      firstTab: { type: 'claude', cwd, initialInput: name },
      ephemeralConflictAgent: true,
    })
    expect(terminal.cwd).toBe(cwd)
    expect(projectById(project.id).defaultCwd).toBe(root)
  })

  // The outside sessions switch shows this folder as a copy and refuses to connect it.
  it('does not guess the repository of an unmarked local copy', () => {
    const project = store().createProject({ name: 'Repo' })
    const cwd = root + '/.alethe/worktrees/copy'
    store().createTerminal(project.id, { name: 'Copy', cwd, firstTab: { type: 'claude', cwd } })
    const current = projectById(project.id)
    expect(current.defaultCwd).toBeFalsy()
    expect(getProjectRepoRoot(current)).toBe(cwd)
  })
})

describe('a new session in a project with automatic worktrees', () => {
  async function open(tab: Pick<SubTab, 'type' | 'extraArgs' | 'customLaunch'>) {
    const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
    store().setAutoWorktree(project.id, true)
    return store().createAgentTerminal(project.id, {
      name: 'Claude',
      cwd: 'D:/repo',
      firstTab: { cwd: 'D:/repo', ...tab },
    })
  }
  const custom = (command: string) => customAgentTab({ id: 'a1', command })!

  it.each([
    `claude --resume ${UUID}`,
    'claude --continue',
    'claude --from-pr 12',
    'codex resume --last',
  ])('opens %j in the folder where its conversation lives', async (command) => {
    const terminal = await open(custom(command))

    expect(worktreeProvision).not.toHaveBeenCalled()
    expect(terminal.worktreeAgentId).toBeUndefined()
    expect(terminal).toMatchObject({ cwd: 'D:/repo', tabs: [{ cwd: 'D:/repo' }] })
  })

  // The folder above may not be a repository, and `gitInit` would create one there.
  it('never leaves a repository the user keeps under a task folder path', async () => {
    const cwd = 'D:/Lab/.alethe/worktrees/Client'
    const project = store().createProject({ name: 'Client', defaultCwd: cwd })
    store().createTerminal(project.id, { name: 'Shell', cwd, firstTab: { type: 'shell', cwd } })
    store().setAutoWorktree(project.id, true)

    await store().createAgentTerminal(project.id, {
      name: 'Claude',
      cwd,
      firstTab: { type: 'claude', cwd },
    })

    expect(vi.mocked(gitInit).mock.calls).toEqual([[cwd]])
    expect(worktreeProvision).toHaveBeenCalledWith(cwd, expect.any(String), 'gitWorktree')
  })

  it.each(['gitWorktree', 'localCopy'] as const)(
    'opens a %s session in the path the provisioner returns',
    async (mode) => {
      const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
      store().setAutoWorktree(project.id, true)
      store().setWorktreeMode(project.id, mode)
      vi.mocked(worktreeProvision).mockResolvedValueOnce({
        agentId: 'cl-1',
        path: `D:/repo/.alethe/worktrees/${mode}`,
        branch: 'alethe/agent-cl-1',
        mode,
        createdAt: 0,
      })

      const terminal = await store().createAgentTerminal(project.id, {
        name: 'Claude',
        cwd: 'D:/repo',
        firstTab: { type: 'claude', cwd: 'D:/repo' },
      })

      expect(worktreeProvision).toHaveBeenCalledWith('D:/repo', expect.any(String), mode)
      expect(terminal.cwd).toBe(`D:/repo/.alethe/worktrees/${mode}`)
      expect(terminal.tabs[0].cwd).toBe(`D:/repo/.alethe/worktrees/${mode}`)
    },
  )

  it('never initialises a repository above a project stored under a task folder', async () => {
    const cwd = 'D:/Lab/.alethe/worktrees/Client'
    const project = store().createProject({ name: 'Client' })
    store().setAutoWorktree(project.id, true)
    vi.mocked(worktreeProvision).mockImplementation(async (repo, agentId, mode) => ({
      agentId,
      path: `${repo}/.alethe/worktrees/${agentId}`,
      branch: `alethe/agent-${agentId}`,
      mode,
      createdAt: 0,
    }))
    await store().createAgentTerminal(project.id, {
      name: 'Claude',
      cwd,
      firstTab: { type: 'claude', cwd },
    })
    vi.mocked(gitInit).mockClear()
    vi.mocked(worktreeProvision).mockClear()
    vi.mocked(gitExternalRepositoryRoot).mockResolvedValue(null)

    await store().createAgentTerminal(project.id, {
      name: 'Claude 2',
      cwd,
      firstTab: { type: 'claude', cwd },
    })

    expect(gitInit).not.toHaveBeenCalled()
    expect(worktreeProvision).not.toHaveBeenCalled()
  })

  it('provisions from an existing deduced repository without calling gitInit', async () => {
    const cwd = 'D:/Lab/.alethe/worktrees/Client'
    const project = store().createProject({ name: 'Client', defaultCwd: cwd })
    store().setAutoWorktree(project.id, true)
    vi.mocked(worktreeProvision).mockImplementation(async (repo, agentId, mode) => ({
      agentId,
      path: `${repo}/.alethe/worktrees/${agentId}`,
      branch: `alethe/agent-${agentId}`,
      mode,
      createdAt: 0,
    }))
    await store().createAgentTerminal(project.id, {
      name: 'Claude',
      cwd,
      firstTab: { type: 'claude', cwd },
    })
    useProjectsStore.setState({
      projects: store().projects.map((entry) =>
        entry.id === project.id ? { ...entry, defaultCwd: undefined } : entry,
      ),
    })
    vi.mocked(gitInit).mockClear()
    vi.mocked(worktreeProvision).mockClear()
    vi.mocked(gitExternalRepositoryRoot).mockImplementation(async (path: string) =>
      path === 'D:/Lab' ? 'D:/Lab' : path,
    )

    await store().createAgentTerminal(project.id, {
      name: 'Claude 2',
      cwd,
      firstTab: { type: 'claude', cwd },
    })

    expect(gitExternalRepositoryRoot).toHaveBeenCalledWith('D:/Lab')
    expect(gitInit).not.toHaveBeenCalled()
    expect(worktreeProvision).toHaveBeenCalledWith('D:/Lab', expect.any(String), 'gitWorktree')
  })

  it.each([
    ['a custom agent that starts its own conversation', custom('claude --model opus')],
    // Only a custom tab honors typed session arguments, so a built-in one is isolated anyway.
    ['a built-in agent', { type: 'claude', extraArgs: ['--resume', UUID] }],
  ])('still isolates %s', async (_name, tab) => {
    const terminal = await open(tab)

    expect(worktreeProvision).toHaveBeenCalledTimes(1)
    expect(terminal.worktreeAgentId).toBeTruthy()
    expect(terminal).toMatchObject({ cwd: 'D:/worktree', tabs: [{ cwd: 'D:/worktree' }] })
  })
})

describe('importing a project file', () => {
  const importProject = (extra: Record<string, unknown>) => {
    const source = store().createProject({ name: 'Source' })
    const imported = store().importProjectFromFile({ ...source, ...extra } as Project)
    return projectById(imported.id)
  }

  it('cleans the custom agents right away', () => {
    const good = { id: 'a1', label: 'Opus', command: 'claude --model opus' }
    const bad = { id: 'a2', label: 'Bad', command: 'a & b' }
    expect(importProject({ customAgents: [good, bad] }).customAgents).toEqual([good])
  })

  it('adds nothing to a file without the field', () => {
    expect(importProject({})).not.toHaveProperty('customAgents')
  })
})

describe('loading project custom agents', () => {
  const load = (project: Record<string, unknown>) =>
    migrate({
      ...structuredClone(EMPTY_PROJECTS_FILE),
      projects: [{ id: 'p1', name: 'Repo', groupId: null, terminals: [], ...project }],
    }).projects[0]

  it('adds nothing to a project saved without the field', () => {
    expect(load({})).not.toHaveProperty('customAgents')
  })

  it('cleans invalid entries on every load', () => {
    const good = { id: 'a1', label: 'Opus', command: 'claude --model opus' }
    const bad = { id: 'a2', label: 'Bad', command: 'a & b' }
    expect(load({ customAgents: [good, bad, 'x'] }).customAgents).toEqual([good])
    expect(load({ customAgents: 'broken' }).customAgents).toEqual([])
  })
})

describe('syncing a project from another machine', () => {
  it('keeps the local custom agents', () => {
    const { project, agent } = projectWithTab()

    store().applyProjectMergePlan({
      updates: [{ id: project.id, patch: { name: 'Renamed elsewhere' } }],
      creates: [],
    })

    expect(projectById(project.id)).toMatchObject({
      name: 'Renamed elsewhere',
      customAgents: [agent],
    })
  })
})
