import { describe, expect, it } from 'vitest'

import {
  boardIdFromOrchestrationGroup,
  findProjectOrchestratorBoard,
  resolveOrchestratorSessionAction,
} from './orchestratorSessionFocus'
import type { Project, Terminal } from './types'

function project(partial: Partial<Project> & Pick<Project, 'id' | 'terminals'>): Project {
  return {
    name: 'App',
    defaultCwd: 'C:\\repo',
    createdAt: 0,
    updatedAt: 0,
    ...partial,
  } as Project
}

function terminal(partial: Partial<Terminal> & Pick<Terminal, 'id' | 'kind'>): Terminal {
  return {
    name: partial.name ?? partial.id,
    cwd: 'C:\\repo',
    tabs: partial.tabs ?? [],
    activeTabId: partial.activeTabId ?? partial.tabs?.[0]?.id ?? '',
    ...partial,
  } as Terminal
}

describe('resolveOrchestratorSessionAction', () => {
  it('focuses the grouped board using the active tab ptyId', () => {
    const agent = terminal({
      id: 'term-claude',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'claude', cwd: 'C:\\repo', ptyId: 'pty-real' }],
      activeTabId: 't1',
    })
    const board = terminal({ id: 'board-1', kind: 'orchestrator', tabs: [] })
    const app = project({
      id: 'p1',
      terminals: [agent, board],
      paneGroups: [
        {
          id: 'g1',
          kind: 'orchestration',
          paneIds: ['term-claude', 'board-1'],
          plannerId: 'term-claude',
        },
      ],
    })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term-claude',
        activeTab: agent.tabs[0],
      }),
    ).toEqual({
      action: 'focus',
      projectId: 'p1',
      boardTerminalId: 'board-1',
      plannerPtyId: 'pty-real',
      linked: true,
    })
  })

  it('focuses the project board for a Codex tab that is not grouped yet', () => {
    const agent = terminal({
      id: 'term-codex',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'codex', cwd: 'C:\\repo', ptyId: 'pty-codex' }],
      activeTabId: 't1',
    })
    const board = terminal({ id: 'board-solo', kind: 'orchestrator', tabs: [] })
    const app = project({ id: 'p1', terminals: [agent, board] })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term-codex',
        activeTab: agent.tabs[0],
      }),
    ).toEqual({
      action: 'focus',
      projectId: 'p1',
      boardTerminalId: 'board-solo',
      plannerPtyId: 'pty-codex',
      linked: false,
    })
  })

  it('offers link-create when the project has no board', () => {
    const agent = terminal({
      id: 'term-claude',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'claude', cwd: 'C:\\repo', ptyId: 'pty-1' }],
      activeTabId: 't1',
    })
    const app = project({ id: 'p1', terminals: [agent] })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term-claude',
        activeTab: agent.tabs[0],
      }),
    ).toEqual({
      action: 'link',
      projectId: 'p1',
      terminalId: 'term-claude',
      ptyId: 'pty-1',
      agent: 'claude',
    })
  })

  it('never matches on the tab title — only ptyId', () => {
    const agent = terminal({
      id: 'term-claude',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'claude', cwd: 'C:\\repo', name: 'Init', ptyId: 'pty-unique' }],
      activeTabId: 't1',
    })
    const board = terminal({ id: 'board-1', kind: 'orchestrator', tabs: [] })
    const app = project({
      id: 'p1',
      terminals: [agent, board],
      paneGroups: [{ id: 'g1', kind: 'orchestration', paneIds: ['term-claude', 'board-1'] }],
    })

    const result = resolveOrchestratorSessionAction({
      project: app,
      terminalId: 'term-claude',
      activeTab: agent.tabs[0],
    })
    expect(result).toMatchObject({ action: 'focus', plannerPtyId: 'pty-unique' })
    expect(JSON.stringify(result)).not.toContain('Init')
  })

  it('reports unavailable for handoff, viewer, shell, and missing pty', () => {
    const agent = terminal({
      id: 'term',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'claude', cwd: 'C:\\repo', ptyId: 'pty-1' }],
      activeTabId: 't1',
    })
    const app = project({ id: 'p1', terminals: [agent] })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term',
        activeTab: { ...agent.tabs[0], handoff: { id: 'h' } },
      }),
    ).toEqual({ action: 'unavailable', reason: 'handoff' })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term',
        activeTab: agent.tabs[0],
        gsdSyncViewer: true,
      }),
    ).toEqual({ action: 'unavailable', reason: 'viewer' })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term',
        activeTab: { id: 't2', type: 'shell', cwd: 'C:\\repo', ptyId: 'pty-shell' },
      }),
    ).toEqual({ action: 'unavailable', reason: 'unsupported-agent' })

    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term',
        activeTab: { id: 't3', type: 'claude', cwd: 'C:\\repo', ptyId: undefined },
      }),
    ).toEqual({ action: 'unavailable', reason: 'no-pty' })
  })

  it('stays inside the given project when resolving the board', () => {
    const otherBoard = terminal({ id: 'board-other', kind: 'orchestrator', tabs: [] })
    const agent = terminal({
      id: 'term',
      kind: 'terminal',
      tabs: [{ id: 't1', type: 'codex', cwd: 'C:\\repo', ptyId: 'pty-1' }],
      activeTabId: 't1',
    })
    const app = project({ id: 'p-keep', terminals: [agent] })
    expect(findProjectOrchestratorBoard(app)?.id).toBeUndefined()
    expect(
      findProjectOrchestratorBoard(project({ id: 'p-other', terminals: [otherBoard] }))?.id,
    ).toBe('board-other')
    expect(
      resolveOrchestratorSessionAction({
        project: app,
        terminalId: 'term',
        activeTab: agent.tabs[0],
      }).action,
    ).toBe('link')
  })
})

describe('boardIdFromOrchestrationGroup', () => {
  it('picks the orchestrator pane, not the agent, even when plannerId is not first', () => {
    const agent = terminal({ id: 'agent', kind: 'terminal', tabs: [] })
    const board = terminal({ id: 'board', kind: 'orchestrator', tabs: [] })
    const app = project({ id: 'p1', terminals: [agent, board] })
    expect(boardIdFromOrchestrationGroup(app, { paneIds: ['board', 'agent'] }, 'agent')).toBe(
      'board',
    )
  })
})
