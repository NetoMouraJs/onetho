import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type { TFunction } from '../../lib/i18n'
import {
  type OrchestratorOalTimeline,
  orchestratorOalTimeline,
  orchestratorOalValidate,
} from '../../lib/tauri/orchestrator'
import { OpenAgentLinkSection } from './OpenAgentLinkSection'

vi.mock('../../lib/tauri/orchestrator', () => ({
  orchestratorOalLink: vi.fn(),
  orchestratorOalTimeline: vi.fn(),
  orchestratorOalValidate: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const t: TFunction = (key) => key
const timestamp = '2026-12-10T12:00:00.000Z'
const receipt = { eventId: 'ack', participantId: 'architect', timestamp }
const timeline: OrchestratorOalTimeline = {
  link: {
    roomId: 'room',
    questionId: 'question',
    architectId: 'architect',
    developerId: 'developer',
  },
  question: {
    eventId: 'sent-question',
    messageId: 'question',
    senderId: 'architect',
    recipientId: 'developer',
    recipientRole: null,
    timestamp,
    sequence: 1,
    receipt: null,
  },
  replies: [
    {
      eventId: 'sent-reply',
      messageId: 'reply',
      senderId: 'developer',
      recipientId: 'architect',
      recipientRole: null,
      timestamp,
      sequence: 2,
      receipt,
    },
  ],
  validation: null,
}

function openSection(cancelled = false) {
  const { container } = render(<OpenAgentLinkSection jobId="job-1" cancelled={cancelled} t={t} />)
  expect(orchestratorOalTimeline).not.toHaveBeenCalled()
  const details = container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
}

it('keeps an acknowledged reply pending until an explicit decision is saved', async () => {
  vi.mocked(orchestratorOalTimeline).mockResolvedValue(timeline)
  vi.mocked(orchestratorOalValidate).mockResolvedValue({
    ...timeline,
    validation: { replyId: 'reply', evidence: 'npm test', decision: 'accepted', decidedAtMs: 1 },
  })
  openSection()

  await screen.findByText('orchestrator.oal.pending')
  expect(screen.getByText('orchestrator.oal.received', { exact: false })).toBeTruthy()
  const save = screen.getByRole('button', { name: 'orchestrator.oal.save' }) as HTMLButtonElement
  expect(save.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('orchestrator.oal.selectReply'), {
    target: { value: 'reply' },
  })
  fireEvent.change(screen.getByLabelText('orchestrator.oal.evidence'), {
    target: { value: 'npm test' },
  })
  fireEvent.change(screen.getByLabelText('orchestrator.oal.decision'), {
    target: { value: 'accepted' },
  })
  const form = save.closest('form')!
  fireEvent.submit(form)
  await waitFor(() =>
    expect(orchestratorOalValidate).toHaveBeenCalledWith('job-1', {
      replyId: 'reply',
      evidence: 'npm test',
      decision: 'accepted',
    }),
  )
  expect(await screen.findByText('npm test')).toBeTruthy()
  expect(screen.queryByText('orchestrator.oal.pending')).toBeNull()
})

it('keeps the previous exchange visible if refresh fails, even for cancelled jobs', async () => {
  vi.mocked(orchestratorOalTimeline)
    .mockResolvedValueOnce(timeline)
    .mockRejectedValueOnce('offline')
  openSection(true)

  await screen.findByText('orchestrator.oal.pending')
  expect(screen.getByText('orchestrator.oal.cancelled')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'orchestrator.oal.save' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'orchestrator.oal.refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('orchestrator.oal.stale')
  expect(screen.getByText('reply')).toBeTruthy()
  expect(orchestratorOalValidate).not.toHaveBeenCalled()
})
