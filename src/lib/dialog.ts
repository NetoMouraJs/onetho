import { confirm, type DialogFilter, open, save } from '@tauri-apps/plugin-dialog'

import { useUiStore } from '../stores/uiStore'

function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * Asks before a destructive action, and answers no when the question cannot be shown.
 *
 * Never call `window.confirm` instead: the dialog plugin replaces it with an async version, so its
 * result is a promise that every `if` reads as a yes.
 */
export async function confirmAction(message: string): Promise<boolean> {
  if (!isTauriEnv()) return window.confirm(message)
  try {
    return await confirm(message, { title: document.title, kind: 'warning' })
  } catch (error) {
    console.error('Could not show the confirmation dialog:', error)
    return false
  }
}

export type FsBrowserCallback = (path: string | null) => void

let pendingFsResolver: FsBrowserCallback | null = null

export function resolvePendingFsBrowser(path: string | null) {
  if (pendingFsResolver) {
    pendingFsResolver(path)
    pendingFsResolver = null
  }
}

export async function pickDirectory(opts?: { defaultPath?: string }): Promise<string | null> {
  if (!isTauriEnv()) {
    return new Promise<string | null>((resolve) => {
      pendingFsResolver = resolve
      useUiStore.getState().openModal_('fsBrowser', {
        mode: 'folder',
        defaultPath: opts?.defaultPath,
      })
    })
  }
  const result = await open({
    directory: true,
    multiple: false,
    defaultPath: opts?.defaultPath,
  })
  if (typeof result === 'string') return result
  return null
}

export async function pickFile(opts?: {
  title?: string
  filters?: DialogFilter[]
  defaultPath?: string
}): Promise<string | null> {
  if (!isTauriEnv()) {
    return new Promise<string | null>((resolve) => {
      pendingFsResolver = resolve
      useUiStore.getState().openModal_('fsBrowser', {
        mode: 'file',
        title: opts?.title,
        defaultPath: opts?.defaultPath,
      })
    })
  }
  const result = await open({
    directory: false,
    multiple: false,
    title: opts?.title,
    filters: opts?.filters,
    defaultPath: opts?.defaultPath,
  })
  if (typeof result === 'string') return result
  return null
}

export async function saveFile(opts: {
  title?: string
  defaultPath?: string
  filters?: DialogFilter[]
}): Promise<string | null> {
  if (!isTauriEnv()) {
    return new Promise<string | null>((resolve) => {
      pendingFsResolver = resolve
      useUiStore.getState().openModal_('fsBrowser', {
        mode: 'file',
        title: opts.title,
        defaultPath: opts.defaultPath,
      })
    })
  }
  const result = await save({
    title: opts.title,
    defaultPath: opts.defaultPath,
    filters: opts.filters,
  })
  return result ?? null
}
