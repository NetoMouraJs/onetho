import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '../stores/uiStore'
import {
  getCachedCodexUsage,
  loadCodexUsage,
  receiveCodexSessionUsage,
  resetCodexUsageSources,
} from './codexUsageCache'
import type { CodexUsage } from './tauri'
import { clearAllTtlCaches } from './ttlCache'
import { setUsageAccess } from './usageAccess'

const { getCodexUsage } = vi.hoisted(() => ({ getCodexUsage: vi.fn() }))
vi.mock('./tauri', () => ({ getCodexUsage }))

const window = (used: number, minutes: number) => ({
  used_percent: used,
  window_minutes: minutes,
  resets_at_ms: 0,
})

const usage = (used: number, credits = 0): CodexUsage => ({
  primary: window(used, 300),
  secondary: window(10, 10_080),
  plan: 'plus',
  rate_limited: false,
  reset_credits: credits,
  reset_credit_items: [],
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-19T20:00:00Z'))
  clearAllTtlCaches()
  resetCodexUsageSources()
  setUsageAccess({ codex: true })
  getCodexUsage.mockReset()
  useUiStore.setState({ codexUsage: null, codexUsageSource: null })
  useUiStore.getState().setUsageStatus('codex', { loading: false, error: null, retryAt: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Codex usage sources', () => {
  it('shows a pushed session reading and serves it without calling the API', async () => {
    receiveCodexSessionUsage({ usage: usage(36), at_ms: Date.now() })

    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(36)
    expect(useUiStore.getState().codexUsageSource).toEqual({ kind: 'session', at: Date.now() })
    expect((await getCachedCodexUsage()).primary.used_percent).toBe(36)
    expect(getCodexUsage).not.toHaveBeenCalled()
  })

  it('asks the API on a forced read, even with a recent session reading', async () => {
    receiveCodexSessionUsage({ usage: usage(36), at_ms: Date.now() })
    getCodexUsage.mockResolvedValueOnce(usage(40))

    expect((await getCachedCodexUsage(true)).primary.used_percent).toBe(40)
    expect(useUiStore.getState().codexUsageSource).toEqual({ kind: 'api', at: Date.now() })
  })

  it('goes back to the API once the session reading is old', async () => {
    receiveCodexSessionUsage({ usage: usage(36), at_ms: Date.now() })
    vi.advanceTimersByTime(10 * 60_000)
    getCodexUsage.mockResolvedValueOnce(usage(41))

    expect((await getCachedCodexUsage()).primary.used_percent).toBe(41)
  })

  it('ignores a session reading older than what the API or an earlier push said', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))
    await getCachedCodexUsage(true)
    useUiStore.setState({ codexUsage: usage(40) })

    receiveCodexSessionUsage({ usage: usage(30), at_ms: Date.now() - 1_000 })
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(40)

    vi.advanceTimersByTime(2_000)
    receiveCodexSessionUsage({ usage: usage(45), at_ms: Date.now() })
    receiveCodexSessionUsage({ usage: usage(44), at_ms: Date.now() - 500 })
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(45)
  })

  it('keeps the reset credits only the API reports', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40, 2))
    await getCachedCodexUsage(true)
    vi.advanceTimersByTime(1_000)

    receiveCodexSessionUsage({ usage: usage(45), at_ms: Date.now() })

    expect(useUiStore.getState().codexUsage?.reset_credits).toBe(2)
  })

  it('shows nothing pushed while Codex usage reading is off', () => {
    setUsageAccess({ codex: false })

    receiveCodexSessionUsage({ usage: usage(36), at_ms: Date.now() })

    expect(useUiStore.getState().codexUsage).toBeNull()
  })
})

/** Lets the next read reach the API: past the cached reading and the gap between requests. */
function nextRead() {
  clearAllTtlCaches()
  vi.advanceTimersByTime(31_000)
}

describe('Codex usage load', () => {
  it('writes an API reading and its source to the store', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))

    expect((await loadCodexUsage())?.primary.used_percent).toBe(40)
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(40)
    expect(useUiStore.getState().codexUsageSource).toEqual({ kind: 'api', at: Date.now() })
    expect(useUiStore.getState().usageStatus.codex).toMatchObject({ loading: false, error: null })
  })

  it('shows a recent session reading without calling the API', async () => {
    receiveCodexSessionUsage({ usage: usage(36), at_ms: Date.now() })

    expect((await loadCodexUsage())?.primary.used_percent).toBe(36)
    expect(getCodexUsage).not.toHaveBeenCalled()
  })

  it('keeps the last reading through two failed background reads and drops it on the third', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))
    await loadCodexUsage()
    getCodexUsage.mockRejectedValue('request failed: connection refused')

    nextRead()
    await loadCodexUsage()
    nextRead()
    await loadCodexUsage()
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(40)
    expect(useUiStore.getState().usageStatus.codex.error).toBe('unavailable')

    nextRead()
    expect(await loadCodexUsage()).toBeNull()
    expect(useUiStore.getState().codexUsage).toBeNull()
  })

  it('drops the reading at once when a forced read fails', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))
    await loadCodexUsage()
    getCodexUsage.mockRejectedValueOnce('request failed: connection refused')

    nextRead()
    expect(await loadCodexUsage(true)).toBeNull()
    expect(useUiStore.getState().codexUsage).toBeNull()
    expect(useUiStore.getState().usageStatus.codex.error).toBe('unavailable')
  })

  it('tells a missing sign-in from a failed read', async () => {
    getCodexUsage.mockRejectedValueOnce('no_oauth_token')

    await loadCodexUsage(true)
    expect(useUiStore.getState().usageStatus.codex.error).toBe('no_token')
  })

  it('waits out the cooldown after the API answers 429, keeping the reading', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))
    await loadCodexUsage()
    getCodexUsage.mockRejectedValueOnce('API returned 429 Too Many Requests')

    nextRead()
    await loadCodexUsage()
    expect(useUiStore.getState().usageStatus.codex).toMatchObject({
      error: 'rate_limited',
      retryAt: Date.now() + 60_000,
    })

    // Still inside the cooldown: the request is held back and nothing changes.
    nextRead()
    await loadCodexUsage(true)
    expect(getCodexUsage).toHaveBeenCalledTimes(2)
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(40)
  })

  it('keeps the reading when the API answers a forced read with 429', async () => {
    getCodexUsage.mockResolvedValueOnce(usage(40))
    await loadCodexUsage()
    getCodexUsage.mockRejectedValueOnce('API returned 429 Too Many Requests')

    nextRead()
    expect((await loadCodexUsage(true))?.primary.used_percent).toBe(40)
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(40)
    expect(useUiStore.getState().usageStatus.codex.error).toBe('rate_limited')
  })

  it('starts counting failures over once a session reading is pushed', async () => {
    getCodexUsage.mockRejectedValue('request failed: connection refused')
    await loadCodexUsage()
    nextRead()
    await loadCodexUsage()

    receiveCodexSessionUsage({ usage: usage(45), at_ms: Date.now() })
    vi.advanceTimersByTime(11 * 60_000)
    await loadCodexUsage()
    expect(getCodexUsage).toHaveBeenCalledTimes(3)
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(45)
  })

  it('starts counting failures over once a read is served by the session', async () => {
    receiveCodexSessionUsage({ usage: usage(45), at_ms: Date.now() })
    getCodexUsage.mockRejectedValue('request failed: connection refused')
    await loadCodexUsage(true)
    nextRead()
    await loadCodexUsage(true)

    await loadCodexUsage()
    vi.advanceTimersByTime(11 * 60_000)
    await loadCodexUsage()
    expect(getCodexUsage).toHaveBeenCalledTimes(3)
    expect(useUiStore.getState().codexUsage?.primary.used_percent).toBe(45)
  })
})
