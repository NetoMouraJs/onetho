import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_PREFERENCES } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { reloadOpenRouterUsage } from '../../lib/openrouterUsageCache'
import type { ClaudeUsage } from '../../lib/tauri'
import { UsageStrip } from './UsageStrip'

// When the next request may reach a provider; 0 means right away.
const gate = vi.hoisted(() => ({ nextRequestAt: 0 }))

vi.mock('../../lib/i18n', () => ({ useT: () => (key: string) => key, getLocale: () => 'en' }))
vi.mock('./ActivityGraph', () => ({ ActivityGraph: () => null }))
vi.mock('../../lib/claudeUsageCache', () => ({
  loadClaudeUsage: vi.fn(async () => null),
  claudeUsageNextRequestAt: () => gate.nextRequestAt,
}))
vi.mock('../../lib/grokUsageCache', () => ({
  loadGrokUsage: vi.fn(async () => null),
  grokUsageNextRequestAt: () => gate.nextRequestAt,
}))
vi.mock('../../lib/codexUsageCache', () => ({
  loadCodexUsage: vi.fn(async () => null),
  codexUsageNextRequestAt: () => gate.nextRequestAt,
}))
vi.mock('../../lib/kimiUsageCache', () => ({
  loadKimiUsage: vi.fn(async () => null),
  kimiUsageNextRequestAt: () => gate.nextRequestAt,
}))
vi.mock('../../lib/antigravityUsageCache', () => ({
  loadAntigravityUsage: vi.fn(async () => null),
  antigravityUsageNextRequestAt: () => gate.nextRequestAt,
}))
vi.mock('../../lib/openrouterUsageCache', () => ({
  loadOpenRouterUsage: vi.fn(async () => null),
  openRouterUsageNextRequestAt: () => gate.nextRequestAt,
  reloadOpenRouterUsage: vi.fn(async () => null),
}))
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  setOpenRouterManagementKey: vi.fn(async () => undefined),
}))

const claudeReading: ClaudeUsage = {
  five_hour: { utilization: 12, resets_at: '2026-10-20T12:00:00Z' },
  seven_day: { utilization: 30, resets_at: '2026-10-27T12:00:00Z' },
  seven_day_opus: { utilization: 5, resets_at: '2026-10-27T12:00:00Z' },
}

const RESETS_AT = '2026-10-27T12:00:00Z'
const quotaWindow = { label: 'week', used_percent: 12, resets_at: RESETS_AT }
const codexWindow = { used_percent: 12, window_minutes: 300, resets_at_ms: 0 }
/** One reading per provider, as the store holds it. */
const readings = {
  claude: { claudeUsage: claudeReading },
  codex: {
    codexUsage: {
      primary: codexWindow,
      secondary: codexWindow,
      plan: 'plus',
      rate_limited: false,
      reset_credits: 0,
    },
  },
  antigravity: {
    antigravityUsage: {
      status: 'ready',
      cli_path: '',
      used_percent: 12,
      rate_limited: false,
      buckets: [{ ...quotaWindow, models: [], remaining_percent: 88 }],
    },
  },
  kimi: { kimiUsage: { status: 'ready', windows: [quotaWindow] } },
  grok: {
    grokUsage: {
      status: 'ready',
      subscription_tier: '',
      rate_limited: false,
      windows: [quotaWindow],
    },
  },
  openrouter: {
    openrouterUsage: {
      status: 'ready',
      has_api_key: true,
      has_management_key: false,
      key_error: null,
      management_error: null,
      account: null,
      key: null,
      budget: null,
      activity: null,
      headline: { source: 'key', used_percent: 12, remaining_usd: 8, total_usd: 10 },
      daily_burn_usd: null,
      days_left: null,
    },
  },
} satisfies Record<string, Partial<ReturnType<typeof useUiStore.getState>>>

beforeEach(() => {
  gate.nextRequestAt = 0
  useProjectsStore.setState({
    preferences: {
      ...DEFAULT_PREFERENCES,
      usageShowClaude: true,
      usageShowCodex: false,
      usageShowAntigravity: false,
      usageShowKimi: false,
      usageAccess: { ...DEFAULT_PREFERENCES.usageAccess, claude: true },
    },
  })
  useUiStore.setState({
    claudeUsage: claudeReading,
    claudePlanLabel: null,
  })
  useUiStore.getState().setUsageStatus('claude', { error: null, retryAt: null, loading: false })
})

describe('Claude usage card plan label', () => {
  it('shows the account plan when OAuth metadata provides one', () => {
    useUiStore.setState({ claudePlanLabel: 'pro' })
    render(<UsageStrip showActivity={false} />)
    expect(screen.getByText('pro')).toBeInTheDocument()
  })

  it('shows no plan label when the plan is unknown', () => {
    render(<UsageStrip showActivity={false} />)
    expect(screen.queryByText('max · 5x')).not.toBeInTheDocument()
    expect(screen.queryByText('pro')).not.toBeInTheDocument()
  })
})

const providerCases = [
  ['claude', 'usageShowClaude'],
  ['codex', 'usageShowCodex'],
  ['antigravity', 'usageShowAntigravity'],
  ['kimi', 'usageShowKimi'],
  ['grok', 'usageShowGrok'],
  ['openrouter', 'usageShowOpenRouter'],
] as const

describe.each(providerCases)('%s usage card states', (provider, preference) => {
  beforeEach(() => {
    useProjectsStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        usageShowClaude: false,
        usageShowCodex: false,
        usageShowAntigravity: false,
        usageShowKimi: false,
        usageShowGrok: false,
        usageShowOpenRouter: false,
        [preference]: true,
        usageAccess: { ...state.preferences.usageAccess, [provider]: true },
      },
    }))
    useUiStore.setState({
      claudeUsage: null,
      codexUsage: null,
      antigravityUsage: null,
      kimiUsage: null,
      grokUsage: null,
      openrouterUsage: null,
    })
    useUiStore.getState().setUsageStatus(provider, { error: null, retryAt: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('says a read is on its way while there is no reading to show', () => {
    useUiStore.getState().setUsageStatus(provider, { loading: true })
    render(<UsageStrip showActivity={false} />)

    expect(screen.getByRole('status')).toHaveTextContent('widget.usageLoading')
    expect(screen.getByTitle('widget.tryAgain')).toBeDisabled()
  })

  it('keeps refresh off, saying until when, while a request would not go out', () => {
    gate.nextRequestAt = Date.now() + 60_000
    render(<UsageStrip showActivity={false} />)

    expect(screen.getByTitle('widget.usageRetryAt')).toBeDisabled()
  })

  it('offers a refresh again on its own once a request can go out', () => {
    vi.useFakeTimers()
    gate.nextRequestAt = Date.now() + 60_000
    render(<UsageStrip showActivity={false} />)
    expect(screen.getByTitle('widget.usageRetryAt')).toBeDisabled()

    act(() => {
      vi.advanceTimersByTime(60_100)
    })
    expect(screen.getByTitle('widget.tryAgain')).toBeEnabled()
  })

  it('keeps the reading on screen while a new read is on its way', () => {
    useUiStore.setState(readings[provider])
    useUiStore.getState().setUsageStatus(provider, { loading: true })
    render(<UsageStrip showActivity={false} />)

    expect(screen.queryByText('widget.usageLoading')).not.toBeInTheDocument()
    expect(screen.queryByText('widget.usageUnavailable')).not.toBeInTheDocument()
    expect(screen.getAllByText('widget.live').length).toBeGreaterThan(0)
    expect(screen.getByTitle('widget.refreshUsage')).toBeDisabled()
  })

  it('shows the cooldown after the provider refused a request', () => {
    const retryAt = Date.now() + 60_000
    gate.nextRequestAt = retryAt
    useUiStore.getState().setUsageStatus(provider, { error: 'rate_limited', retryAt })
    render(<UsageStrip showActivity={false} />)

    expect(screen.getByText('widget.usageRateLimited')).toBeInTheDocument()
    expect(screen.getByText('widget.usageRetryAt')).toBeInTheDocument()
  })

  it('says usage is unavailable after a failed read', () => {
    useUiStore.getState().setUsageStatus(provider, { error: 'unavailable', retryAt: null })
    render(<UsageStrip showActivity={false} />)

    expect(screen.getByText('widget.usageUnavailable')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('OpenRouter management key form', () => {
  it('reads usage again with the new key as soon as it is saved', async () => {
    useProjectsStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        usageShowClaude: false,
        usageShowOpenRouter: true,
        usageAccess: { ...state.preferences.usageAccess, openrouter: true },
      },
    }))
    useUiStore.setState({
      openrouterUsage: { ...readings.openrouter.openrouterUsage, status: 'no_key', headline: null },
    })
    render(<UsageStrip showActivity={false} />)

    fireEvent.change(screen.getByLabelText('openrouter.keyAddTitle'), { target: { value: 'test' } })
    fireEvent.click(screen.getByText('openrouter.keySave'))
    await waitFor(() => expect(reloadOpenRouterUsage).toHaveBeenCalledTimes(1))
  })
})
