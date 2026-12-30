import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useKeybindings } from '../../hooks/useKeybindings'
import { paneDisplayName } from '../../lib/sessionTitle'
import { sidebarTerminalDisplayName } from '../../lib/terminalFactory'
import { EMPTY_PROJECTS_FILE, type ProjectCustomAgent } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { NewSubTabModal } from './NewSubTabModal'
import { NewTerminalModal } from './NewTerminalModal'

const pickDirectory = vi.hoisted(() => vi.fn())
vi.mock('../../lib/dialog', () => ({ pickDirectory }))
vi.mock('../../lib/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platform')>()),
  isWindows: () => true,
}))
vi.mock('../../lib/terminalLifecycle', () => ({ cleanupPtys: vi.fn() }))
vi.mock('../../lib/router9', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/router9')>()),
  router9RoutingReady: () => true,
}))
vi.mock('../../hooks/useRouter9Runtime', () => ({
  useRouter9Runtime: () => ({
    config: { mode: 'local', defaultForNewAgents: false, remoteUrl: '' },
    status: { running: true },
    hasInstall: true,
    remoteKeySaved: false,
    busy: false,
    start: vi.fn(),
  }),
}))

const UUID = '11111111-1111-4111-8111-111111111111'
const store = () => useProjectsStore.getState()
const ui = () => useUiStore.getState()
const { createAgentTerminal, createSubTab } = store()
const createTerminalSpy = vi.fn(createAgentTerminal)
const createTabSpy = vi.fn(createSubTab)

beforeEach(() => {
  createTerminalSpy.mockClear()
  createTabSpy.mockClear()
  pickDirectory.mockReset()
  useProjectsStore.setState({
    ...structuredClone(EMPTY_PROJECTS_FILE),
    hydrated: false,
    createAgentTerminal: createTerminalSpy,
    createSubTab: createTabSpy,
  })
  ui().closeModal()
})
afterEach(() => {
  cleanup()
  useProjectsStore.setState({ createAgentTerminal, createSubTab })
})

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const queryButton = (name: string | RegExp) => screen.queryByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

function setup(entries: Omit<ProjectCustomAgent, 'id'>[] = []) {
  const project = store().createProject({ name: 'Repo', defaultCwd: 'D:/repo' })
  const terminal = store().createTerminal(project.id, {
    name: 'Shell',
    cwd: 'D:/repo',
    firstTab: { type: 'shell', cwd: 'D:/repo' },
  })
  const agents = entries.map((entry) => store().addProjectCustomAgent(project.id, entry)!)
  return { projectId: project.id, terminalId: terminal.id, agents }
}
const agentsOf = (projectId: string) =>
  store().projects.find((project) => project.id === projectId)!.customAgents ?? []

function App() {
  useKeybindings()
  return (
    <>
      <NewTerminalModal />
      <NewSubTabModal />
    </>
  )
}

const OPUS = { label: 'Opus', command: 'claude --model opus', cwd: 'D:/opus' }
const DEV = { label: 'Dev server', command: 'npm run dev' }
const AGENT_FIELD = { name: 'Agent' }

/** How each dialog opens, offers its agents and shows the chosen one. */
const DIALOGS = [
  {
    dialog: 'New session',
    open: (projectId: string) => ui().openModal_('newTerminal', { projectId }),
    offered: () => {
      click('Agent')
      const names = screen.getAllByRole('option').map((option) => option.textContent)
      click('Agent')
      return names
    },
    choose: (name: RegExp) => {
      click('Agent')
      fireEvent.click(screen.getByRole('option', { name }))
    },
    expectChosen: (name: string) =>
      expect(screen.getByRole('button', AGENT_FIELD)).toHaveTextContent(name),
    defaultAgent: 'Claude Code',
    confirm: /^Open .*Ctrl/,
  },
  {
    dialog: 'New tab',
    open: (projectId: string) => {
      const [terminal] = store().projects.find((item) => item.id === projectId)!.terminals
      ui().openModal_('newSubTab', { projectId, terminalId: terminal.id })
    },
    offered: () => screen.getAllByRole('button').map((item) => item.textContent),
    choose: (name: RegExp) => click(name),
    expectChosen: (name: string) =>
      expect(document.querySelector('[class*="rowActive"]')).toHaveTextContent(name),
    defaultAgent: 'Shell',
    confirm: 'Add',
  },
]

describe.each(DIALOGS)('custom agents in $dialog', (dialog) => {
  const start = (entries?: Omit<ProjectCustomAgent, 'id'>[]) => {
    const context = setup(entries)
    render(<App />)
    act(() => dialog.open(context.projectId))
    return context
  }
  const created = () => createTerminalSpy.mock.calls.length + createTabSpy.mock.calls.length
  const folder = () => screen.getByDisplayValue(/^D:/)

  it('offers those of the project, after the agents of the app, and no others', () => {
    const other = store().createProject({ name: 'Other' })
    store().addProjectCustomAgent(other.id, { label: 'Elsewhere', command: 'codex' })
    start([OPUS, DEV])

    const offered = dialog.offered()
    const position = (text: string) => offered.findIndex((name) => name?.includes(text))
    expect(position('Codex')).toBeGreaterThan(-1)
    expect(position('Opusclaude --model opus')).toBeGreaterThan(position('Codex'))
    expect(position('Dev servernpm run dev')).toBe(position('Opusclaude --model opus') + 1)
    expect(position('New custom agent')).toBe(position('Dev servernpm run dev') + 1)
    expect(position('Elsewhere')).toBe(-1)
  })

  it('creates one and chooses it', () => {
    const { projectId } = start()
    dialog.choose(/New custom agent/)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByLabelText('Name')).toHaveFocus()
    expect(screen.getByText(/saved as plain text/)).toBeInTheDocument()
    expect(screen.getByText(/sent again every time the tab restarts/)).toBeInTheDocument()

    type('Name', ' Opus ')
    type('Command', 'claude --model opus')
    type('Folder', 'D:/opus')
    click('Save')

    expect(agentsOf(projectId)).toEqual([{ id: expect.any(String), ...OPUS }])
    dialog.expectChosen('Opus')
    expect(folder()).toHaveValue('D:/opus')
    expect(created()).toBe(0)
  })

  it('says how the command will run', () => {
    start()
    dialog.choose(/New custom agent/)
    expect(screen.queryByText(/Opens as|Runs as typed/)).not.toBeInTheDocument()
    type('Command', 'claude --model opus')
    expect(screen.getByText('Opens as a Claude Code session.')).toBeInTheDocument()
    type('Command', 'claude agents --cwd .')
    expect(screen.getByText(/Runs as typed, with no session/)).toBeInTheDocument()
  })

  it.each([
    ['Name', '', 'claude', 'Give the agent a name.'],
    ['Name', 'x'.repeat(49), 'claude', 'Use at most 48 characters.'],
    ['Command', 'A', '', 'Enter the command to run.'],
    ['Command', 'A', 'claude | more', /cannot contain ; & \| .* 256 characters/],
    ['Command', 'A', `claude ${'x'.repeat(257)}`, /256 characters/],
  ])('shows an error next to %s (%#)', (field, label, command, message) => {
    const { projectId } = start()
    dialog.choose(/New custom agent/)
    type('Name', label)
    type('Command', command)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    click('Save')

    const input = screen.getByLabelText(field)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(message)
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id)
    expect(agentsOf(projectId)).toEqual([])
  })

  it('picks the folder of the entry', async () => {
    pickDirectory.mockResolvedValue('D:/picked')
    start()
    dialog.choose(/New custom agent/)
    click('Choose folder')
    await waitFor(() => expect(screen.getByLabelText('Folder')).toHaveValue('D:/picked'))
  })

  it('edits one, and the folder it filled in follows', () => {
    const { projectId, agents } = start([OPUS])
    dialog.choose(/Opus/)
    click('Manage custom agents')
    click('Edit Opus')
    expect(screen.getByLabelText('Command')).toHaveValue(OPUS.command)
    type('Name', 'Sonnet')
    type('Folder', 'D:/sonnet')
    click('Save')

    expect(agentsOf(projectId)).toEqual([
      { id: agents[0].id, label: 'Sonnet', command: OPUS.command, cwd: 'D:/sonnet' },
    ])
    click('Back')
    dialog.expectChosen('Sonnet')
    expect(folder()).toHaveValue('D:/sonnet')
  })

  it('duplicates one and chooses the copy', () => {
    const { projectId } = start([OPUS])
    click('Manage custom agents')
    click('Duplicate Opus')

    expect(agentsOf(projectId).map((agent) => agent.label)).toEqual(['Opus', 'Opus (2)'])
    click('Back')
    dialog.expectChosen('Opus (2)')
  })

  it('deletes one only after a second confirmation', () => {
    const { projectId } = start([OPUS, DEV])
    dialog.choose(/Opus/)
    click('Manage custom agents')
    click('Delete Opus')
    click('Cancel')
    expect(agentsOf(projectId)).toHaveLength(2)

    click('Delete Opus')
    expect(screen.getByText('Delete Opus?')).toBeInTheDocument()
    click('Delete')
    expect(agentsOf(projectId).map((agent) => agent.label)).toEqual(['Dev server'])

    click('Back')
    dialog.expectChosen(dialog.defaultAgent)
    expect(folder()).toHaveValue('D:/repo')
  })

  it('keeps the choice when another one is deleted', () => {
    start([OPUS, DEV])
    dialog.choose(/Opus/)
    click('Manage custom agents')
    click('Delete Dev server')
    click('Delete')
    click('Back')
    dialog.expectChosen('Opus')
  })

  it('goes back one step on Escape, and closes only from the dialog itself', () => {
    start([OPUS])
    click('Manage custom agents')
    click('Edit Opus')
    const escape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

    escape()
    expect(button('Edit Opus')).toBeInTheDocument()
    escape()
    expect(button('Manage custom agents')).toHaveFocus()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    escape()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('creates nothing while the form is open', () => {
    start()
    dialog.choose(/New custom agent/)
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter', ctrlKey: true })
    expect(queryButton(dialog.confirm)).not.toBeInTheDocument()
    expect(created()).toBe(0)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('fills in the folder of the entry, or the one of the dialog', () => {
    start([OPUS, DEV])
    dialog.choose(/Opus/)
    expect(folder()).toHaveValue('D:/opus')
    dialog.choose(/Dev server/)
    expect(folder()).toHaveValue('D:/repo')
    dialog.choose(/Opus/)
    dialog.choose(/^Codex/)
    expect(folder()).toHaveValue('D:/repo')
  })

  it('changes the folder of this session only', async () => {
    const { projectId } = start([OPUS])
    dialog.choose(/Opus/)
    fireEvent.change(folder(), { target: { value: 'D:/once' } })
    click(dialog.confirm)

    await waitFor(() => expect(created()).toBe(1))
    const call = createTerminalSpy.mock.calls[0]?.[1] ?? createTabSpy.mock.calls[0]?.[2]
    expect(call.cwd).toBe('D:/once')
    expect(agentsOf(projectId)[0].cwd).toBe('D:/opus')
  })

  it('hides the options that change the command', () => {
    start([OPUS, DEV])
    dialog.choose(/^Shell/)
    expect(button(/Start shell as administrator/)).toBeInTheDocument()

    dialog.choose(/Dev server/)
    expect(queryButton(/Start shell as administrator/)).not.toBeInTheDocument()
    expect(screen.queryByText('Runtime profile')).not.toBeInTheDocument()

    dialog.choose(/Opus/)
    expect(queryButton(/Unrestricted mode.*O(n|ff)$/)).not.toBeInTheDocument()
    expect(queryButton(/9router/)).not.toBeInTheDocument()
    expect(screen.getByText('Runtime profile')).toBeInTheDocument()
  })

  it('goes to the conversation in another project instead of opening it again', () => {
    const elsewhere = setup()
    const tabId = store().projects[0].terminals[0].activeTabId
    useProjectsStore.setState({
      projects: store().projects.map((project) => ({
        ...project,
        terminals: project.terminals.map((terminal) => ({
          ...terminal,
          tabs: terminal.tabs.map((tab) => ({ ...tab, type: 'claude', sessionId: UUID })),
        })),
      })),
    })
    start([{ label: 'Resume', command: `claude --resume ${UUID}` }])
    if (queryButton('Create more')) click('Create more')
    dialog.choose(/Resume/)
    click(dialog.confirm)

    expect(created()).toBe(0)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(store().activeProjectId).toBe(elsewhere.projectId)
    expect(ui().activeTerminal?.terminalId).toBe(elsewhere.terminalId)
    expect(store().projects[0].terminals[0].activeTabId).toBe(tabId)
  })
})

describe('what New session creates', () => {
  const open = (projectId: string, context = {}) => {
    render(<App />)
    act(() => ui().openModal_('newTerminal', { projectId, ...context }))
  }
  const choose = (field: string, name: RegExp) => {
    click(field)
    fireEvent.click(screen.getByRole('option', { name }))
  }
  const confirm = () =>
    act(async () => {
      fireEvent.keyDown(button('Agent'), { key: 'Enter', ctrlKey: true })
    })

  it('opens a custom agent under its name, in the chosen grid, and remembers its project', async () => {
    const { projectId, agents } = setup([OPUS])
    const gridId = store().createProjectGrid(projectId, 'Backend')!
    open(projectId, { gridId })
    choose('Agent', /Opus/)
    expect(button(/^Open Opus/)).toBeInTheDocument()
    await confirm()

    const creation = {
      name: 'Opus',
      cwd: 'D:/opus',
      firstTab: {
        type: 'claude',
        name: 'Opus',
        extraArgs: ['--model', 'opus'],
        customLaunch: { agentId: agents[0].id },
        cwd: 'D:/opus',
        runtimeProfile: 'lean',
      },
    }
    expect(createTerminalSpy).toHaveBeenCalledExactlyOnceWith(projectId, { ...creation, gridId })
    expect(store().preferences.lastTerminalCreation).toEqual({ ...creation, projectId })
    const terminal = store().projects[0].terminals[1]
    expect(sidebarTerminalDisplayName(terminal, null)).toBe('Opus')
    expect(paneDisplayName(terminal, terminal.tabs[0], null)).toBe('Opus')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['with', 'D:/repo'],
    ['without', undefined],
  ])('keeps the custom agent with Create more, %s a project folder', async (_name, defaultCwd) => {
    const { projectId } = setup([OPUS])
    useProjectsStore.setState({
      projects: store().projects.map((project) => ({ ...project, defaultCwd })),
    })
    open(projectId)
    choose('Agent', /Opus/)
    click('Create more')
    await confirm()
    await confirm()

    expect(createTerminalSpy).toHaveBeenCalledTimes(2)
    expect(createTerminalSpy.mock.calls[1]).toEqual(createTerminalSpy.mock.calls[0])
    expect(button('Create more')).toHaveAttribute('aria-pressed', 'true')
    expect(store().projects[0].defaultCwd).toBe(defaultCwd)
  })

  it('creates an agent of the app exactly as before', async () => {
    const { projectId } = setup([OPUS])
    open(projectId)
    choose('Agent', /Opus/)
    choose('Agent', /^Codex/)
    await confirm()

    const creation = {
      name: 'Codex',
      cwd: 'D:/repo',
      firstTab: {
        type: 'codex',
        cwd: 'D:/repo',
        extraArgs: undefined,
        runAsAdmin: false,
        runtimeProfile: 'lean',
        useRouter9: false,
        initialInput: undefined,
      },
    }
    expect(createTerminalSpy.mock.calls).toStrictEqual([
      [projectId, { ...creation, gridId: undefined }],
    ])
    expect(store().preferences.lastTerminalCreation).toStrictEqual({ ...creation, projectId })
  })

  it('offers no custom agent to an orchestration and returns to a valid planner', () => {
    const { projectId } = setup([OPUS])
    open(projectId)
    choose('Agent', /^Shell/)
    choose('Agent', /Opus/)
    choose('Open as', /Orchestration/)

    expect(button('Planner')).toHaveTextContent('Claude Code')
    expect(screen.getByDisplayValue('D:/repo')).toBeInTheDocument()
    expect(queryButton('Manage custom agents')).not.toBeInTheDocument()
    click('Planner')
    expect(screen.queryByRole('option', { name: /custom|Opus/ })).not.toBeInTheDocument()
  })

  it.each([{ only: ['claude'] }, { titleKey: 'term.newPlannerTitle' }])(
    'offers no custom agent when opened with %o',
    (context) => {
      const { projectId } = setup([OPUS])
      open(projectId, context)
      expect(queryButton('Manage custom agents')).not.toBeInTheDocument()
      click('Agent')
      const list = screen.getByRole('listbox')
      expect(within(list).queryByText(/custom|Opus/)).not.toBeInTheDocument()
    },
  )
})

describe('what New tab creates', () => {
  const open = (projectId: string, terminalId: string) => {
    render(<App />)
    act(() => ui().openModal_('newSubTab', { projectId, terminalId }))
  }

  it('opens a custom agent under its name', () => {
    const { projectId, terminalId, agents } = setup([DEV])
    open(projectId, terminalId)
    click(/Dev server/)
    click('Add')

    expect(createTabSpy).toHaveBeenCalledExactlyOnceWith(projectId, terminalId, {
      name: 'Dev server',
      type: 'shell',
      extraArgs: ['run', 'dev'],
      customLaunch: { agentId: agents[0].id, command: 'npm' },
      cwd: 'D:/repo',
      runtimeProfile: 'lean',
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('creates an agent of the app exactly as before', () => {
    const { projectId, terminalId } = setup([OPUS])
    open(projectId, terminalId)
    click(/Opus/)
    click(/^Codex/)
    click('Add')

    expect(createTabSpy.mock.calls).toStrictEqual([
      [
        projectId,
        terminalId,
        {
          type: 'codex',
          cwd: 'D:/repo',
          extraArgs: undefined,
          runAsAdmin: false,
          runtimeProfile: 'lean',
        },
      ],
    ])
  })
})

it('closes only the open list on the first Escape in New session', () => {
  const { projectId } = setup()
  render(<App />)
  act(() => ui().openModal_('newTerminal', { projectId }))
  const escape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

  click('Agent')
  expect(screen.getByRole('listbox')).toBeInTheDocument()
  escape()
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  escape()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
