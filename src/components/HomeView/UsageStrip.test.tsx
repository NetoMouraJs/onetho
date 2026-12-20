import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_PREFERENCES } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import type { ClaudeUsage } from '../../lib/tauri'
import { UsageStrip } from './UsageStrip'

// When the next request may reach a provider; 0 means right away.
const gate = vi.hoisted(() => ({ nextRequestAt: 0 }))

vi.mock('../../lib/i18n', () => ({ useT: () => (key: string) => key, getLocale: () => 'en' }))
vi.mock('./ActivityGraph', () => ({ ActivityGraph: () => null }))
vi.mock('../../lib/claudeUsageCache', () => ({
  loadClaudeUsage: vi.fn(async () => null),
  claudeUsageNextRequestAt: () => 0,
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
}))

const claudeReading: ClaudeUsage = {
  five_hour: { utilization: 12, resets_at: '2026-10-20T12:00:00Z' },
  seven_day: { utilization: 30, resets_at: '2026-10-27T12:00:00Z' },
  seven_day_opus: { utilization: 5, resets_at: '2026-10-27T12:00:00Z' },
}

beforeEach(() => {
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
  ['codex', 'usageShowCodex'],
  ['antigravity', 'usageShowAntigravity'],
  ['kimi', 'usageShowKimi'],
  ['openrouter', 'usageShowOpenRouter'],
] as const

describe.each(providerCases)('%s usage card states', (provider, preference) => {
  beforeEach(() => {
    gate.nextRequestAt = 0
    useProjectsStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        usageShowClaude: false,
        usageShowCodex: false,
        usageShowAntigravity: false,
        usageShowKimi: false,
        usageShowOpenRouter: false,
        [preference]: true,
        usageAccess: { ...state.preferences.usageAccess, [provider]: true },
      },
    }))
    useUiStore.getState().setUsageStatus(provider, { error: null, retryAt: null, loading: false })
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

  it('offers a refresh again once a request can go out', () => {
    render(<UsageStrip showActivity={false} />)

    expect(screen.getByTitle('widget.tryAgain')).toBeEnabled()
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
