import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '../stores/uiStore'
import { loadOpenRouterUsage, reloadOpenRouterUsage } from './openrouterUsageCache'
import type { OpenRouterUsage } from './tauri'
import { clearAllTtlCaches } from './ttlCache'
import { setUsageAccess } from './usageAccess'

const { getOpenRouterUsage } = vi.hoisted(() => ({ getOpenRouterUsage: vi.fn() }))
vi.mock('./tauri', () => ({ getOpenRouterUsage }))

const usage = (hasManagementKey: boolean): OpenRouterUsage => ({
  status: 'ready',
  has_api_key: true,
  has_management_key: hasManagementKey,
  key_error: null,
  management_error: null,
  account: null,
  key: null,
  budget: null,
  activity: null,
  headline: null,
  daily_burn_usd: null,
  days_left: null,
})

const shown = () => useUiStore.getState().openrouterUsage?.has_management_key

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-19T20:00:00Z'))
  window.localStorage.clear()
  clearAllTtlCaches()
  setUsageAccess({ openrouter: true })
  getOpenRouterUsage.mockReset()
  useUiStore.setState({ openrouterUsage: null })
})

afterEach(() => {
  // Leaves the gap between requests behind, so the next test starts free to read.
  vi.advanceTimersByTime(60_000)
  vi.useRealTimers()
})

describe('OpenRouter usage after the management key changed', () => {
  it('reads at once, without waiting for the gap or reusing the cached reading', async () => {
    getOpenRouterUsage.mockResolvedValueOnce(usage(false)).mockResolvedValueOnce(usage(true))
    await reloadOpenRouterUsage()
    await loadOpenRouterUsage(true)
    expect(getOpenRouterUsage).toHaveBeenCalledTimes(1)

    await reloadOpenRouterUsage()
    expect(getOpenRouterUsage).toHaveBeenCalledTimes(2)
    expect(shown()).toBe(true)
  })

  it('does not settle for a read that left with the old key', async () => {
    let answerOld: (value: OpenRouterUsage) => void = () => {}
    getOpenRouterUsage
      .mockResolvedValueOnce(usage(false))
      .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
      .mockResolvedValueOnce(usage(true))
    await reloadOpenRouterUsage()
    vi.advanceTimersByTime(31_000)
    void loadOpenRouterUsage(true)
    const reload = reloadOpenRouterUsage()
    answerOld(usage(false))

    await reload
    expect(getOpenRouterUsage).toHaveBeenCalledTimes(3)
    expect(shown()).toBe(true)
  })
})
