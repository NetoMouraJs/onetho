import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const brand = vi.hoisted(() => ({ sponsorUrl: null as string | null }))
const openInBrowser = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('../../lib/brand', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/brand')>()),
  get BRAND_SPONSOR_URL() {
    return brand.sponsorUrl
  },
}))
vi.mock('../../lib/tauri', () => ({ openInBrowser }))
vi.mock('../../stores/uiStore', () => ({
  useUiStore: (selector: (state: unknown) => unknown) =>
    selector({ openModal: 'sync', closeModal: vi.fn() }),
}))
vi.mock('./sync/CloudCard', () => ({ CloudCard: () => null }))
vi.mock('./sync/FileCard', () => ({ FileCard: () => null }))
vi.mock('./sync/LegacyGistCard', () => ({ LegacyGistCard: () => null }))

import { SyncModal } from './SyncModal'

describe('SyncModal sponsor button', () => {
  beforeEach(() => {
    brand.sponsorUrl = null
    openInBrowser.mockClear()
  })
  afterEach(cleanup)

  it('is hidden while the fork has no sponsor page', () => {
    render(<SyncModal />)

    expect(screen.getByText('Sync your data')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sponsor on GitHub' })).toBeNull()
  })

  it('opens the sponsor page of the fork when there is one', () => {
    brand.sponsorUrl = 'https://example.com/sponsor'
    render(<SyncModal />)

    fireEvent.click(screen.getByRole('button', { name: 'Sponsor on GitHub' }))

    expect(openInBrowser).toHaveBeenCalledWith('https://example.com/sponsor')
  })
})
