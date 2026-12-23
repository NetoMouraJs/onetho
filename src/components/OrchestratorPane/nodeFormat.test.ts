import { describe, expect, it } from 'vitest'

import { formatJobTokens } from './nodeFormat'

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
