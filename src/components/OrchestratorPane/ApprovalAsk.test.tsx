import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TFunction } from '../../lib/i18n'
import type { OrchestratorJob, OrchestratorPendingApproval } from '../../lib/tauri'
import { ApprovalAsk } from './index'

afterEach(() => {
  cleanup()
})

const t = ((key: string) => key) as TFunction

const job = {
  id: 'job-1',
  cwd: 'C:\\repo',
  status: 'blocked',
} as OrchestratorJob

const question: OrchestratorPendingApproval = {
  kind: 'question',
  questionId: 'q-1',
  question: 'Which folder should I use?',
  askedAtMs: 1,
}

const approval: OrchestratorPendingApproval = {
  rpcId: 4,
  kind: 'command',
  command: 'npm test',
  cwd: null,
  reason: null,
  askedAtMs: 1,
}

describe('ApprovalAsk', () => {
  it('shows a question and sends the reply', () => {
    const onReply = vi.fn()
    render(
      <ApprovalAsk
        job={job}
        ask={question}
        answering={false}
        onAnswer={vi.fn()}
        onReply={onReply}
        t={t}
      />,
    )

    expect(screen.getByText('Which folder should I use?')).toBeTruthy()
    expect(screen.queryByText('orchestrator.answerAccept')).toBeNull()
    const send = screen.getByRole('button', { name: 'orchestrator.questionSend' })
    expect(send).toHaveProperty('disabled', true)
    fireEvent.change(screen.getByPlaceholderText('orchestrator.questionPlaceholder'), {
      target: { value: '  the second one  ' },
    })
    fireEvent.click(send)
    expect(onReply).toHaveBeenCalledWith('job-1', 'q-1', 'the second one')
  })

  it('keeps the approval buttons for a command', () => {
    render(
      <ApprovalAsk
        job={{ ...job, capabilities: { answer: true } } as OrchestratorJob}
        ask={approval}
        answering={false}
        onAnswer={vi.fn()}
        t={t}
      />,
    )

    expect(screen.getByRole('button', { name: 'orchestrator.answerAccept' })).toBeTruthy()
    expect(screen.queryByPlaceholderText('orchestrator.questionPlaceholder')).toBeNull()
  })
})
