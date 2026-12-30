import { useState } from 'react'

import { useT } from '../../lib/i18n'
import styles from './AgentJobRow.module.css'

type QuestionReplyProps = {
  question: string
  sending: boolean
  onSend: (text: string) => void
  value?: string
  onValueChange?: (value: string) => void
}

export function QuestionReply({
  question,
  sending,
  onSend,
  value,
  onValueChange,
}: QuestionReplyProps) {
  const t = useT()
  const [internal, setInternal] = useState('')
  const reply = value ?? internal
  const text = reply.trim()
  const setReply = (next: string) => {
    if (value !== undefined) {
      onValueChange?.(next)
      return
    }
    setInternal(next)
  }
  return (
    <div className={styles.ask}>
      <span className={styles.askWhat}>{question}</span>
      <textarea
        className={styles.askReply}
        value={reply}
        disabled={sending}
        placeholder={t('orchestrator.questionPlaceholder')}
        onChange={(event) => setReply(event.target.value)}
      />
      <button
        type="button"
        className={styles.answerButton}
        disabled={sending || text.length === 0}
        onClick={() => onSend(text)}
      >
        {t('orchestrator.questionSend')}
      </button>
    </div>
  )
}
