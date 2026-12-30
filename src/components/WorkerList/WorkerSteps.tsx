import { Check, Square } from 'lucide-react'

import { useT } from '../../lib/i18n'
import type { OrchestratorStep } from '../../lib/tauri/orchestrator'
import { listedSteps } from './stepProgress'
import styles from './WorkerSteps.module.css'

const STATE_LABELS = {
  pending: 'terminalWorkers.stepPending',
  running: 'terminalWorkers.stepRunning',
  done: 'terminalWorkers.stepDone',
} as const

export function WorkerSteps({ steps }: { steps: readonly OrchestratorStep[] }) {
  const t = useT()
  const { hiddenDone, shown } = listedSteps(steps)
  return (
    <ul className={styles.steps} aria-label={t('terminalWorkers.steps')}>
      {hiddenDone > 0 ? (
        <li className={styles.step} data-state="done">
          <span className={styles.mark} aria-hidden>
            <Check size={11} />
          </span>
          <span>{t('terminalWorkers.stepsDone', { count: hiddenDone })}</span>
        </li>
      ) : null}
      {shown.map((step) => (
        <li key={step.id} className={styles.step} data-state={step.state}>
          <span className={styles.mark} role="img" aria-label={t(STATE_LABELS[step.state])}>
            {step.state === 'done' ? <Check size={11} /> : <Square size={9} />}
          </span>
          <span className={styles.text}>{step.text}</span>
        </li>
      ))}
    </ul>
  )
}
