import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  GitRepositoryStatus,
  OrchestratorJob,
  OrchestratorSnapshot,
  WorktreeInfo,
} from '../../lib/tauri'
import { EMPTY_PROJECTS_FILE } from '../../lib/types'
import { useMergeStore } from '../../stores/mergeStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import styles from './EditProjectModal.module.css'

const tauri = vi.hoisted(() => ({
  worktreeList: vi.fn(),
  gitListBranches: vi.fn(),
  detectProjectStack: vi.fn(),
  gitStatus: vi.fn(),
  worktreeRemove: vi.fn(),
  orchestratorJobs: vi.fn(),
  worktreePendingChanges: vi.fn(),
}))

vi.mock('../../lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tauri')>()
  return { ...actual, ...tauri }
})

const dialog = vi.hoisted(() => ({
  confirmAction: vi.fn(),
}))

vi.mock('../../lib/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/dialog')>()
  return { ...actual, confirmAction: dialog.confirmAction }
})

vi.mock('../../lib/terminalLifecycle', () => ({ cleanupPtys: vi.fn() }))

import { EditProjectModal } from './EditProjectModal'

const REPO = 'C:\\repo'
const WORKTREE_PATH = 'C:\\repo\\.alethe\\worktrees\\coder'
const AGENT_ID = 'coder'

const TAB_LABELS = ['Focus', 'Agents', 'MCP & skills', 'Worktrees', 'Merge'] as const

const cleanStatus = (): GitRepositoryStatus => ({
  repoRoot: WORKTREE_PATH,
  branch: 'feat',
  detached: false,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  untracked: [],
  conflicts: [],
})

const dirtyStatus = (): GitRepositoryStatus => ({
  ...cleanStatus(),
  changes: [{ path: 'src/a.ts', originalPath: null, status: 'modified' }],
  untracked: [{ path: 'notes.md', originalPath: null, status: 'untracked' }],
})

const worktree = (): WorktreeInfo => ({
  agentId: AGENT_ID,
  path: WORKTREE_PATH,
  branch: 'feat',
  mode: 'gitWorktree',
  createdAt: 1,
})

const job = (patch: Partial<OrchestratorJob> = {}): OrchestratorJob => ({
  id: 'job-17',
  plannerId: 'planner-1',
  agent: 'codex',
  runId: 'run-1',
  runLabel: null,
  rules: null,
  spec: 'Do the thing',
  cwd: WORKTREE_PATH,
  status: 'running',
  threadId: null,
  outcome: null,
  seconds: 1,
  plan: [],
  tokens: null,
  costUsd: null,
  quota: null,
  routing: null,
  worktree: WORKTREE_PATH,
  role: 'coder',
  model: null,
  effort: null,
  readOnly: false,
  pendingApproval: null,
  hasDiff: false,
  summary: '',
  ...patch,
})

const snapshotOf = (...jobs: OrchestratorJob[]): OrchestratorSnapshot => ({
  jobs,
  planners: [],
  running: jobs.filter((entry) => entry.status === 'running').length,
  queued: jobs.filter((entry) => entry.status === 'queued').length,
  concurrencyLimit: 4,
  shells: [],
  roles: [],
})

function setupProject(opts?: {
  name?: string
  mergePostAction?: 'relocateToNewBranch' | 'relocateKeepSession' | 'closeTerminal'
  validationCommands?: string[]
}) {
  const store = useProjectsStore.getState()
  const project = store.createProject({ name: opts?.name ?? 'App', defaultCwd: REPO })
  store.createTerminal(project.id, {
    name: 'Shell',
    cwd: REPO,
    firstTab: { type: 'shell', cwd: REPO },
  })
  if (opts?.mergePostAction) store.setMergePostAction(project.id, opts.mergePostAction)
  if (opts?.validationCommands) store.setValidationCommands(project.id, opts.validationCommands)
  return project.id
}

function openModal(projectId: string) {
  useUiStore.getState().openModal_('editProject', { projectId })
  return render(<EditProjectModal />)
}

async function openMergeTab() {
  fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Start merge' })).toBeEnabled())
}

async function openWorktreesTab() {
  fireEvent.click(screen.getByRole('button', { name: 'Worktrees' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Excluir' })).toBeInTheDocument())
}

beforeEach(() => {
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: false })
  useUiStore.getState().closeModal()
  useUiStore.setState({ toasts: [], notifications: [] })
  useMergeStore.setState({ phase: 'idle', error: null })
  tauri.worktreeList.mockReset().mockResolvedValue([worktree()])
  tauri.gitListBranches.mockReset().mockResolvedValue(['main', 'feat'])
  tauri.detectProjectStack.mockReset().mockResolvedValue({
    stack: 'unknown',
    hasFrontend: false,
    hasBackend: false,
    hasTauri: false,
    suggestedCommands: [],
  })
  tauri.gitStatus.mockReset().mockResolvedValue(cleanStatus())
  tauri.worktreeRemove.mockReset().mockResolvedValue(undefined)
  tauri.orchestratorJobs.mockReset().mockResolvedValue(snapshotOf())
  tauri.worktreePendingChanges.mockReset().mockResolvedValue([])
  dialog.confirmAction.mockReset().mockResolvedValue(true)
})

afterEach(cleanup)

describe('Edit project window tabs', () => {
  it('shows the five tabs with the classes that exist in the stylesheet', async () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'EditProjectModal.module.css'),
      'utf8',
    )
    expect(css).toMatch(/\.layout\b/)
    expect(css).toMatch(/\.nav\b/)
    expect(css).toMatch(/\.navItem\b/)
    expect(css).toMatch(/\.navItemActive\b/)
    expect(css).not.toMatch(/text-overflow:\s*ellipsis/)
    expect(styles.layout).toBeTruthy()
    expect(styles.nav).toBeTruthy()
    expect(styles.navItem).toBeTruthy()
    expect(styles.navItemActive).toBeTruthy()

    openModal(setupProject())

    const nav = screen.getByRole('navigation', { name: 'Project settings sections' })
    expect(nav.className).toContain(styles.nav)
    expect(nav.parentElement?.className).toContain(styles.layout)

    for (const label of TAB_LABELS) {
      const tab = screen.getByRole('button', { name: label })
      expect(tab.className).toContain(styles.navItem)
      expect(tab).toHaveTextContent(label)
    }
    expect(screen.getByRole('button', { name: 'Focus' }).className).toContain(styles.navItemActive)
    fireEvent.click(screen.getByRole('button', { name: 'MCP & skills' }))
    expect(screen.getByRole('button', { name: 'MCP & skills' }).className).toContain(
      styles.navItemActive,
    )
  })
})

describe('Edit project post-merge action', () => {
  it('loads the saved post-merge choice when the window opens', async () => {
    openModal(setupProject({ mergePostAction: 'relocateToNewBranch' }))
    await openMergeTab()
    expect(
      screen.getByRole('radio', { name: 'Create new branch and keep chat active' }),
    ).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Close agent terminal' })).not.toBeChecked()
  })

  it('opens with close terminal when the project has no saved choice', async () => {
    openModal(setupProject())
    await openMergeTab()
    expect(screen.getByRole('radio', { name: 'Close agent terminal' })).toBeChecked()
    expect(
      screen.getByRole('radio', { name: 'Create new branch and keep chat active' }),
    ).not.toBeChecked()
  })

  it('saves the post-merge choice only when it changed', async () => {
    const projectId = setupProject()
    openModal(projectId)
    await openMergeTab()
    fireEvent.click(screen.getByRole('radio', { name: 'Create new branch and keep chat active' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(
      useProjectsStore.getState().projects.find((project) => project.id === projectId)
        ?.mergePostAction,
    ).toBe('relocateToNewBranch')
  })

  it('does not write a post-merge choice when saving without changing the default', async () => {
    const projectId = setupProject()
    openModal(projectId)
    await openMergeTab()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(
      useProjectsStore.getState().projects.find((project) => project.id === projectId)
        ?.mergePostAction,
    ).toBeUndefined()
  })

  it('does not save the post-merge choice when the window is cancelled', async () => {
    const projectId = setupProject()
    openModal(projectId)
    await openMergeTab()
    fireEvent.click(screen.getByRole('radio', { name: 'Create new branch and keep chat active' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(
      useProjectsStore.getState().projects.find((project) => project.id === projectId)
        ?.mergePostAction,
    ).toBeUndefined()
  })

  it('does not keep the previous project post-merge choice after switching projects', async () => {
    const firstId = setupProject({ name: 'First', mergePostAction: 'relocateToNewBranch' })
    const secondId = setupProject({ name: 'Second' })
    const view = openModal(firstId)
    await openMergeTab()
    expect(
      screen.getByRole('radio', { name: 'Create new branch and keep chat active' }),
    ).toBeChecked()

    useUiStore.getState().closeModal()
    view.rerender(<EditProjectModal />)
    useUiStore.getState().openModal_('editProject', { projectId: secondId })
    view.rerender(<EditProjectModal />)
    await openMergeTab()
    expect(screen.getByRole('radio', { name: 'Close agent terminal' })).toBeChecked()
  })
})

describe('Edit project start merge confirmation', () => {
  it('does not start the merge when the confirmation is cancelled', async () => {
    const start = vi.fn()
    useMergeStore.setState({ start })
    dialog.confirmAction.mockResolvedValue(false)
    openModal(setupProject({ validationCommands: ['npm test'] }))
    await openMergeTab()
    fireEvent.click(screen.getByRole('button', { name: 'Start merge' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toContain('feat')
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toContain('main')
    expect(start).not.toHaveBeenCalled()
  })

  it('starts the merge after confirmation and names the saved branches', async () => {
    const start = vi.fn()
    useMergeStore.setState({ start })
    dialog.confirmAction.mockResolvedValue(true)
    openModal(setupProject({ validationCommands: ['npm test'] }))
    await openMergeTab()
    fireEvent.click(screen.getByRole('button', { name: 'Start merge' }))
    await waitFor(() => expect(start).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/feat/)
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/main/)
    expect(dialog.confirmAction.mock.calls[0]?.[0]).not.toMatch(/nothing will be tested/i)
  })

  it('warns that nothing will be tested when the project has no saved validation commands', async () => {
    const start = vi.fn()
    useMergeStore.setState({ start })
    openModal(setupProject())
    await openMergeTab()
    fireEvent.click(screen.getByRole('button', { name: 'Start merge' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/nothing will be tested/i)
    await waitFor(() => expect(start).toHaveBeenCalled())
  })
})

describe('Edit project delete worktree', () => {
  it('asks before deleting a clean worktree and then removes it', async () => {
    openModal(setupProject())
    await openWorktreesTab()
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/no uncommitted changes/i)
    await waitFor(() => expect(tauri.worktreeRemove).toHaveBeenCalledWith(REPO, AGENT_ID, true))
  })

  it('names how many files have uncommitted changes before deleting', async () => {
    tauri.gitStatus.mockResolvedValue(dirtyStatus())
    openModal(setupProject())
    await openWorktreesTab()
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/2/)
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/uncommitted/i)
    expect(dialog.confirmAction.mock.calls[0]?.[0]).not.toMatch(/no uncommitted changes/i)
  })

  it('says the git status could not be read instead of calling the folder clean', async () => {
    tauri.gitStatus.mockRejectedValue(new Error('git failed'))
    tauri.worktreePendingChanges.mockRejectedValue(new Error('git failed'))
    openModal(setupProject())
    await openWorktreesTab()
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    expect(dialog.confirmAction.mock.calls[0]?.[0]).toMatch(/could not read/i)
    expect(dialog.confirmAction.mock.calls[0]?.[0]).not.toMatch(/no uncommitted changes/i)
  })

  it('refuses to delete while an orchestration worker is using the folder', async () => {
    tauri.orchestratorJobs.mockResolvedValue(snapshotOf(job({ status: 'running' })))
    openModal(setupProject())
    await openWorktreesTab()
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }))
    await waitFor(() =>
      expect(
        useUiStore.getState().toasts.some((toast) => /job-17/.test(`${toast.title} ${toast.body}`)),
      ).toBe(true),
    )
    expect(dialog.confirmAction).not.toHaveBeenCalled()
    expect(tauri.worktreeRemove).not.toHaveBeenCalled()
  })

  it('refuses to delete when a worker starts while the confirmation is open', async () => {
    let jobs: OrchestratorJob[] = []
    tauri.orchestratorJobs.mockImplementation(async () => snapshotOf(...jobs))
    dialog.confirmAction.mockImplementation(async () => {
      jobs = [
        job({
          id: 'job-queued-during-confirm',
          status: 'queued',
          cwd: 'c:/repo/.alethe/worktrees/coder',
        }),
      ]
      return true
    })
    openModal(setupProject())
    await openWorktreesTab()
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }))
    await waitFor(() => expect(dialog.confirmAction).toHaveBeenCalled())
    await waitFor(() =>
      expect(
        useUiStore
          .getState()
          .toasts.some((toast) => /job-queued-during-confirm/.test(`${toast.title} ${toast.body}`)),
      ).toBe(true),
    )
    expect(tauri.worktreeRemove).not.toHaveBeenCalled()
  })
})
