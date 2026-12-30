import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import { isCwdWithin } from './paths'
import { gitExternalRepositoryRoot } from './tauri/git'
import type { OrchestratorPlanner } from './tauri/orchestrator'
import { getProjectRepoRoot } from './terminalFactory'
import type { Project } from './types'

export function isExternalPlanner(id: string | null): boolean {
  return id?.startsWith('session-') ?? false
}

function projectFolder(project: Project): string {
  return project.defaultCwd?.trim() || getProjectRepoRoot(project)
}

function containingProject(projects: readonly Project[], cwd: string): Project | null {
  let best: Project | null = null
  let bestFolder = ''
  for (const project of projects) {
    const folder = projectFolder(project)
    if (!isCwdWithin(cwd, folder)) continue
    if (!best || (isCwdWithin(folder, bestFolder) && !isCwdWithin(bestFolder, folder))) {
      best = project
      bestFolder = folder
    }
  }
  return best
}

export type RepositoryRoots = ReadonlyMap<string, string | null>
const EMPTY: readonly OrchestratorPlanner[] = []
let roots: RepositoryRoots = new Map()
const pending = new Set<string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const RETRY_DELAY_MS = 30_000
/** After this many failures the folder counts as one without Git, so nothing waits for it. */
const MAX_LOOKUP_ATTEMPTS = 3
/** It is still asked again now and then: a network drive may come back. */
const SLOW_RETRY_DELAY_MS = 5 * 60_000
const retryAt = new Map<string, number>()
const attempts = new Map<string, number>()
const consumers = new Map<string, { count: number; timer?: ReturnType<typeof setTimeout> }>()

function publish(folder: string, root: string | null): void {
  if (roots.get(folder) === root) return
  roots = new Map(roots).set(folder, root)
  listeners.forEach((listener) => listener())
}

function lookup(folder: string): void {
  const active = consumers.get(folder)
  if (!active || pending.has(folder) || active.timer !== undefined) return
  const deadline = retryAt.get(folder)
  if (deadline === undefined && roots.has(folder)) return
  if (deadline !== undefined && deadline > Date.now()) {
    active.timer = setTimeout(() => {
      active.timer = undefined
      lookup(folder)
    }, deadline - Date.now())
    return
  }

  pending.add(folder)
  void gitExternalRepositoryRoot(folder).then(
    (root) => {
      pending.delete(folder)
      retryAt.delete(folder)
      attempts.delete(folder)
      publish(folder, root)
    },
    () => {
      pending.delete(folder)
      const nextAttempt = (attempts.get(folder) ?? 0) + 1
      attempts.set(folder, nextAttempt)
      const givenUp = nextAttempt >= MAX_LOOKUP_ATTEMPTS
      retryAt.set(folder, Date.now() + (givenUp ? SLOW_RETRY_DELAY_MS : RETRY_DELAY_MS))
      if (givenUp) publish(folder, null)
      lookup(folder)
    },
  )
}

function retainFolder(folder: string): () => void {
  const active = consumers.get(folder) ?? { count: 0 }
  active.count++
  consumers.set(folder, active)
  lookup(folder)
  return () => {
    active.count--
    if (active.count > 0) return
    clearTimeout(active.timer)
    consumers.delete(folder)
    attempts.delete(folder)
    retryAt.delete(folder)
  }
}

export function useExternalRepositoryRoots(
  projects: readonly Project[],
  planners: readonly OrchestratorPlanner[] = EMPTY,
): RepositoryRoots {
  const snapshot = useSyncExternalStore(subscribe, () => roots)
  const held = useRef(new Map<string, () => void>())
  useEffect(() => {
    const folders = new Set<string>()
    for (const planner of planners) {
      if (!isExternalPlanner(planner.id) || !planner.cwd) continue
      folders.add(planner.cwd)
    }
    if (folders.size) {
      projects.forEach((project) => folders.add(projectFolder(project)))
    }
    folders.delete('')
    for (const folder of folders) {
      if (!held.current.has(folder)) held.current.set(folder, retainFolder(folder))
    }
    for (const [folder, release] of [...held.current]) {
      if (folders.has(folder)) continue
      release()
      held.current.delete(folder)
    }
  }, [projects, planners])
  useEffect(
    () => () => {
      for (const release of held.current.values()) release()
      held.current.clear()
    },
    [],
  )
  return snapshot
}

// Views keep their last assignment while the project list changes. Pane creation uses the
// raw roots and waits for every candidate before choosing a project.
export function useExternalProjectView(
  projects: readonly Project[],
  planners: readonly OrchestratorPlanner[] = EMPTY,
) {
  const roots = useExternalRepositoryRoots(projects, planners)
  const previous = useRef<{ projects: readonly Project[]; roots: RepositoryRoots } | null>(null)
  const waiting = projects.some((project) => {
    const folder = projectFolder(project)
    return folder && !roots.has(folder)
  })
  const last = waiting ? previous.current : null
  useEffect(() => {
    if (!last) {
      previous.current = { projects, roots }
      return
    }
    // A session can fall back to its folder even before all project lookups finish.
    const retained = new Map(last.roots)
    for (const planner of planners) {
      if (planner.cwd && roots.get(planner.cwd) === null) retained.set(planner.cwd, null)
    }
    previous.current = { projects: last.projects, roots: retained }
  }, [last, projects, roots, planners])

  return useCallback(
    (planner: OrchestratorPlanner | undefined, cwd: string) => {
      if (last && planner?.cwd && last.roots.has(planner.cwd)) {
        const retained = projects.filter((project) =>
          last.projects.some(
            (item) => item.id === project.id && projectFolder(item) === projectFolder(project),
          ),
        )
        return externalProjectFor(retained, planner, cwd, last.roots)
      }
      return externalProjectFor(projects, planner, cwd, roots)
    },
    [last, projects, roots],
  )
}

function sameFolder(a: string, b: string): boolean {
  return isCwdWithin(a, b) && isCwdWithin(b, a)
}

// Undefined means the repository lookup is pending. Null means no project matched.
export function externalProjectFor(
  projects: readonly Project[],
  planner: OrchestratorPlanner | undefined,
  workCwd: string,
  repositoryRoots: RepositoryRoots,
): Project | null | undefined {
  if (planner?.cwd) {
    const root = repositoryRoots.get(planner.cwd)
    if (root === undefined) return undefined
    if (root) {
      const matches: Project[] = []
      for (const project of projects) {
        const folder = projectFolder(project)
        if (!folder) continue
        const candidate = repositoryRoots.get(folder)
        if (candidate === undefined) return undefined
        if (candidate && sameFolder(root, candidate)) matches.push(project)
      }
      if (matches.length) {
        return (
          containingProject(matches, planner.cwd) ??
          matches.find((project) => sameFolder(projectFolder(project), root)) ??
          matches[0]
        )
      }
    }
    const direct = containingProject(projects, planner.cwd)
    if (direct) return direct
  }
  return containingProject(projects, workCwd)
}
