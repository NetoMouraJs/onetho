import { Minus, Plus, Route, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'

import { agentLabel } from '../../../lib/agentProviders'
import { useT } from '../../../lib/i18n'
import {
  canFallBackToName,
  CLAUDE_EFFORTS,
  CLAUDE_MODEL_ALIASES,
  CODEX_EFFORTS,
  grokEfforts,
  isOrchestrationName,
  MAX_CONCURRENT_LIMITS,
  MAX_TIMEOUT_SECONDS,
  MAX_TOKEN_LIMIT,
  pluginIds,
} from '../../../lib/orchestrationSettings'
import { hasRetiredSkill } from '../../../lib/skills'
import { type DiscoveredModel, discoverProviderModels } from '../../../lib/tauri/agents'
import { type CodexModelOption, orchestratorCodexModels } from '../../../lib/tauri/orchestrator'
import { getProjectRepoRoot } from '../../../lib/terminalFactory'
import { isLightTheme, useAppliedTheme } from '../../../lib/themes'
import type {
  AgentType,
  OrchestrationRole,
  OrchestrationSettings,
  OrchestrationSkillSettings,
  Theme,
} from '../../../lib/types'
import { useProjectsStore } from '../../../stores/projectsStore'
import { AgentIcon } from '../../icons/AgentIcons'
import { Dropdown } from '../../ui/Dropdown'
import controls from '../controls.module.css'
import { ExternalClaudeSection } from './ExternalClaudeSection'
import styles from './OrchestrationPage.module.css'
import { SettingsSection } from './primitives'
import { RoleExtras } from './RoleExtras'
import { RoutingSection } from './RoutingSection'
import { StrategyArchitecture } from './StrategyArchitecture'

const AGENTS: OrchestrationRole['agent'][] = ['codex', 'claude', 'cursor', 'grok']
const ORCHESTRATORS: NonNullable<OrchestrationRole['orchestrator']>[] = ['claude', 'codex']
const SKILL_PROVIDERS: Array<{
  value: OrchestrationSkillSettings['conserveProvider']
  label: string
  agent: AgentType
}> = [
  { value: 'codex', label: 'Codex', agent: 'codex' },
  { value: 'claude', label: 'Claude Code', agent: 'claude' },
  { value: 'agy', label: 'Agy / Antigravity', agent: 'antigravity' },
  { value: 'kimi', label: 'Kimi Code', agent: 'kimi' },
]

function agentOptionLabel(agent: AgentType, label: string, theme: Theme) {
  return (
    <span className={controls.iconLabel}>
      <AgentIcon type={agent} size={14} theme={theme} />
      {label}
    </span>
  )
}

function nextRoleName(roles: OrchestrationRole[]): string {
  const taken = new Set(roles.map((role) => role.name))
  let n = 1
  while (taken.has(`role-${n}`)) n += 1
  return `role-${n}`
}

/** A whole number of seconds from an input, or null when it is left empty. */
function secondsFrom(raw: string): number | null | undefined {
  if (raw.trim() === '') return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT_SECONDS ? value : undefined
}

/** A whole token limit from an input, or null when it is left empty. */
function tokensFrom(raw: string): number | null | undefined {
  if (raw.trim() === '') return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= MAX_TOKEN_LIMIT ? value : undefined
}

/** Saves on leaving the field: a limit applies at once, so half a number would stop workers. */
function TokenLimitInput({
  value,
  onCommit,
  placeholder,
  label,
}: {
  value: number | null
  onCommit: (tokens: number | null) => void
  placeholder?: string
  label?: string
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    const tokens = tokensFrom(draft)
    setDraft(null)
    if (tokens !== undefined && tokens !== value) onCommit(tokens)
  }
  return (
    <input
      className={controls.input}
      type="number"
      min={0}
      max={MAX_TOKEN_LIMIT}
      step={1}
      placeholder={placeholder}
      aria-label={label}
      value={draft ?? value ?? ''}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit()
      }}
    />
  )
}

export function OrchestrationPage({ onOpenPlaybooks }: { onOpenPlaybooks?: () => void } = {}) {
  const t = useT()
  const settings = useProjectsStore((state) => state.preferences.orchestration)
  const workersOnScreen = useProjectsStore((state) => state.preferences.workersOnScreen)
  const router9 = useProjectsStore((state) => state.preferences.router9)
  const uiTheme = useProjectsStore((state) => state.preferences.uiTheme)
  const appliedTheme = useAppliedTheme(uiTheme)
  const setPreferences = useProjectsStore((state) => state.setPreferences)
  const [models, setModels] = useState<CodexModelOption[] | null>(null)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [cursorModels, setCursorModels] = useState<DiscoveredModel[]>([])
  const [grokModels, setGrokModels] = useState<DiscoveredModel[]>([])
  // These choices only reach the retired `alethe` skill, so they show while a copy is installed.
  const [localSkill, setLocalSkill] = useState(false)
  const hasCursorRole = settings.roles.some((role) => role.agent === 'cursor')
  const hasGrokRole = settings.roles.some((role) => role.agent === 'grok')
  // A name being typed that cannot be saved yet, tied to the saved name of its row.
  const [nameDraft, setNameDraft] = useState<{ index: number; base: string; text: string } | null>(
    null,
  )
  // The plugin list as typed, so a trailing comma or line survives until the field loses focus.
  const [pluginsDraft, setPluginsDraft] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    orchestratorCodexModels()
      .then((list) => live && setModels(list))
      .catch((error: unknown) => live && setModelsError(String(error)))
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    let live = true
    const folders = useProjectsStore
      .getState()
      .projects.map((project) => project.defaultCwd?.trim() || getProjectRepoRoot(project))
    void hasRetiredSkill(folders).then((found) => live && setLocalSkill(found))
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    if (!hasCursorRole) return
    let live = true
    discoverProviderModels('cursor')
      .then((list) => live && setCursorModels(list))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [hasCursorRole])

  useEffect(() => {
    if (!hasGrokRole) return
    let live = true
    discoverProviderModels('grok')
      .then((list) => live && setGrokModels(list))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [hasGrokRole])

  // A fallback that no longer names a role this one may run as is dropped as the roles change.
  const withValidFallbacks = (roles: OrchestrationRole[]) =>
    roles.map((role) =>
      role.fallback && !canFallBackToName(role, role.fallback, roles)
        ? { ...role, fallback: null }
        : role,
    )
  const save = (patch: Partial<OrchestrationSettings>) =>
    setPreferences({
      orchestration: {
        ...settings,
        ...patch,
        ...(patch.roles ? { roles: withValidFallbacks(patch.roles) } : {}),
      },
    })
  const saveRole = (index: number, patch: Partial<OrchestrationRole>) =>
    save({ roles: settings.roles.map((role, i) => (i === index ? { ...role, ...patch } : role)) })
  const saveSkill = (patch: Partial<OrchestrationSkillSettings>) =>
    save({ skill: { ...settings.skill, ...patch } })

  const effortsOf = (
    agent: OrchestrationRole['agent'],
    model: string | null,
  ): readonly string[] => {
    if (agent === 'cursor') return []
    if (agent === 'claude') return CLAUDE_EFFORTS
    if (agent === 'grok') return grokEfforts(model)
    const listed = models ?? []
    // Codex has not answered, or could not: its common efforts, instead of none at all.
    if (listed.length === 0) return [...CODEX_EFFORTS]
    const match = listed.find((option) => option.model === model)
    if (match) return match.efforts
    // The CLI's default model, or one Codex did not list: offer every effort Codex knows.
    return [...new Set(listed.flatMap((option) => option.efforts))]
  }

  // A rename is saved only once the orchestrator accepts the name and no other row for the same
  // orchestrator has it, so it can never hand one role's name, and what that role allows, to another.
  const renameRole = (index: number, role: OrchestrationRole, text: string) => {
    const next = text.trim()
    const taken = settings.roles.some(
      (other, i) => i !== index && other.name === next && other.orchestrator === role.orchestrator,
    )
    if (isOrchestrationName(next) && !taken) {
      setNameDraft(null)
      // Roles that fall back to this one follow it to its new name, unless another row keeps the
      // old one.
      const follow = !settings.roles.some((other, i) => i !== index && other.name === role.name)
      save({
        roles: settings.roles.map((other, i) =>
          i === index
            ? { ...other, name: next }
            : follow && other.fallback === role.name
              ? { ...other, fallback: next }
              : other,
        ),
      })
    } else {
      setNameDraft({ index, base: role.name, text: next })
    }
  }

  const setAgent = (index: number, agent: OrchestrationRole['agent']) =>
    saveRole(index, {
      agent,
      model: null,
      effort: null,
      readOnly:
        agent === 'cursor' ||
        agent === 'grok' ||
        (agent === 'claude' && settings.roles[index].readOnly),
      // MCP enable is only enforced for Cursor and Claude (#74).
      allowMcp: false,
    })

  const setModel = (index: number, role: OrchestrationRole, value: string) => {
    if (value !== '' && !isOrchestrationName(value)) return
    const model = value || null
    const efforts = effortsOf(role.agent, model)
    const effort = role.effort && efforts.includes(role.effort) ? role.effort : null
    saveRole(index, { model, effort })
  }

  const modelOptions = (role: OrchestrationRole) => {
    const listed =
      role.agent === 'codex'
        ? (models ?? []).map((option) => ({ value: option.model, label: option.name }))
        : role.agent === 'cursor'
          ? cursorModels.map((option) => ({ value: option.id, label: option.label }))
          : role.agent === 'grok'
            ? grokModels.map((option) => ({ value: option.id, label: option.label }))
            : role.agent === 'claude'
              ? CLAUDE_MODEL_ALIASES.map((alias) => {
                  const name = alias.charAt(0).toUpperCase() + alias.slice(1)
                  return {
                    value: alias,
                    label:
                      alias === 'fable'
                        ? t('prefs.orchestrationClaudeModelExtra', { name })
                        : t('prefs.orchestrationClaudeModelLatest', { name }),
                  }
                })
              : []
    const current =
      role.model && !listed.some((option) => option.value === role.model)
        ? [{ value: role.model, label: role.model }]
        : []
    return [{ value: '', label: t('prefs.orchestrationCliDefault') }, ...listed, ...current]
  }

  const concurrency = settings.maxConcurrent

  return (
    <>
      <ExternalClaudeSection />

      <SettingsSection
        id="orchestration-screen"
        title={t('prefs.orchestrationScreen')}
        description={t('prefs.orchestrationScreenDesc')}
      >
        <div className={controls.field}>
          <span className={controls.label}>{t('prefs.orchestrationWorkersOnScreen')}</span>
          <button
            type="button"
            role="switch"
            className={styles.switch}
            aria-checked={workersOnScreen}
            aria-label={t('prefs.orchestrationWorkersOnScreen')}
            onClick={() => setPreferences({ workersOnScreen: !workersOnScreen })}
          />
          <span className={controls.hint}>{t('prefs.orchestrationWorkersOnScreenHint')}</span>
        </div>
      </SettingsSection>

      {localSkill ? (
        <SettingsSection
          id="orchestration-skill"
          title={t('prefs.orchestrationSkill')}
          description={t('prefs.orchestrationSkillDesc')}
        >
          <div className={styles.limits}>
            <label className={controls.field}>
              <span className={controls.label}>{t('prefs.orchestrationSkillBackend')}</span>
              <Dropdown
                value={settings.skill.backend}
                ariaLabel={t('prefs.orchestrationSkillBackend')}
                options={(['auto', 'skill', 'mcp'] as const).map((value) => ({
                  value,
                  label: t(`prefs.orchestrationSkillBackend.${value}`),
                }))}
                onChange={(value) =>
                  saveSkill({ backend: value as OrchestrationSkillSettings['backend'] })
                }
              />
            </label>
            <label className={controls.field}>
              <span className={controls.label}>{t('prefs.orchestrationSkillStrategy')}</span>
              <Dropdown
                value={settings.skill.defaultStrategy}
                ariaLabel={t('prefs.orchestrationSkillStrategy')}
                options={(
                  [
                    'auto',
                    'economy',
                    'balanced',
                    'quality',
                    'research',
                    'parallel',
                    'rescue',
                  ] as const
                ).map((value) => ({
                  value,
                  label: t(`prefs.orchestrationSkillStrategy.${value}`),
                }))}
                onChange={(value) =>
                  saveSkill({
                    defaultStrategy: value as OrchestrationSkillSettings['defaultStrategy'],
                  })
                }
              />
            </label>
            <label className={controls.field}>
              <span className={controls.label}>{t('prefs.orchestrationSkillConserve')}</span>
              <Dropdown
                value={settings.skill.conserveProvider ?? ''}
                ariaLabel={t('prefs.orchestrationSkillConserve')}
                options={[
                  { value: '', label: t('prefs.orchestrationSkillProviderNone') },
                  ...SKILL_PROVIDERS.map((provider) => ({
                    value: provider.value ?? '',
                    label: agentOptionLabel(provider.agent, provider.label, uiTheme),
                  })),
                ]}
                onChange={(value) =>
                  saveSkill({
                    conserveProvider: (value ||
                      null) as OrchestrationSkillSettings['conserveProvider'],
                  })
                }
              />
            </label>
            <label className={controls.field}>
              <span className={controls.label}>{t('prefs.orchestrationSkillSwitch')}</span>
              <Dropdown
                value={settings.skill.providerSwitch}
                ariaLabel={t('prefs.orchestrationSkillSwitch')}
                options={(['ask', 'automatic', 'never'] as const).map((value) => ({
                  value,
                  label: t(`prefs.orchestrationSkillSwitch.${value}`),
                }))}
                onChange={(value) =>
                  saveSkill({
                    providerSwitch: value as OrchestrationSkillSettings['providerSwitch'],
                  })
                }
              />
            </label>
            <label className={controls.field}>
              <span className={controls.label}>{t('prefs.orchestrationSkillPreferred')}</span>
              <Dropdown
                value={settings.skill.preferredProvider ?? ''}
                ariaLabel={t('prefs.orchestrationSkillPreferred')}
                options={[
                  { value: '', label: t('prefs.orchestrationSkillProviderAuto') },
                  ...SKILL_PROVIDERS.map((provider) => ({
                    value: provider.value ?? '',
                    label: agentOptionLabel(provider.agent, provider.label, uiTheme),
                  })),
                ]}
                onChange={(value) =>
                  saveSkill({
                    preferredProvider: (value ||
                      null) as OrchestrationSkillSettings['preferredProvider'],
                  })
                }
              />
            </label>
            <p className={`${controls.hint} ${styles.skillHint}`}>
              {t('prefs.orchestrationSkillHint')}
            </p>
            <StrategyArchitecture
              strategy={settings.skill.defaultStrategy}
              provider={settings.skill.preferredProvider}
              routedThrough9router={Boolean(router9?.enabled && router9.defaultForNewAgents)}
              lightTheme={isLightTheme(appliedTheme)}
            />
            {onOpenPlaybooks ? (
              <button
                type="button"
                className={`${controls.btn} ${controls.btnSm} ${styles.playbooksLink}`}
                onClick={onOpenPlaybooks}
              >
                <Route size={14} />
                {t('prefs.strategyDiagramOpenPlaybooks')}
              </button>
            ) : null}
          </div>
        </SettingsSection>
      ) : null}

      <SettingsSection
        id="orchestration-limits"
        title={t('prefs.orchestrationLimits')}
        description={t('prefs.orchestrationLimitsDesc')}
      >
        <div className={styles.limits}>
          <div
            className={controls.field}
            role="group"
            aria-labelledby="orchestration-concurrency-label"
          >
            <span id="orchestration-concurrency-label" className={controls.label}>
              {t('prefs.orchestrationConcurrency')}
            </span>
            <div className={styles.stepper}>
              <button
                type="button"
                className={controls.iconBtn}
                onClick={() => save({ maxConcurrent: concurrency - 1 })}
                disabled={concurrency <= MAX_CONCURRENT_LIMITS.min}
                aria-label={t('prefs.orchestrationConcurrencyDecrease')}
              >
                <Minus size={15} />
              </button>
              <strong className={controls.stepperValue}>{concurrency}</strong>
              <button
                type="button"
                className={controls.iconBtn}
                onClick={() => save({ maxConcurrent: concurrency + 1 })}
                disabled={concurrency >= MAX_CONCURRENT_LIMITS.max}
                aria-label={t('prefs.orchestrationConcurrencyIncrease')}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.orchestrationDefaultTimeout')}</span>
            <input
              className={controls.input}
              type="number"
              min={0}
              max={MAX_TIMEOUT_SECONDS}
              step={1}
              value={settings.defaultTimeoutSeconds}
              onChange={(event) => {
                const seconds = secondsFrom(event.target.value)
                if (typeof seconds === 'number') save({ defaultTimeoutSeconds: seconds })
              }}
            />
            <span className={controls.hint}>{t('prefs.orchestrationTimeoutHint')}</span>
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.orchestrationJobTokenLimit')}</span>
            <TokenLimitInput
              value={settings.jobTokenLimit}
              onCommit={(tokens) => tokens !== null && save({ jobTokenLimit: tokens })}
            />
            <span className={controls.hint}>{t('prefs.orchestrationJobTokenHint')}</span>
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.orchestrationDayTokenLimit')}</span>
            <TokenLimitInput
              value={settings.dayTokenLimit}
              onCommit={(tokens) => tokens !== null && save({ dayTokenLimit: tokens })}
            />
            <span className={controls.hint}>{t('prefs.orchestrationDayTokenHint')}</span>
          </label>
          <label className={`${controls.field} ${styles.pluginList}`}>
            <span className={controls.label}>{t('prefs.orchestrationWorkerPlugins')}</span>
            <textarea
              className={controls.input}
              aria-label={t('prefs.orchestrationWorkerPlugins')}
              rows={3}
              spellCheck={false}
              value={pluginsDraft ?? settings.workerDisabledPlugins.join('\n')}
              onChange={(event) => {
                setPluginsDraft(event.target.value)
                save({ workerDisabledPlugins: pluginIds(event.target.value.split(/[\s,]+/)) })
              }}
              onBlur={() => setPluginsDraft(null)}
            />
            <span className={controls.hint}>{t('prefs.orchestrationWorkerPluginsHint')}</span>
          </label>
        </div>
      </SettingsSection>

      <SettingsSection
        id="orchestration-roles"
        title={t('prefs.orchestrationRoles')}
        description={t('prefs.orchestrationRolesDesc')}
      >
        {modelsError ? (
          <p className={controls.hint}>
            {t('prefs.orchestrationModelsFailed', { error: modelsError })}
          </p>
        ) : models === null ? (
          <p className={controls.hint}>{t('prefs.orchestrationModelsLoading')}</p>
        ) : null}

        {settings.roles.length === 0 ? (
          <p className={controls.hint}>{t('prefs.orchestrationRolesEmpty')}</p>
        ) : (
          <div className={styles.roles}>
            <div className={styles.roleHeader} aria-hidden>
              <span>{t('prefs.orchestrationRoleName')}</span>
              <span>{t('prefs.orchestrationOrchestrator')}</span>
              <span>{t('prefs.orchestrationAgent')}</span>
              <span>{t('prefs.orchestrationModel')}</span>
              <span>{t('prefs.orchestrationEffort')}</span>
              <span>{t('prefs.orchestrationReadOnly')}</span>
              <span>{t('prefs.orchestrationBudget')}</span>
              <span>{t('prefs.orchestrationTokenLimit')}</span>
              <span>{t('prefs.orchestrationFallback')}</span>
              <span />
            </div>
            {settings.roles.map((role, index) => {
              const name = role.name || String(index + 1)
              // Rows for different orchestrators can share a name, so the label tells them apart.
              const label = role.orchestrator
                ? t('prefs.orchestrationRoleOnOrchestrator', {
                    name,
                    agent: agentLabel(role.orchestrator),
                  })
                : name
              const cursor = role.agent === 'cursor'
              const grok = role.agent === 'grok'
              const claude = role.agent === 'claude'
              const efforts = effortsOf(role.agent, role.model)
              const draft =
                nameDraft && nameDraft.index === index && nameDraft.base === role.name
                  ? nameDraft.text
                  : null
              const nameInvalid = draft !== null
              return (
                <div key={index} className={styles.role}>
                  <div className={styles.roleRow}>
                    <input
                      className={controls.input}
                      value={draft ?? role.name}
                      aria-label={t('prefs.orchestrationRoleNameFor', { name: label })}
                      aria-invalid={nameInvalid}
                      onChange={(event) => renameRole(index, role, event.target.value)}
                    />
                    <Dropdown
                      value={role.orchestrator ?? ''}
                      ariaLabel={t('prefs.orchestrationOrchestratorFor', { name: label })}
                      options={[
                        { value: '', label: t('prefs.orchestrationOrchestratorAny') },
                        ...ORCHESTRATORS.map((agent) => ({
                          value: agent,
                          label: agentOptionLabel(agent, agentLabel(agent), uiTheme),
                        })),
                      ].map((option) => ({
                        ...option,
                        // One row per name and orchestrator.
                        disabled: settings.roles.some(
                          (other, i) =>
                            i !== index &&
                            other.name === role.name &&
                            (other.orchestrator ?? '') === option.value,
                        ),
                      }))}
                      onChange={(value) =>
                        saveRole(index, {
                          orchestrator: (value || undefined) as OrchestrationRole['orchestrator'],
                        })
                      }
                    />
                    <Dropdown
                      value={role.agent}
                      ariaLabel={t('prefs.orchestrationAgentFor', { name: label })}
                      options={AGENTS.map((agent) => ({
                        value: agent,
                        label: agentOptionLabel(agent, agentLabel(agent), uiTheme),
                      }))}
                      onChange={(value) => {
                        if (value !== role.agent)
                          setAgent(index, value as OrchestrationRole['agent'])
                      }}
                    />
                    <Dropdown
                      value={role.model ?? ''}
                      ariaLabel={t('prefs.orchestrationModelFor', { name: label })}
                      options={modelOptions(role)}
                      searchable
                      allowCustomValue
                      customOptionLabel={(value) =>
                        t('prefs.orchestrationCustomModel', { value: value.trim() })
                      }
                      onChange={(value) => setModel(index, role, value.trim())}
                    />
                    <Dropdown
                      value={role.effort ?? ''}
                      ariaLabel={t('prefs.orchestrationEffortFor', { name: label })}
                      disabled={cursor || (grok && efforts.length === 0 && !role.effort)}
                      options={[
                        { value: '', label: t('prefs.orchestrationModelDefault') },
                        ...efforts.map((effort) => ({
                          value: effort,
                          label: effort,
                        })),
                      ]}
                      onChange={(value) => saveRole(index, { effort: value || null })}
                    />
                    <button
                      type="button"
                      role="switch"
                      className={styles.switch}
                      aria-checked={role.readOnly}
                      aria-label={t('prefs.orchestrationReadOnlyFor', { name: label })}
                      title={
                        cursor
                          ? t('prefs.orchestrationCursorReadOnly')
                          : grok
                            ? t('prefs.orchestrationGrokReadOnly')
                            : claude
                              ? t('prefs.orchestrationClaudeReadOnly')
                              : undefined
                      }
                      onClick={() =>
                        saveRole(index, {
                          readOnly: !role.readOnly,
                          ...(claude && !role.readOnly ? { allowMcp: false } : {}),
                        })
                      }
                    />
                    <input
                      className={controls.input}
                      type="number"
                      min={0}
                      max={MAX_TIMEOUT_SECONDS}
                      step={1}
                      placeholder={t('prefs.orchestrationBudgetDefault')}
                      value={role.timeoutSeconds ?? ''}
                      aria-label={t('prefs.orchestrationTimeoutFor', { name: label })}
                      onChange={(event) => {
                        const seconds = secondsFrom(event.target.value)
                        if (seconds !== undefined) saveRole(index, { timeoutSeconds: seconds })
                      }}
                    />
                    <TokenLimitInput
                      placeholder={t('prefs.orchestrationBudgetDefault')}
                      value={role.tokenLimit ?? null}
                      label={t('prefs.orchestrationTokenLimitFor', { name: label })}
                      onCommit={(tokens) => saveRole(index, { tokenLimit: tokens })}
                    />
                    <Dropdown
                      value={role.fallback ?? ''}
                      ariaLabel={t('prefs.orchestrationFallbackFor', { name: label })}
                      options={[
                        { value: '', label: t('prefs.orchestrationFallbackNone') },
                        ...[...new Set(settings.roles.map((other) => other.name))]
                          .filter((other) => canFallBackToName(role, other, settings.roles))
                          .map((other) => ({ value: other, label: other })),
                      ]}
                      onChange={(value) => saveRole(index, { fallback: value || null })}
                    />
                    <button
                      type="button"
                      className={controls.iconBtnSm}
                      aria-label={t('prefs.orchestrationRemoveRole', { name: label })}
                      onClick={() => save({ roles: settings.roles.filter((_, i) => i !== index) })}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  {nameInvalid ? (
                    <p className={styles.error}>{t('prefs.orchestrationRoleNameInvalid')}</p>
                  ) : null}
                  <RoleExtras
                    role={role}
                    label={label}
                    onSave={(patch) => saveRole(index, patch)}
                  />
                </div>
              )
            })}
          </div>
        )}
        {settings.roles.length > 0 ? (
          <>
            <p className={controls.hint}>{t('prefs.orchestrationFallbackHint')}</p>
            <p className={controls.hint}>{t('prefs.orchestrationOrchestratorHint')}</p>
          </>
        ) : null}

        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm}`}
          onClick={() =>
            save({
              roles: [
                ...settings.roles,
                {
                  name: nextRoleName(settings.roles),
                  agent: 'codex',
                  model: null,
                  effort: null,
                  readOnly: false,
                  timeoutSeconds: null,
                },
              ],
            })
          }
        >
          <Plus size={14} />
          {t('prefs.orchestrationAddRole')}
        </button>
      </SettingsSection>

      <RoutingSection />
    </>
  )
}
