import type { FormEvent } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { MessageKey, TFunction } from '../../lib/i18n'
import {
  type OrchestratorOalLink,
  orchestratorOalLink,
  type OrchestratorOalMessage,
  type OrchestratorOalTimeline,
  orchestratorOalTimeline,
  orchestratorOalValidate,
  type OrchestratorOalValidationInput,
} from '../../lib/tauri/orchestrator'
import styles from './OpenAgentLinkSection.module.css'

const REFRESH_MS = 20_000
const LINK_FIELDS = {
  roomId: 'orchestrator.oal.room',
  questionId: 'orchestrator.oal.questionId',
  architectId: 'orchestrator.oal.architect',
  developerId: 'orchestrator.oal.developer',
} as const satisfies Record<keyof OrchestratorOalLink, MessageKey>

type Props = { jobId: string; cancelled: boolean; t: TFunction }
type Operation = 'read' | 'link' | 'validate'

function MessageDetails({ message, t }: { message: OrchestratorOalMessage; t: TFunction }) {
  return (
    <div className={styles.message}>
      <code className={styles.id}>{message.messageId}</code>
      <span>
        {t('orchestrator.oal.sender')} <code className={styles.id}>{message.senderId}</code>
      </span>
      <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleString()}</time>
      {message.receipt ? (
        <span>
          {t('orchestrator.oal.received')}{' '}
          <code className={styles.id}>{message.receipt.participantId}</code>{' '}
          <time dateTime={message.receipt.timestamp}>
            {new Date(message.receipt.timestamp).toLocaleString()}
          </time>
        </span>
      ) : (
        <span>{t('orchestrator.oal.awaitingReceipt')}</span>
      )}
    </div>
  )
}

function OpenAgentLinkContent({ jobId, cancelled, t }: Props) {
  const [timeline, setTimeline] = useState<OrchestratorOalTimeline | null | undefined>(undefined)
  const [error, setError] = useState<Operation | null>(null)
  const [busy, setBusy] = useState(false)
  const [selectedReply, setSelectedReply] = useState('')
  const [evidence, setEvidence] = useState('')
  const inFlight = useRef(false)
  const linked = Boolean(timeline)

  const run = useCallback(
    async (
      operation: Operation,
      load: () => Promise<OrchestratorOalTimeline | null>,
      interactive: boolean,
    ) => {
      if (inFlight.current) return false
      inFlight.current = true
      if (interactive) setBusy(true)
      try {
        setTimeline(await load())
        setError(null)
        return true
      } catch {
        setError(operation)
        return false
      } finally {
        inFlight.current = false
        if (interactive) setBusy(false)
      }
    },
    [],
  )

  const refresh = useCallback(
    (interactive: boolean) => run('read', () => orchestratorOalTimeline(jobId), interactive),
    [jobId, run],
  )

  useEffect(() => {
    void refresh(false)
  }, [refresh])

  useEffect(() => {
    if (!linked) return
    const timer = window.setInterval(() => {
      void refresh(true)
    }, REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [linked, refresh])

  const linkRoom = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const id = (name: keyof OrchestratorOalLink) =>
      String(fields.get(name) ?? '')
        .trim()
        .toLowerCase()
    void run(
      'link',
      () =>
        orchestratorOalLink(jobId, {
          roomId: id('roomId'),
          questionId: id('questionId'),
          architectId: id('architectId'),
          developerId: id('developerId'),
        }),
      true,
    )
  }

  const submitDecision = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const decision = new FormData(form).get('decision')
    if (decision !== 'accepted' && decision !== 'rejected') return
    if (!replyId || !evidence.trim() || cancelled || stale) return
    const input: OrchestratorOalValidationInput = { replyId, decision, evidence: evidence.trim() }
    if (await run('validate', () => orchestratorOalValidate(jobId, input), true)) {
      form.reset()
      setEvidence('')
      setSelectedReply('')
    }
  }

  const stale = error === 'read' && linked
  const replyId = timeline?.replies.some((reply) => reply.messageId === selectedReply)
    ? selectedReply
    : ''
  const validation = timeline?.validation
  return (
    <div className={styles.content}>
      <div className={styles.actions}>
        <button
          type="button"
          disabled={busy || (timeline === undefined && !error)}
          onClick={() => void refresh(true)}
        >
          {t('orchestrator.oal.refresh')}
        </button>
        {(busy || (timeline === undefined && !error)) && (
          <span role="status">{t('orchestrator.oal.loading')}</span>
        )}
      </div>
      {error && (
        <p role="alert" className={styles.warning}>
          {t(stale ? 'orchestrator.oal.stale' : `orchestrator.oal.error.${error}`)}
        </p>
      )}

      {timeline === null && (
        <form className={styles.form} onSubmit={linkRoom}>
          <p>{t('orchestrator.oal.linkHelp')}</p>
          {Object.entries(LINK_FIELDS).map(([field, label]) => (
            <label key={field}>
              {t(label)}
              <input name={field} required autoComplete="off" spellCheck={false} disabled={busy} />
            </label>
          ))}
          <button type="submit" disabled={busy}>
            {t('orchestrator.oal.link')}
          </button>
        </form>
      )}

      {timeline && (
        <>
          <p>
            {t('orchestrator.oal.room')} <code className={styles.id}>{timeline.link.roomId}</code>
          </p>
          <strong>{t('orchestrator.oal.question')}</strong>
          <MessageDetails message={timeline.question} t={t} />
          <strong>{t('orchestrator.oal.replies')}</strong>
          {timeline.replies.length ? (
            <ul className={styles.replies}>
              {timeline.replies.map((reply) => (
                <li key={reply.messageId}>
                  <MessageDetails message={reply} t={t} />
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('orchestrator.oal.awaitingReply')}</p>
          )}

          <div className={styles.validation}>
            <strong>
              {t(
                validation
                  ? `orchestrator.oal.decision.${validation.decision}`
                  : 'orchestrator.oal.pending',
              )}
            </strong>
            {validation && (
              <>
                <code className={styles.id}>{validation.replyId}</code>
                <span>{validation.evidence}</span>
                <time dateTime={new Date(validation.decidedAtMs).toISOString()}>
                  {new Date(validation.decidedAtMs).toLocaleString()}
                </time>
              </>
            )}
          </div>
          {cancelled ? (
            <p>{t('orchestrator.oal.cancelled')}</p>
          ) : (
            timeline.replies.length > 0 && (
              <form className={styles.form} onSubmit={(event) => void submitDecision(event)}>
                <label>
                  {t('orchestrator.oal.selectReply')}
                  <select
                    required
                    disabled={busy || stale}
                    value={replyId}
                    onChange={(event) => setSelectedReply(event.target.value)}
                  >
                    <option value="">{t('orchestrator.oal.selectPrompt')}</option>
                    {timeline.replies.map((reply) => (
                      <option key={reply.messageId} value={reply.messageId}>
                        {reply.messageId}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('orchestrator.oal.evidence')}
                  <input
                    required
                    value={evidence}
                    maxLength={1000}
                    disabled={busy || stale}
                    onChange={(event) => setEvidence(event.target.value)}
                  />
                </label>
                <label>
                  {t('orchestrator.oal.decision')}
                  <select name="decision" required defaultValue="" disabled={busy || stale}>
                    <option value="">{t('orchestrator.oal.decisionPrompt')}</option>
                    <option value="accepted">{t('orchestrator.oal.decision.accepted')}</option>
                    <option value="rejected">{t('orchestrator.oal.decision.rejected')}</option>
                  </select>
                </label>
                <button type="submit" disabled={busy || stale || !replyId || !evidence.trim()}>
                  {t('orchestrator.oal.save')}
                </button>
              </form>
            )
          )}
        </>
      )}
    </div>
  )
}

export function OpenAgentLinkSection(props: Props) {
  const [open, setOpen] = useState(false)
  return (
    <details className={styles.section} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{props.t('orchestrator.oal.title')}</summary>
      {open && <OpenAgentLinkContent {...props} />}
    </details>
  )
}
