import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { QuestionReply } from './QuestionReply'

afterEach(cleanup)

describe('QuestionReply', () => {
  it('keeps its own draft when no value is passed', () => {
    const onSend = vi.fn()
    render(<QuestionReply question="Which folder?" sending={false} onSend={onSend} />)
    fireEvent.change(screen.getByPlaceholderText('Write the answer'), {
      target: { value: 'the second one' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSend).toHaveBeenCalledWith('the second one')
  })

  it('shows the draft from optional props and reports edits', () => {
    const onValueChange = vi.fn()
    const { rerender } = render(
      <QuestionReply
        question="Which folder?"
        sending={false}
        onSend={() => {}}
        value="half written"
        onValueChange={onValueChange}
      />,
    )
    expect(screen.getByPlaceholderText('Write the answer')).toHaveProperty('value', 'half written')
    fireEvent.change(screen.getByPlaceholderText('Write the answer'), {
      target: { value: 'half written more' },
    })
    expect(onValueChange).toHaveBeenCalledWith('half written more')
    rerender(
      <QuestionReply
        question="Which folder?"
        sending={false}
        onSend={() => {}}
        value="kept"
        onValueChange={onValueChange}
      />,
    )
    expect(screen.getByPlaceholderText('Write the answer')).toHaveProperty('value', 'kept')
  })
})
