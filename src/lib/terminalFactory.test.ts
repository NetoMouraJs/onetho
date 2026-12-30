import { describe, expect, it } from 'vitest'

import {
  getProjectDefaultCwd,
  getProjectRepoRoot,
  isOnethoTaskFolder,
  sidebarTerminalDisplayName,
} from './terminalFactory'
import type { Project, Terminal } from './types'

// A sidebar row prefers a live auto-derived title (Claude's session title, or the active
// sub-tab's agent-type name) over Terminal.name — but an explicit rename (customName) has to
// win over that, or it's silently shadowed forever. Regression coverage for that priority.

function terminalWith(overrides: Partial<Terminal>): Terminal {
  return {
    id: 't1',
    name: 'claude',
    cwd: '/tmp',
    activeTabId: 'tab1',
    disabled: false,
    laneVisible: null,
    tabs: [{ id: 'tab1', type: 'claude', name: 'claude', cwd: '/tmp', lastUsedAt: 0, ptyId: null }],
    ...overrides,
  }
}

describe('sidebarTerminalDisplayName', () => {
  it('prefers the live chat title when the terminal was never renamed', () => {
    const terminal = terminalWith({})
    expect(sidebarTerminalDisplayName(terminal, 'Fix the login bug')).toBe('Fix the login bug')
  })

  it('falls back to the active sub-tab name when there is no chat title', () => {
    const terminal = terminalWith({})
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('claude')
  })

  it('falls back to the terminal name when there is no active sub-tab', () => {
    const terminal = terminalWith({ name: 'My Pane', tabs: [], activeTabId: 'missing' })
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('My Pane')
  })

  it('an explicit rename wins over the chat title', () => {
    const terminal = terminalWith({ name: 'tests', customName: true })
    expect(sidebarTerminalDisplayName(terminal, 'Fix the login bug')).toBe('tests')
  })

  it('an explicit rename wins over the active sub-tab name', () => {
    const terminal = terminalWith({ name: 'tests', customName: true })
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('tests')
  })
})

describe('getProjectRepoRoot', () => {
  it('ignores a newer worker in both direct and worktree folder searches', () => {
    const worker = terminalWith({
      id: 'worker',
      kind: 'worker',
      tabs: [],
      cwd: 'C:/other/.alethe/worktrees/task',
      lastUsedAt: 20,
    })
    const project: Project = {
      id: 'app',
      name: 'App',
      groupId: null,
      terminals: [terminalWith({ cwd: 'C:/app', tabs: [], lastUsedAt: 10 }), worker],
      layoutMode: 'auto',
      collapsed: false,
      createdAt: 0,
    }
    expect(getProjectRepoRoot(project)).toBe('C:/app')
    expect(getProjectRepoRoot({ ...project, terminals: [worker] })).toBe('')
    const worktree = terminalWith({
      cwd: 'C:/app/.alethe/worktrees/task',
      tabs: [],
      worktreeAgentId: 'agent',
    })
    expect(getProjectRepoRoot({ ...project, terminals: [worker, worktree] })).toBe('C:/app')
  })

  it('ignores a newer app-shell view so both folder helpers keep the project terminal', () => {
    const project: Project = {
      id: 'app',
      name: 'App',
      groupId: null,
      terminals: [
        terminalWith({
          id: 'shell',
          cwd: 'C:/app',
          lastUsedAt: 10,
          tabs: [
            {
              id: 'tab1',
              type: 'shell',
              name: 'shell',
              cwd: 'C:/app',
              lastUsedAt: 10,
              ptyId: null,
            },
          ],
        }),
        terminalWith({
          id: 'view',
          cwd: 'C:/other',
          lastUsedAt: 20,
          tabs: [
            {
              id: 'tab-view',
              type: 'shell',
              name: 'shell',
              cwd: 'C:/other',
              lastUsedAt: 20,
              ptyId: 'orchestrator-shell-1',
            },
          ],
        }),
      ],
      layoutMode: 'auto',
      collapsed: false,
      createdAt: 0,
    }
    expect(getProjectRepoRoot(project)).toBe('C:/app')
    expect(getProjectDefaultCwd(project)).toBe('C:/app')
  })

  it('uses an isolated terminal only as a last resort, already cut to the repository root', () => {
    const isolated = terminalWith({
      cwd: 'C:/app/.alethe/worktrees/task',
      worktreeAgentId: 'agent',
      tabs: [],
    })
    const project: Project = {
      id: 'app',
      name: 'App',
      groupId: null,
      terminals: [isolated],
      layoutMode: 'auto',
      collapsed: false,
      createdAt: 0,
    }
    expect(getProjectRepoRoot(project)).toBe('C:/app')
    expect(getProjectDefaultCwd(project)).toBe('C:/app')

    const grouped = { ...project, groupId: 'group' }
    const sibling: Project = {
      ...grouped,
      id: 'sibling',
      terminals: [terminalWith({ cwd: 'C:/sibling', tabs: [], lastUsedAt: 99 })],
    }
    expect(getProjectDefaultCwd(grouped, [grouped, sibling])).toBe('C:/app')
    expect(getProjectDefaultCwd({ ...grouped, terminals: [] }, [sibling])).toBe('C:/sibling')
  })
})

describe('isOnethoTaskFolder', () => {
  it.each([
    'D:/Lab/.alethe/worktrees/Client',
    'D:/Lab/.alethe//worktrees/Client',
    'D:\\Lab\\.alethe\\\\worktrees\\Client',
    'D:/Lab/.alethe/merge-envs/task',
    'D:/Lab/.alethe//merge-envs/task',
  ])('recognises %s as a task folder', (cwd) => {
    expect(isOnethoTaskFolder(cwd)).toBe(true)
  })

  it('does not treat a UNC share root as a task folder', () => {
    expect(isOnethoTaskFolder('\\\\server\\share\\repo')).toBe(false)
  })
})
