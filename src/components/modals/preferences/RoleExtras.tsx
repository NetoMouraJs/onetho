import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'

import { agentLabel } from '../../../lib/agentProviders'
import { useT } from '../../../lib/i18n'
import {
  formatRoleEnv,
  parseRoleArgs,
  parseRoleEnv,
  roleProfileProblem,
  roleSupportsMcpAccess,
} from '../../../lib/orchestrationSettings'
import type { OrchestrationRole } from '../../../lib/types'
import controls from '../controls.module.css'
import styles from './RoleExtras.module.css'

type Patch = Pick<OrchestrationRole, 'extraArgs' | 'env' | 'instructions' | 'allowMcp'>

/**
 * A role's extra arguments, environment, instructions and MCP access (#72 / #74). Each text field
 * keeps what is typed until it loses focus, so a new line or a half-written NAME=value is not
 * rewritten mid-edit.
 */
export function RoleExtras({
  role,
  label,
  onSave,
}: {
  role: OrchestrationRole
  label: string
  onSave: (patch: Patch) => void
}) {
  const t = useT()
  const allowMcp = role.allowMcp === true
  const claudeReadOnly = role.agent === 'claude' && role.readOnly
  const mcpSupported = roleSupportsMcpAccess(role.agent) && !claudeReadOnly
  const customized =
    (role.extraArgs?.length ?? 0) > 0 ||
    Object.keys(role.env ?? {}).length > 0 ||
    !!role.instructions?.trim() ||
    allowMcp
  const [open, setOpen] = useState(customized)
  const [argsDraft, setArgsDraft] = useState<string | null>(null)
  const [envDraft, setEnvDraft] = useState<string | null>(null)
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null)

  const envText = envDraft ?? formatRoleEnv(role.env)
  const invalidLines = parseRoleEnv(envText).invalid
  const problem = roleProfileProblem(role)

  return (
    <div className={styles.extras}>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {open ? t('prefs.orchestrationRoleLess') : t('prefs.orchestrationRoleMore')}
      </button>
      {open ? (
        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.label}>{t('prefs.orchestrationExtraArgs')}</span>
            <textarea
              className={`${controls.input} ${styles.mono}`}
              aria-label={t('prefs.orchestrationExtraArgsFor', { name: label })}
              rows={2}
              spellCheck={false}
              value={argsDraft ?? (role.extraArgs ?? []).join('\n')}
              onChange={(event) => setArgsDraft(event.target.value)}
              onBlur={() => {
                if (argsDraft === null) return
                onSave({ extraArgs: parseRoleArgs(argsDraft) })
                setArgsDraft(null)
              }}
            />
            <span className={controls.hint}>{t('prefs.orchestrationExtraArgsHint')}</span>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>{t('prefs.orchestrationEnv')}</span>
            <textarea
              className={`${controls.input} ${styles.mono}`}
              aria-label={t('prefs.orchestrationEnvFor', { name: label })}
              rows={2}
              spellCheck={false}
              autoComplete="off"
              value={envText}
              onChange={(event) => setEnvDraft(event.target.value)}
              onBlur={() => {
                if (envDraft === null) return
                onSave({ env: parseRoleEnv(envDraft).env })
                setEnvDraft(null)
              }}
            />
            <span className={controls.hint}>{t('prefs.orchestrationEnvHint')}</span>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>{t('prefs.orchestrationInstructions')}</span>
            <textarea
              className={controls.input}
              aria-label={t('prefs.orchestrationInstructionsFor', { name: label })}
              rows={3}
              value={instructionsDraft ?? role.instructions ?? ''}
              onChange={(event) => setInstructionsDraft(event.target.value)}
              onBlur={() => {
                if (instructionsDraft === null) return
                onSave({ instructions: instructionsDraft.trim() || null })
                setInstructionsDraft(null)
              }}
            />
            <span className={controls.hint}>{t('prefs.orchestrationInstructionsHint')}</span>
          </label>
          <div className={styles.mcpRow}>
            <span className={styles.label}>{t('prefs.orchestrationAllowMcp')}</span>
            <button
              type="button"
              role="switch"
              className={styles.switch}
              aria-checked={allowMcp}
              aria-label={t('prefs.orchestrationAllowMcpFor', { name: label })}
              disabled={!mcpSupported}
              title={
                claudeReadOnly
                  ? t('prefs.orchestrationClaudeReadOnlyMcp')
                  : role.agent === 'cursor'
                    ? t('prefs.orchestrationAllowMcpCursor')
                    : role.agent === 'claude'
                      ? t('prefs.orchestrationAllowMcpClaude')
                      : t('prefs.orchestrationAllowMcpUnsupported', {
                          agent: agentLabel(role.agent),
                        })
              }
              onClick={() => onSave({ allowMcp: !allowMcp })}
            />
            <span className={`${controls.hint} ${styles.mcpHint}`}>
              {claudeReadOnly
                ? t('prefs.orchestrationClaudeReadOnlyMcp')
                : mcpSupported
                  ? t('prefs.orchestrationAllowMcpHint')
                  : t('prefs.orchestrationAllowMcpUnsupported', {
                      agent: agentLabel(role.agent),
                    })}
            </span>
          </div>
          {invalidLines.length > 0 ? (
            <p className={styles.error}>
              {t('prefs.orchestrationInvalidEnvLines', { lines: invalidLines.join(', ') })}
            </p>
          ) : null}
          {problem ? (
            <p className={styles.error} role="alert">
              {problem.kind === 'flag'
                ? t('prefs.orchestrationOwnedFlag', {
                    flag: problem.value,
                    agent: agentLabel(role.agent),
                  })
                : problem.kind === 'env'
                  ? t('prefs.orchestrationReservedEnv', { name: problem.value })
                  : problem.kind === 'mcpUnsupported'
                    ? t('prefs.orchestrationAllowMcpUnsupported', {
                        agent: agentLabel(problem.value),
                      })
                    : problem.kind === 'claudeReadOnlyArg'
                      ? t('prefs.orchestrationClaudeReadOnlyArg', { arg: problem.value })
                      : problem.kind === 'claudeReadOnlyMcp'
                        ? t('prefs.orchestrationClaudeReadOnlyMcp')
                        : t('prefs.orchestrationInvalidEnvName', { name: problem.value })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
