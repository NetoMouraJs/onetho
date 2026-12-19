import { useEffect, useMemo, useRef, useState } from 'react'

import { suspendKeybindings } from '../../lib/keybindingSuspension'
import { customAgentTab, type ProjectCustomAgentInput } from '../../lib/projectCustomAgents'
import type { ProjectCustomAgent } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'

/** Ties the form to its submit button, which sits in the dialog's footer. */
export const CUSTOM_AGENT_FORM_ID = 'project-custom-agent-form'

const NO_AGENTS: ProjectCustomAgent[] = []

/** What takes the place of the dialog's content. `agentId` is null for a new entry. */
export type CustomAgentsView =
  { kind: 'manage' } | { kind: 'form'; agentId: string | null; fromManage: boolean }

const MANAGE_VIEW: CustomAgentsView = { kind: 'manage' }

type Options = {
  open: boolean
  projectId: string | undefined
  cwd: string
  inheritedCwd: string
  setCwd: (cwd: string) => void
  /** The chosen entry was deleted, so the dialog goes back to its default agent. */
  onSelectedRemoved: () => void
}

/** The custom agents of one project, as both session dialogs choose and manage them. */
export function useProjectCustomAgents({
  open,
  projectId,
  cwd,
  inheritedCwd,
  setCwd,
  onSelectedRemoved,
}: Options) {
  const agents = useProjectsStore(
    (s) => s.projects.find((project) => project.id === projectId)?.customAgents ?? NO_AGENTS,
  )
  const addAgent = useProjectsStore((s) => s.addProjectCustomAgent)
  const updateAgent = useProjectsStore((s) => s.updateProjectCustomAgent)
  const duplicateAgent = useProjectsStore((s) => s.duplicateProjectCustomAgent)
  const removeAgent = useProjectsStore((s) => s.removeProjectCustomAgent)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [view, setView] = useState<CustomAgentsView | null>(null)
  /** The folder the chosen entry filled in, and the one it replaced. */
  const folder = useRef<{ filled: string; previous: string } | null>(null)
  const manageButtonRef = useRef<HTMLButtonElement>(null)
  const viewWasOpen = useRef(false)

  const selection = useMemo(() => {
    const agent = agents.find((item) => item.id === selectedId)
    const tab = agent && customAgentTab(agent)
    return agent && tab ? { agent, tab } : null
  }, [agents, selectedId])

  useEffect(() => {
    setSelectedId(null)
    setView(null)
    folder.current = null
  }, [open, projectId])

  const back = () =>
    setView((current) => (current?.kind === 'form' && current.fromManage ? MANAGE_VIEW : null))

  // The app closes the dialog on Escape from a window listener, so it is held off meanwhile.
  useEffect(() => {
    if (!open || !view) return
    const release = suspendKeybindings()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      back()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      release()
    }
  }, [open, view])

  useEffect(() => {
    if (!view && viewWasOpen.current) manageButtonRef.current?.focus()
    viewWasOpen.current = view !== null
  }, [view])

  const choose = (agent: ProjectCustomAgent | null) => {
    const untouched = folder.current?.filled === cwd
    const previous = folder.current && untouched ? folder.current.previous : cwd
    const filled = agent && (agent.cwd ?? inheritedCwd)
    folder.current = filled === null ? null : { filled, previous }
    setSelectedId(agent?.id ?? null)
    setCwd(filled ?? previous)
  }

  const save = (input: ProjectCustomAgentInput) => {
    if (!projectId || view?.kind !== 'form') return
    if (view.agentId === null) {
      const created = addAgent(projectId, input)
      if (!created) return
      choose(created)
      setView(null)
      return
    }
    if (!updateAgent(projectId, view.agentId, input)) return
    // A folder typed for this session stays; one the entry filled in follows the edit.
    if (view.agentId === selection?.agent.id && folder.current?.filled === cwd) {
      choose({ ...selection.agent, cwd: input.cwd?.trim() || undefined })
    }
    back()
  }

  const duplicate = (agentId: string) => {
    if (!projectId) return
    const copy = duplicateAgent(projectId, agentId)
    if (copy) choose(copy)
  }

  const remove = (agentId: string) => {
    if (!projectId) return
    removeAgent(projectId, agentId)
    if (agentId !== selection?.agent.id) return
    choose(null)
    onSelectedRemoved()
  }

  return {
    agents,
    /** The chosen entry and the tab it opens, or null while an agent of the app is chosen. */
    selection,
    view,
    manageButtonRef,
    choose,
    back,
    save,
    duplicate,
    remove,
    openNew: () => setView({ kind: 'form', agentId: null, fromManage: view !== null }),
    openEdit: (agentId: string) => setView({ kind: 'form', agentId, fromManage: true }),
    openManage: () => setView(MANAGE_VIEW),
  }
}

export type ProjectCustomAgentsChoice = ReturnType<typeof useProjectCustomAgents>
