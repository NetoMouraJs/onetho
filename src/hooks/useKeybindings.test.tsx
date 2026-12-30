import { cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { suspendKeybindings } from '../lib/keybindingSuspension'
import { customAgentTab } from '../lib/projectCustomAgents'
import { EMPTY_PROJECTS_FILE, type TerminalCreationPreset } from '../lib/types'
import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { useKeybindings } from './useKeybindings'

afterEach(() => {
  cleanup()
  useUiStore.getState().closeModal()
})

describe('plugin keybinding suspension', () => {
  it('lets a shortcut recorder receive Escape and restores app shortcuts after release', () => {
    useUiStore.getState().openModal_('preferences')
    renderHook(() => useKeybindings())
    const release = suspendKeybindings()
    try {
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(useUiStore.getState().openModal).toBe('preferences')
    } finally {
      release()
    }
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useUiStore.getState().openModal).toBeNull()
  })
})

describe('Escape with a dialog open', () => {
  const openDialog = () => {
    useUiStore.getState().openModal_('preferences')
    renderHook(() => useKeybindings())
  }

  it('closes a dialog that leaves the key alone', () => {
    openDialog()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(useUiStore.getState().openModal).toBeNull()
  })

  it('leaves a dialog open when it handled the key itself', () => {
    openDialog()
    const handle = (event: KeyboardEvent) => event.preventDefault()
    document.addEventListener('keydown', handle)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    document.removeEventListener('keydown', handle)
    expect(useUiStore.getState().openModal).toBe('preferences')
  })
})

describe('repeating the last session', () => {
  const store = () => useProjectsStore.getState()
  const realCreate = store().createAgentTerminal
  const create = vi.fn(realCreate)

  beforeEach(() => {
    create.mockClear()
    useProjectsStore.setState({
      ...structuredClone(EMPTY_PROJECTS_FILE),
      hydrated: false,
      createAgentTerminal: create,
    })
  })
  afterEach(() => useProjectsStore.setState({ createAgentTerminal: realCreate }))

  function setup(preset: (projectId: string) => TerminalCreationPreset) {
    const used = store().createProject({ name: 'Used', defaultCwd: 'D:/used' })
    const other = store().createProject({ name: 'Other', defaultCwd: 'D:/other' })
    store().setPreferences({ lastTerminalCreation: preset(used.id) })
    renderHook(() => useKeybindings())
    return { used, other }
  }
  const repeatIn = (projectId: string) => {
    store().setActiveProjectOnly(projectId)
    fireEvent.keyDown(window, { key: 't', ctrlKey: true, altKey: true })
  }
  const customPreset =
    (command: string) =>
    (projectId: string): TerminalCreationPreset => ({
      projectId,
      name: 'Opus',
      cwd: 'D:/used',
      firstTab: { ...customAgentTab({ id: 'a1', command })!, cwd: 'D:/used' },
    })

  it('repeats a custom agent in its own project', () => {
    const { used } = setup(customPreset('claude --model opus'))
    repeatIn(used.id)

    expect(create).toHaveBeenCalledExactlyOnceWith(used.id, {
      name: 'Opus',
      cwd: 'D:/used',
      firstTab: {
        type: 'claude',
        extraArgs: ['--model', 'opus'],
        customLaunch: { agentId: 'a1' },
        cwd: 'D:/used',
      },
    })
    expect(useUiStore.getState().openModal).toBeNull()
  })

  it('leaves the folder of the project alone', async () => {
    const { used } = setup((projectId) => {
      const preset = customPreset('claude --model opus')(projectId)
      return { ...preset, cwd: 'D:/opus', firstTab: { ...preset.firstTab, cwd: 'D:/opus' } }
    })
    repeatIn(used.id)

    await vi.waitFor(() => expect(store().projects[0].terminals).toHaveLength(1))
    expect(store().projects[0]).toMatchObject({
      defaultCwd: 'D:/used',
      terminals: [{ cwd: 'D:/opus' }],
    })
  })

  it('opens the dialog instead of running the command in another project', () => {
    const { other } = setup(customPreset('claude --model opus'))
    repeatIn(other.id)

    expect(create).not.toHaveBeenCalled()
    expect(useUiStore.getState()).toMatchObject({
      openModal: 'newTerminal',
      modalContext: { projectId: other.id },
    })
  })

  it('goes to the conversation when it is already open', async () => {
    const { used } = setup(customPreset('claude --continue'))
    repeatIn(used.id)
    await vi.waitFor(() => expect(store().projects[0].terminals).toHaveLength(1))
    repeatIn(used.id)

    expect(create).toHaveBeenCalledTimes(1)
    expect(useUiStore.getState().activeTerminal?.terminalId).toBe(
      store().projects[0].terminals[0].id,
    )
  })

  it('repeats a built-in agent in another project with that project folder', () => {
    const { other } = setup((projectId) => ({
      projectId,
      name: 'Claude Code',
      cwd: 'D:/used',
      firstTab: { type: 'claude' as const, cwd: 'D:/used', extraArgs: ['--resume', 'x'] },
    }))
    repeatIn(other.id)

    expect(create).toHaveBeenCalledExactlyOnceWith(other.id, {
      name: 'Claude Code',
      cwd: 'D:/other',
      firstTab: { type: 'claude', cwd: 'D:/other', extraArgs: ['--resume', 'x'] },
    })
  })

  it('asks for the folder when the other project has none', () => {
    setup((projectId) => ({
      projectId,
      name: 'Claude Code',
      cwd: 'D:/used',
      firstTab: { type: 'claude' as const, cwd: 'D:/used' },
    }))
    const empty = store().createProject({ name: 'Empty' })
    repeatIn(empty.id)

    expect(create).not.toHaveBeenCalled()
    expect(useUiStore.getState().openModal).not.toBeNull()
  })

  it('treats a preset saved without a project as coming from another project', () => {
    const preset = {
      name: 'Claude Code',
      cwd: 'D:/used',
      firstTab: { type: 'claude' as const, cwd: 'D:/used', extraArgs: ['--resume', 'x'] },
    }
    const { other } = setup(() => preset)
    repeatIn(other.id)

    expect(create).toHaveBeenCalledExactlyOnceWith(other.id, {
      name: 'Claude Code',
      cwd: 'D:/other',
      firstTab: { type: 'claude', cwd: 'D:/other', extraArgs: ['--resume', 'x'] },
    })
  })
})
