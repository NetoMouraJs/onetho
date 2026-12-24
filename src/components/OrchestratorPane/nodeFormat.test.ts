import { describe, expect, it } from 'vitest'

import { formatJobTokens, outcomeLabel } from './nodeFormat'

describe('outcomeLabel', () => {
  const t = ((key: string) => key) as Parameters<typeof outcomeLabel>[1]

  it('names a worker that ran out of quota and leaves other outcomes as they are', () => {
    expect(outcomeLabel('usage_limit', t)).toBe('orchestrator.outcomeUsageLimit')
    expect(outcomeLabel('failed', t)).toBe('failed')
  })
})

describe('formatJobTokens', () => {
  const tokens = { total: { totalTokens: 844_402 } }

  it('shows the total without a limit', () => {
    expect(formatJobTokens({ tokens })).toBe('844k')
  })

  it('shows what the limit counts, not the total with the cache, beside the limit', () => {
    expect(formatJobTokens({ tokens, tokenSpend: 101_362, tokenLimit: 1_000_000 })).toBe(
      '101k / 1000k',
    )
    expect(formatJobTokens({ tokens: null, tokenSpend: 0, tokenLimit: 500 })).toBe('0 / 500')
  })
})
