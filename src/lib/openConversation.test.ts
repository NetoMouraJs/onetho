import { beforeEach, describe, expect, it } from 'vitest'

import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { findOpenConversation, focusOpenConversation } from './openConversation'
import { customAgentTab } from './projectCustomAgents'
import { EMPTY_PROJECTS_FILE, type SubTab } from './types'

const UUID = '11111111-1111-4111-8111-111111111111'
const store = () => useProjectsStore.getState()
const custom = (command: string, id = 'a1') => customAgentTab({ id, command })!

beforeEach(() => {
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: false })
  useUiStore.setState({ activeTerminal: null, activeView: 'workspace' })
})

/** Opens a tab in a new project and returns where it is. */
function openTab(
  tab: Pick<SubTab, 'type' | 'extraArgs' | 'customLaunch'>,
  { sessionId, name = 'Repo' }: { sessionId?: string; name?: string } = {},
) {
  const project = store().createProject({ name, defaultCwd: `D:/${name}` })
  const terminal = store().createTerminal(project.id, {
    name,
    cwd: `D:/${name}`,
    firstTab: { cwd: `D:/${name}`, ...tab },
  })
  const tabId = terminal.activeTabId
  if (sessionId) store().setSubTabSessionId(project.id, terminal.id, tabId, sessionId)
  return { projectId: project.id, terminalId: terminal.id, tabId }
}

const find = (projectId: string, command: string, id?: string) =>
  findOpenConversation(store().projects, projectId, custom(command, id))

describe('a command that resumes a session by its id', () => {
  it.each([`claude --resume ${UUID}`, `claude -r ${UUID}`, `claude --resume=${UUID} --model opus`])(
    'finds the tab that follows it, whoever opened it: %s',
    (command) => {
      const opened = openTab({ type: 'claude' }, { sessionId: UUID })
      expect(find(opened.projectId, command)).toEqual(opened)
    },
  )

  it('finds it in another project', () => {
    const opened = openTab({ type: 'claude' }, { sessionId: UUID })
    const other = store().createProject({ name: 'Other' })
    expect(find(other.id, `claude --resume ${UUID}`)).toEqual(opened)
  })

  it('finds a tab that has not started yet by its own command', () => {
    const opened = openTab(custom(`claude --resume ${UUID}`))
    expect(find(opened.projectId, `claude -r ${UUID}`, 'a2')).toEqual(opened)
  })

  it.each([`codex resume ${UUID}`, `codex --model x resume ${UUID}`])(
    'finds the Codex tab that follows it, in any project: %s',
    (command) => {
      const opened = openTab({ type: 'codex' }, { sessionId: UUID })
      const other = store().createProject({ name: 'Other' })
      expect(find(opened.projectId, command)).toEqual(opened)
      expect(find(other.id, command)).toEqual(opened)
    },
  )

  it('finds a custom Codex tab whose session the watcher has not reported yet', () => {
    const opened = openTab(custom(`codex --model x resume ${UUID}`))
    expect(find(opened.projectId, `codex resume ${UUID}`, 'a2')).toEqual(opened)
  })

  it('does not take a Codex fork for the conversation it started from', () => {
    const opened = openTab(custom(`codex fork ${UUID}`))
    expect(find(opened.projectId, `codex resume ${UUID}`)).toBeNull()
  })

  it('ignores another agent, another session and archived projects', () => {
    const opened = openTab({ type: 'grok' }, { sessionId: UUID })
    expect(find(opened.projectId, `claude --resume ${UUID}`)).toBeNull()
    expect(find(opened.projectId, `claude --resume ${UUID.replace('1', '2')}`)).toBeNull()

    const archived = openTab({ type: 'claude' }, { sessionId: UUID, name: 'Old' })
    useProjectsStore.setState({
      projects: store().projects.map((project) =>
        project.id === archived.projectId ? { ...project, archived: true } : project,
      ),
    })
    expect(find(opened.projectId, `claude --resume ${UUID}`)).toBeNull()
  })

  it('no longer matches a tab that moved on to another conversation', () => {
    const opened = openTab(custom(`claude --resume ${UUID}`), { sessionId: 'another' })
    expect(find(opened.projectId, `claude --resume ${UUID}`)).toBeNull()
  })
})

describe('a command that names a fixed conversation in another way', () => {
  const commands = [
    'claude --continue',
    'claude -c --model opus',
    'claude --resume my-session',
    'claude --from-pr 12',
    'codex resume --last',
    'codex --model x resume my-session',
    `codex resume --last ${UUID}`,
  ]

  it.each(commands)('finds the tab of the same custom agent and command: %s', (command) => {
    const opened = openTab(custom(command), { sessionId: 'running' })
    expect(find(opened.projectId, command)).toEqual(opened)
  })

  it('needs the same project, custom agent, arguments and binary', () => {
    const opened = openTab(custom('claude --continue'))
    const other = store().createProject({ name: 'Other' })

    expect(find(other.id, 'claude --continue')).toBeNull()
    expect(find(opened.projectId, 'claude --continue', 'a2')).toBeNull()
    expect(find(opened.projectId, 'claude --continue --model opus')).toBeNull()
    expect(find(opened.projectId, 'D:/tools/claude.exe --continue')).toBeNull()
  })
})

describe('a command that always opens a new conversation', () => {
  it.each([
    ['no session arguments', 'claude --model opus'],
    ['a fork of a session', `claude --resume ${UUID} --fork-session`],
    ['a fork of the last one', 'claude --continue --fork-session'],
    ['a Codex fork', 'codex fork --last'],
    ['a Codex fork of a session', `codex fork ${UUID}`],
    ['a Codex fork after options', `codex --model x fork ${UUID}`],
    ['a plain command', 'claude agents --cwd .'],
    ['another program', 'npm run dev'],
    ['the --resume list', 'claude --resume'],
    ['the --resume list before another option', 'claude --resume --model opus'],
    ['the -r list', 'claude -r'],
    ['the pull request list', 'claude --from-pr'],
    ['the teleport list', 'claude --teleport'],
    ['the Codex list', 'codex resume'],
    ['the full Codex list', 'codex resume --all'],
  ])('%s', (_case, command) => {
    const opened = openTab(custom(command), { sessionId: UUID })
    expect(find(opened.projectId, command)).toBeNull()
  })

  it('a built-in agent, whatever its arguments', () => {
    const opened = openTab({ type: 'claude' }, { sessionId: UUID })
    const next = { type: 'claude', extraArgs: ['--resume', UUID] } as const
    expect(
      findOpenConversation(store().projects, opened.projectId, {
        ...next,
        extraArgs: [...next.extraArgs],
      }),
    ).toBeNull()
  })
})

describe('focusOpenConversation', () => {
  it('shows a tab whose pane is closed, in another project', () => {
    const opened = openTab({ type: 'claude' }, { sessionId: UUID })
    store().createSubTab(opened.projectId, opened.terminalId, { type: 'shell', cwd: 'D:/Repo' })
    store().closePane(opened.projectId, opened.terminalId)
    const here = openTab({ type: 'shell' }, { name: 'Here' })
    store().setActiveProjectOnly(here.projectId)
    useUiStore.getState().setActiveView('home')

    expect(focusOpenConversation(here.projectId, custom(`claude --resume ${UUID}`))).toBe(true)

    expect(store().activeProjectId).toBe(opened.projectId)
    expect(
      store().workspace.containers.some((container) =>
        container.paneIds.includes(opened.terminalId),
      ),
    ).toBe(true)
    const project = store().projects.find((item) => item.id === opened.projectId)!
    expect(project.terminals[0].activeTabId).toBe(opened.tabId)
    expect(useUiStore.getState()).toMatchObject({
      activeView: 'workspace',
      activeTerminal: { projectId: opened.projectId, terminalId: opened.terminalId },
    })
  })

  it('does nothing when the conversation is not open', () => {
    const here = openTab({ type: 'shell' })
    expect(focusOpenConversation(here.projectId, custom(`claude --resume ${UUID}`))).toBe(false)
    expect(useUiStore.getState().activeTerminal).toBeNull()
  })
})
