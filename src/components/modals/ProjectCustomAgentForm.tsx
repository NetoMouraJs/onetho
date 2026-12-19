import { Folder } from 'lucide-react'
import { type FormEvent, useId, useRef, useState } from 'react'

import { agentLabel } from '../../lib/agentProviders'
import { pickDirectory } from '../../lib/dialog'
import { type MessageKey, useT } from '../../lib/i18n'
import {
  customAgentTab,
  PROJECT_CUSTOM_AGENT_LABEL_MAX,
  type ProjectCustomAgentError,
  type ProjectCustomAgentInput,
  validateProjectCustomAgent,
} from '../../lib/projectCustomAgents'
import { isShellAgentType, type ProjectCustomAgent } from '../../lib/types'
import controls from './controls.module.css'
import styles from './ProjectCustomAgents.module.css'
import { CUSTOM_AGENT_FORM_ID } from './useProjectCustomAgents'

type ErrorField = 'label' | 'command'

const ERRORS: Record<ProjectCustomAgentError, { field: ErrorField; key: MessageKey }> = {
  labelEmpty: { field: 'label', key: 'term.custom.errorLabelEmpty' },
  labelTooLong: { field: 'label', key: 'term.custom.errorLabelTooLong' },
  commandEmpty: { field: 'command', key: 'term.custom.errorCommandEmpty' },
  commandInvalid: { field: 'command', key: 'term.custom.errorCommandInvalid' },
}

type Props = {
  /** The entry to edit, or undefined to create one. */
  agent: ProjectCustomAgent | undefined
  onSave: (input: ProjectCustomAgentInput) => void
}

export function ProjectCustomAgentForm({ agent, onSave }: Props) {
  const t = useT()
  const id = useId()
  const [label, setLabel] = useState(agent?.label ?? '')
  const [command, setCommand] = useState(agent?.command ?? '')
  const [cwd, setCwd] = useState(agent?.cwd ?? '')
  const [attempted, setAttempted] = useState(false)
  const labelRef = useRef<HTMLInputElement>(null)
  const commandRef = useRef<HTMLInputElement>(null)

  const problem = validateProjectCustomAgent({ label, command })
  const shown = attempted && problem ? ERRORS[problem] : null
  const tab = customAgentTab({ id: '', command })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!problem) {
      onSave({ label, command, cwd })
      return
    }
    setAttempted(true)
    const invalid = ERRORS[problem].field === 'label' ? labelRef : commandRef
    invalid.current?.focus()
  }

  const browse = async () => {
    const dir = await pickDirectory({ defaultPath: cwd || undefined })
    if (dir) setCwd(dir)
  }

  const errorId = (field: ErrorField) => (shown?.field === field ? `${id}-${field}-error` : '')
  const errorOf = (field: ErrorField) =>
    shown?.field === field ? (
      <span id={errorId(field)} className={styles.error} role="alert">
        {t(shown.key, { max: PROJECT_CUSTOM_AGENT_LABEL_MAX })}
      </span>
    ) : null

  return (
    <form id={CUSTOM_AGENT_FORM_ID} noValidate onSubmit={submit}>
      <div className={controls.field}>
        <label className={controls.label} htmlFor={`${id}-label`}>
          {t('crud.nameLabel')}
        </label>
        <input
          ref={labelRef}
          id={`${id}-label`}
          className={controls.input}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          aria-invalid={shown?.field === 'label'}
          aria-describedby={errorId('label') || undefined}
          autoComplete="off"
        />
        {errorOf('label')}
      </div>

      <div className={controls.field}>
        <label className={controls.label} htmlFor={`${id}-command`}>
          {t('mcp.fieldCommand')}
        </label>
        <input
          ref={commandRef}
          id={`${id}-command`}
          className={`${controls.input} ${styles.mono}`}
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder={t('term.custom.commandPlaceholder')}
          aria-invalid={shown?.field === 'command'}
          aria-describedby={`${errorId('command')} ${id}-command-notes`.trim()}
          autoComplete="off"
          spellCheck={false}
        />
        {errorOf('command')}
        <div id={`${id}-command-notes`} className={styles.notes}>
          {tab ? (
            <span className={styles.outcome}>
              {isShellAgentType(tab.type)
                ? t('term.custom.runsAsTyped')
                : t('term.custom.opensSession', { agent: agentLabel(tab.type) })}
            </span>
          ) : null}
          <span>{t('term.custom.plainTextWarning')}</span>
          <span>{t('term.custom.promptWarning')}</span>
        </div>
      </div>

      <div className={controls.field}>
        <label className={controls.label} htmlFor={`${id}-cwd`}>
          {t('term.folderLabel')}
        </label>
        <div className={controls.cwdRow}>
          <input
            id={`${id}-cwd`}
            className={`${controls.input} ${styles.mono}`}
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            aria-describedby={`${id}-cwd-hint`}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className={controls.btn}
            onClick={() => void browse()}
            aria-label={t('term.chooseFolder')}
            title={t('term.chooseFolder')}
          >
            <Folder size={14} />
          </button>
        </div>
        <span id={`${id}-cwd-hint`} className={controls.hint}>
          {t('term.custom.folderHint')}
        </span>
      </div>
    </form>
  )
}
