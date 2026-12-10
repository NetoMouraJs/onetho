import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { type RuntimeSnapshot, updatePtyRuntimeMeta } from '../lib/tauri'
import { useTerminalsStore } from '../stores/terminalsStore'
import { useUiStore } from '../stores/uiStore'
import { useResourceSupervisor } from './useResourceSupervisor'

const SAMPLE_INTERVAL_MS = 5_000

vi.mock('../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/tauri')>()),
  setResourcePolicy: vi.fn(async () => {}),
  updatePtyRuntimeMeta: vi.fn(async () => {}),
  getRuntimeSnapshot: vi.fn(async (): Promise<RuntimeSnapshot> => ({
    sampledAtMs: Date.now(),
    memory: {
      total_mb: 0,
      app_mb: 0,
      webview_mb: 0,
      ptys_mb: 0,
      process_count: 0,
      system_total_mb: 8192,
      system_available_mb: 8192,
    },
    privateCommitMb: 0,
    effectiveTotalMb: 0,
    ptys: [],
    pressure: {
      level: 'normal',
      spawnBlocked: false,
      automatic: false,
      candidateCount: 0,
      lastSuspendedId: null,
    },
  })),
  listenMemoryRelief: vi.fn(async () => () => {}),
  listenPtySuspended: vi.fn(async () => () => {}),
}))

afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState())
  useTerminalsStore.getState().reset()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('keeps an inspector PTY visible, focused, and protected across samples until the inspector closes', async () => {
  vi.useFakeTimers()
  const ptyId = 'orchestrator-shell-42'
  useTerminalsStore.getState().registerPty(ptyId)
  useUiStore.getState().setInspectorPty(ptyId)

  renderHook(() => useResourceSupervisor(true))
  await act(async () => vi.advanceTimersByTimeAsync(0))

  const openInspector = [
    expect.objectContaining({ id: ptyId, visible: true, focused: true, protected: true }),
  ]
  expect(updatePtyRuntimeMeta).toHaveBeenNthCalledWith(1, openInspector)

  await act(async () => vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS))
  expect(updatePtyRuntimeMeta).toHaveBeenNthCalledWith(2, openInspector)

  useUiStore.getState().setInspectorPty(null)
  await act(async () => vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS))
  expect(updatePtyRuntimeMeta).toHaveBeenNthCalledWith(3, [
    expect.objectContaining({ id: ptyId, visible: false, focused: false, protected: false }),
  ])
})
