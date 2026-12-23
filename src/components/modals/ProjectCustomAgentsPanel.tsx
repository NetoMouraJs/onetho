import { Copy, Pencil, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import type { ProjectCustomAgent } from '../../lib/types'
import picker from './agentPicker.module.css'
import controls from './controls.module.css'
import { ProjectCustomAgentForm } from './ProjectCustomAgentForm'
import { CustomAgentIcon, CustomAgentText } from './ProjectCustomAgentPicker'
import styles from './ProjectCustomAgents.module.css'
import { CUSTOM_AGENT_FORM_ID, type ProjectCustomAgentsChoice } from './useProjectCustomAgents'

type Props = { choice: ProjectCustomAgentsChoice }

export function CustomAgentsPanelTitle({ choice: { view } }: Props) {
  const t = useT()
  if (view?.kind !== 'form') return t('term.custom.manage')
  return view.agentId === null ? t('term.custom.new') : t('term.custom.editTitle')
}

/** The form or the list, in place of the content of the dialog that opened it. */
export function CustomAgentsPanel({ choice }: Props) {
  const { agents, view, save } = choice
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    root.current?.querySelector<HTMLElement>('input, button')?.focus()
  }, [view?.kind])

  return (
    <div ref={root}>
      {view?.kind === 'form' ? (
        <ProjectCustomAgentForm
          agent={agents.find((agent) => agent.id === view.agentId)}
          onSave={save}
        />
      ) : (
        <CustomAgentList choice={choice} />
      )}
    </div>
  )
}

export function CustomAgentsPanelFooter({ choice }: Props) {
  const t = useT()
  return (
    <>
      <button type="button" className={controls.btn} onClick={choice.back}>
        {t('common.back')}
      </button>
      {choice.view?.kind === 'form' ? (
        <button
          type="submit"
          form={CUSTOM_AGENT_FORM_ID}
          className={`${controls.btn} ${controls.btnPrimary}`}
        >
          {t('common.save')}
        </button>
      ) : null}
    </>
  )
}

function CustomAgentList({ choice }: Props) {
  const t = useT()
  const [deletingId, setDeletingId] = useState<string | null>(null)

  return (
    <>
      <p className={styles.hint}>{t('term.custom.manageHint')}</p>
      {choice.agents.length > 0 ? (
        <ul className={`${picker.list} ${styles.list}`}>
          {choice.agents.map((agent) => (
            <li key={agent.id} className={styles.item}>
              <span className={picker.rowIcon}>
                <CustomAgentIcon agent={agent} size={18} />
              </span>
              {deletingId === agent.id ? (
                <ConfirmDelete
                  agent={agent}
                  onCancel={() => setDeletingId(null)}
                  onConfirm={() => choice.remove(agent.id)}
                />
              ) : (
                <>
                  <CustomAgentText agent={agent} />
                  <RowActions
                    agent={agent}
                    choice={choice}
                    onDelete={() => setDeletingId(agent.id)}
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.hint}>{t('term.custom.empty')}</p>
      )}
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm}`}
        onClick={choice.openNew}
      >
        <Plus size={13} />
        {t('term.custom.new')}
      </button>
    </>
  )
}

type RowActionsProps = Props & { agent: ProjectCustomAgent; onDelete: () => void }

function RowActions({ agent, choice, onDelete }: RowActionsProps) {
  const t = useT()
  const name = agent.label
  const actions = [
    {
      label: t('term.custom.editNamed', { name }),
      icon: <Pencil size={13} />,
      run: () => choice.openEdit(agent.id),
    },
    {
      label: t('term.custom.duplicateNamed', { name }),
      icon: <Copy size={13} />,
      run: () => choice.duplicate(agent.id),
    },
    {
      label: t('term.custom.deleteNamed', { name }),
      icon: <Trash2 size={13} />,
      run: onDelete,
    },
  ]
  return (
    <span className={picker.rowEnd}>
      {actions.map(({ label, icon, run }) => (
        <button
          key={label}
          type="button"
          className={controls.iconBtnSm}
          onClick={run}
          title={label}
          aria-label={label}
        >
          {icon}
        </button>
      ))}
    </span>
  )
}

type ConfirmDeleteProps = {
  agent: ProjectCustomAgent
  onCancel: () => void
  onConfirm: () => void
}

function ConfirmDelete({ agent, onCancel, onConfirm }: ConfirmDeleteProps) {
  const t = useT()
  return (
    <>
      <span className={styles.text}>{t('term.custom.confirmDelete', { name: agent.label })}</span>
      <span className={picker.rowEnd}>
        <button
          type="button"
          autoFocus
          className={`${controls.btn} ${controls.btnSm}`}
          onClick={onCancel}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm} ${controls.btnDanger}`}
          onClick={onConfirm}
        >
          {t('prefs.shortcutDelete')}
        </button>
      </span>
    </>
  )
}
