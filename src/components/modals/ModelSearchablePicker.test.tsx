import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ModelSearchablePicker } from './ModelSearchablePicker'

afterEach(cleanup)

const options = [
  { id: 'opus', label: 'Opus (Anthropic)' },
  { id: 'sonnet', label: 'Sonnet (Anthropic)' },
]

describe('ModelSearchablePicker', () => {
  it('shows a saved model that is not in the list', () => {
    render(
      <ModelSearchablePicker
        value="claude-3-7-sonnet"
        onChange={vi.fn()}
        options={options}
        providerName="CLAUDE"
      />,
    )

    expect(screen.getByRole('button', { name: 'Agent model (CLAUDE)' }).textContent).toContain(
      'claude-3-7-sonnet',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Agent model (CLAUDE)' }))
    expect(screen.getByPlaceholderText('Search 2 CLAUDE models…')).toBeTruthy()
  })

  it('does not repeat a model that is already in the list', () => {
    render(
      <ModelSearchablePicker
        value="opus"
        onChange={vi.fn()}
        options={options}
        providerName="CLAUDE"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Agent model (CLAUDE)' }))
    expect(screen.getAllByRole('option')).toHaveLength(2)
    expect(screen.getAllByRole('option', { name: 'Opus (Anthropic)' })).toHaveLength(1)
    expect(screen.queryByRole('option', { name: 'opus' })).toBeNull()
  })

  it('adds nothing when the value is empty', () => {
    render(
      <ModelSearchablePicker value="" onChange={vi.fn()} options={options} providerName="CLAUDE" />,
    )

    expect(screen.getByRole('button', { name: 'Agent model (CLAUDE)' }).textContent).toContain(
      'Opus (Anthropic)',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Agent model (CLAUDE)' }))
    expect(screen.getAllByRole('option')).toHaveLength(2)
    expect(screen.getByPlaceholderText('Search 2 CLAUDE models…')).toBeTruthy()
  })
})
