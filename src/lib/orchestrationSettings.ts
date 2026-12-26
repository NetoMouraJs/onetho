import {
  CLAUDE_MODEL_ALIASES,
  DEFAULT_PREFERENCES,
  DEFAULT_ROUTING_SETTINGS,
  type DelegateKind,
  type EffortClass,
  type OrchestrationRole,
  type OrchestrationSettings,
  type OrchestrationSkillSettings,
  type QuotaGate,
  type RoutingRule,
  type RoutingSettings,
} from './types'

export { CLAUDE_MODEL_ALIASES }

const DEFAULTS = DEFAULT_PREFERENCES.orchestration

export const MAX_CONCURRENT_LIMITS = { min: 1, max: 16 } as const

/** What `claude --effort` takes (Claude Code 2.1.285). */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * The efforts every model Codex 0.159 lists accepts, offered when Codex could not be asked for
 * its models. Without them a role could only run on the model's default effort.
 */
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

/** Default and Grok model efforts, excluding xhigh for Grok 4.5 variants. */
export function grokEfforts(model: string | null): readonly string[] {
  if (model === null) return GROK_EFFORTS
  if (!model.startsWith('grok-')) return []
  return model.startsWith('grok-4.5') ? GROK_EFFORTS.slice(0, 3) : GROK_EFFORTS
}

/** A week. Past what any worker budget needs, and far below what the orchestrator can hold. */
export const MAX_TIMEOUT_SECONDS = 7 * 24 * 60 * 60

/** A token limit the preferences can store. 0 means no limit. */
export const MAX_TOKEN_LIMIT = 1_000_000_000_000

/**
 * A role, model or effort name the orchestrator accepts: not empty, no whitespace, and not starting
 * with `-`, because a Claude model ends up on a command line.
 */
export function isOrchestrationName(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !/[\s\p{Cc}]/u.test(value)
}

const optionalName = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && isOrchestrationName(value))

const wholeSeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT_SECONDS

const wholeTokens = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TOKEN_LIMIT

/** A row's orchestrator: absent or null serves any planner. */
const ORCHESTRATORS: readonly unknown[] = [undefined, null, 'claude', 'codex']
const SKILL_BACKENDS: readonly unknown[] = ['auto', 'skill', 'mcp']
const SKILL_STRATEGIES: readonly unknown[] = [
  'auto',
  'economy',
  'balanced',
  'quality',
  'research',
  'parallel',
  'rescue',
]
const SKILL_PROVIDER_SWITCHES: readonly unknown[] = ['ask', 'automatic', 'never']
const SKILL_PROVIDERS: readonly unknown[] = ['codex', 'claude', 'agy', 'kimi']

function normalizeSkillSettings(raw: unknown): OrchestrationSkillSettings {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const defaults = DEFAULTS.skill
  return {
    backend: SKILL_BACKENDS.includes(source.backend)
      ? (source.backend as OrchestrationSkillSettings['backend'])
      : defaults.backend,
    defaultStrategy: SKILL_STRATEGIES.includes(source.defaultStrategy)
      ? (source.defaultStrategy as OrchestrationSkillSettings['defaultStrategy'])
      : defaults.defaultStrategy,
    providerSwitch: SKILL_PROVIDER_SWITCHES.includes(source.providerSwitch)
      ? (source.providerSwitch as OrchestrationSkillSettings['providerSwitch'])
      : defaults.providerSwitch,
    conserveProvider: SKILL_PROVIDERS.includes(source.conserveProvider)
      ? (source.conserveProvider as OrchestrationSkillSettings['conserveProvider'])
      : null,
    preferredProvider: SKILL_PROVIDERS.includes(source.preferredProvider)
      ? (source.preferredProvider as OrchestrationSkillSettings['preferredProvider'])
      : null,
  }
}

/**
 * Flags each runtime sets itself, as `WorkerRuntime::owned_flags` in `orchestrator_runtime.rs`
 * lists them. A role that passed one would change the output, the session or the access.
 */
const OWNED_FLAGS: Record<OrchestrationRole['agent'], readonly string[]> = {
  codex: ['--stdio', '--listen'],
  claude: [
    '-p',
    '--print',
    '--input-format',
    '--output-format',
    '--verbose',
    '--permission-mode',
    '--dangerously-skip-permissions',
    '-r',
    '--resume',
    '-c',
    '--continue',
    '--session-id',
    '--model',
    '--effort',
  ],
  cursor: [
    '-p',
    '--print',
    '--output-format',
    '--mode',
    '--trust',
    '--workspace',
    '--resume',
    '--continue',
    '--model',
    '-f',
    '--force',
    '--yolo',
    '--sandbox',
    '--approve-mcps',
  ],
  grok: [
    '-p',
    '--single',
    '--output-format',
    '--prompt-file',
    '--prompt-json',
    '-r',
    '--resume',
    '-c',
    '--continue',
    '-s',
    '--session-id',
    '-m',
    '--model',
    '--permission-mode',
    '--always-approve',
    '--yolo',
    '--cwd',
    '--sandbox',
    '--disallowed-tools',
    '--deny',
    '--allow',
    '--tools',
    '--max-turns',
    '--reasoning-effort',
    '--effort',
  ],
}

/** Variables Onetho sets on workers itself, compared case-insensitively. */
const RESERVED_ENV = ['ALETHE_PLANNER', 'CURSOR_CONFIG_DIR', 'PATH', 'ONETHO_WORKER']

export type RoleProfileProblem =
  | { kind: 'flag'; value: string }
  | { kind: 'env'; value: string }
  | { kind: 'envName'; value: string }
  | { kind: 'mcpUnsupported'; value: OrchestrationRole['agent'] }
  | { kind: 'claudeReadOnlyArg'; value: string }
  | { kind: 'claudeReadOnlyMcp' }

/** Agents that can turn MCP access on for a worker (#74). Others reject `allowMcp: true`. */
export const MCP_ACCESS_AGENTS = ['cursor', 'claude'] as const

export function roleSupportsMcpAccess(agent: OrchestrationRole['agent']): boolean {
  return (MCP_ACCESS_AGENTS as readonly string[]).includes(agent)
}

/** Why the orchestrator would refuse a role's extra arguments or environment, if it would. */
export function roleProfileProblem(role: OrchestrationRole): RoleProfileProblem | null {
  if (role.agent === 'claude' && role.readOnly) {
    if (role.allowMcp) return { kind: 'claudeReadOnlyMcp' }
    const args = role.extraArgs ?? []
    const isValue = (value: string | undefined) => !!value && !value.startsWith('-')
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]
      const equals = arg.indexOf('=')
      const flag = equals < 0 ? arg : arg.slice(0, equals)
      if (flag !== '--add-dir' && flag !== '--append-system-prompt') {
        return { kind: 'claudeReadOnlyArg', value: arg }
      }
      if (equals >= 0) {
        if (equals === arg.length - 1) return { kind: 'claudeReadOnlyArg', value: arg }
        continue
      }
      if (!isValue(args[index + 1])) return { kind: 'claudeReadOnlyArg', value: arg }
      index++
      if (flag === '--add-dir') {
        while (isValue(args[index + 1])) index++
      }
    }
  }
  if (role.allowMcp && !roleSupportsMcpAccess(role.agent)) {
    return { kind: 'mcpUnsupported', value: role.agent }
  }
  const owned = OWNED_FLAGS[role.agent]
  for (const arg of role.extraArgs ?? []) {
    const flag = arg.split('=', 1)[0]
    if (owned.includes(flag)) return { kind: 'flag', value: flag }
  }
  for (const key of Object.keys(role.env ?? {})) {
    if (key === '' || /[=\0]/.test(key)) return { kind: 'envName', value: key }
    const upper = key.toUpperCase()
    if (RESERVED_ENV.includes(upper) || upper.startsWith('AI_MEMORY_')) {
      return { kind: 'env', value: key }
    }
  }
  return null
}

/** One argument per line, so an argument with spaces needs no quoting. */
export function parseRoleArgs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** `NAME=value` per line. Lines without a name are returned apart so the editor can point at them. */
export function parseRoleEnv(text: string): { env: Record<string, string>; invalid: string[] } {
  const env: Record<string, string> = {}
  const invalid: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const at = line.indexOf('=')
    if (at <= 0) {
      invalid.push(line)
      continue
    }
    env[line.slice(0, at).trim()] = line.slice(at + 1)
  }
  return { env, invalid }
}

export function formatRoleEnv(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const isStringRecord = (value: unknown): value is Record<string, string> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every((item) => typeof item === 'string')

/** Whether the orchestrator would run this role as it is written. */
export function isValidRole(role: unknown): role is OrchestrationRole {
  if (!role || typeof role !== 'object') return false
  const {
    name,
    agent,
    model,
    effort,
    readOnly,
    timeoutSeconds,
    tokenLimit,
    orchestrator,
    extraArgs,
    env,
    instructions,
    allowMcp,
  } = role as Record<string, unknown>
  if (typeof name !== 'string' || !isOrchestrationName(name)) return false
  if (agent !== 'codex' && agent !== 'claude' && agent !== 'cursor' && agent !== 'grok') {
    return false
  }
  if (!optionalName(model) || !optionalName(effort) || typeof readOnly !== 'boolean') return false
  if (timeoutSeconds !== null && !wholeSeconds(timeoutSeconds)) return false
  if (tokenLimit !== undefined && tokenLimit !== null && !wholeTokens(tokenLimit)) return false
  if (!ORCHESTRATORS.includes(orchestrator)) return false
  if (extraArgs !== undefined && !isStringList(extraArgs)) return false
  if (env !== undefined && !isStringRecord(env)) return false
  if (instructions !== undefined && instructions !== null && typeof instructions !== 'string') {
    return false
  }
  if (allowMcp !== undefined && typeof allowMcp !== 'boolean') return false
  // Cursor still rejects effort.
  return agent !== 'cursor' || !effort
}

/**
 * Settings read from disk. A role the orchestrator would refuse is dropped rather than repaired:
 * changing a role's agent or permissions would change what it means.
 */
export function normalizeOrchestrationSettings(raw: unknown): OrchestrationSettings {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  // One row per name and orchestrator (#276). Names hold no whitespace, so the key is unambiguous.
  const seen = new Set<string>()
  const roles = (Array.isArray(source.roles) ? source.roles : []).filter(
    (role): role is OrchestrationRole => {
      if (!isValidRole(role)) return false
      const key = `${role.orchestrator ?? ''} ${role.name}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    },
  )
  const maxConcurrent =
    typeof source.maxConcurrent === 'number' && Number.isFinite(source.maxConcurrent)
      ? Math.min(
          MAX_CONCURRENT_LIMITS.max,
          Math.max(MAX_CONCURRENT_LIMITS.min, Math.round(source.maxConcurrent)),
        )
      : DEFAULTS.maxConcurrent
  const defaultTimeoutSeconds = wholeSeconds(source.defaultTimeoutSeconds)
    ? source.defaultTimeoutSeconds
    : DEFAULTS.defaultTimeoutSeconds
  const jobTokenLimit = wholeTokens(source.jobTokenLimit)
    ? source.jobTokenLimit
    : DEFAULTS.jobTokenLimit
  const dayTokenLimit = wholeTokens(source.dayTokenLimit)
    ? source.dayTokenLimit
    : DEFAULTS.dayTokenLimit
  return {
    roles: roles.map(({ fallback, orchestrator, allowMcp, tokenLimit, ...rest }) => {
      const withMcp = { ...rest, allowMcp: allowMcp === true }
      const withTokens =
        tokenLimit === undefined || tokenLimit === null ? withMcp : { ...withMcp, tokenLimit }
      const role = orchestrator ? { ...withTokens, orchestrator } : withTokens
      return fallback && canFallBackToName(role, fallback, roles) ? { ...role, fallback } : role
    }),
    maxConcurrent,
    defaultTimeoutSeconds,
    jobTokenLimit,
    dayTokenLimit,
    workerDisabledPlugins: pluginIds(
      Array.isArray(source.workerDisabledPlugins) ? source.workerDisabledPlugins : [],
    ),
    routing: normalizeRoutingSettings(source.routing),
    skill: normalizeSkillSettings(source.skill),
  }
}

const DELEGATE_KINDS: readonly unknown[] = [
  'research',
  'code',
  'review',
  'command',
  'scrap',
  'docs',
]
const EFFORT_CLASSES: readonly unknown[] = ['light', 'standard', 'deep']
const GATE_AGENTS: readonly unknown[] = ['claude', 'codex']
const GATE_WINDOWS: readonly unknown[] = ['short', 'week', 'opus']
const ROUTING_PRESET_IDS: readonly unknown[] = ['economy', 'balanced', 'performance', 'custom']
const ON_BOTH_CRITICAL: readonly unknown[] = ['ask', 'run-cheapest', 'block']

/** A gate keeps only what the orchestrator can evaluate: known window, whole percent 1–99. */
export function isValidQuotaGate(gate: unknown): gate is QuotaGate {
  if (!gate || typeof gate !== 'object') return false
  const { agent, window, below } = gate as Record<string, unknown>
  return (
    GATE_AGENTS.includes(agent) &&
    GATE_WINDOWS.includes(window) &&
    typeof below === 'number' &&
    Number.isInteger(below) &&
    below >= 1 &&
    below <= 99
  )
}

/**
 * Whether the orchestrator would evaluate this rule. A rule naming a role that does not exist is
 * kept — the router skips it at resolve time and the Preferences editor flags it, so renaming a
 * role never silently deletes the rules pointing at it.
 */
export function isValidRoutingRule(rule: unknown): rule is RoutingRule {
  if (!rule || typeof rule !== 'object') return false
  const { id, enabled, kinds, efforts, gates, role } = rule as Record<string, unknown>
  if (typeof id !== 'string' || id.length === 0) return false
  if (typeof enabled !== 'boolean') return false
  if (typeof role !== 'string' || !isOrchestrationName(role)) return false
  const list = (value: unknown, allowed: readonly unknown[]) =>
    Array.isArray(value) && value.every((entry) => allowed.includes(entry))
  if (!list(kinds, DELEGATE_KINDS) || !list(efforts, EFFORT_CLASSES)) return false
  return Array.isArray(gates) && gates.every(isValidQuotaGate)
}

/** Routing settings read from disk; invalid rules and gates are dropped, not repaired. */
export function normalizeRoutingSettings(raw: unknown): RoutingSettings {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const seen = new Set<string>()
  const rules = (Array.isArray(source.rules) ? source.rules : []).filter(
    (rule): rule is RoutingRule => {
      if (!isValidRoutingRule(rule) || seen.has(rule.id)) return false
      seen.add(rule.id)
      return true
    },
  )
  const threshold = source.criticalThreshold
  return {
    preset: ROUTING_PRESET_IDS.includes(source.preset)
      ? (source.preset as RoutingSettings['preset'])
      : DEFAULT_ROUTING_SETTINGS.preset,
    rules,
    criticalThreshold:
      typeof threshold === 'number' &&
      Number.isInteger(threshold) &&
      threshold >= 10 &&
      threshold <= 99
        ? threshold
        : DEFAULT_ROUTING_SETTINGS.criticalThreshold,
    allowOpusOnDeep:
      typeof source.allowOpusOnDeep === 'boolean'
        ? source.allowOpusOnDeep
        : DEFAULT_ROUTING_SETTINGS.allowOpusOnDeep,
    onBothCritical: ON_BOTH_CRITICAL.includes(source.onBothCritical)
      ? (source.onBothCritical as RoutingSettings['onBothCritical'])
      : DEFAULT_ROUTING_SETTINGS.onBothCritical,
  }
}

/** Lists the UI needs when editing rules, typed as the real unions. */
export const ROUTING_KINDS = DELEGATE_KINDS as readonly DelegateKind[]
export const ROUTING_EFFORT_CLASSES = EFFORT_CLASSES as readonly EffortClass[]

/**
 * Whether `role` may run as `fallback` while its provider is running out (#268): another role,
 * and never a writable one for a read-only role. The orchestrator checks the same.
 */
export function canFallBackTo(
  role: Pick<OrchestrationRole, 'name' | 'readOnly'>,
  fallback: Pick<OrchestrationRole, 'name' | 'readOnly'> | undefined,
): boolean {
  if (!fallback || fallback.name === role.name) return false
  return !role.readOnly || fallback.readOnly
}

/**
 * Whether `role` may keep `name` as its fallback: a row of that name it reaches may run in its
 * place. A row for one orchestrator reaches that orchestrator's row of the name, else the row for
 * any; a row for any serves every planner, so it reaches every row of the name (#276).
 */
export function canFallBackToName(
  role: Pick<OrchestrationRole, 'name' | 'readOnly' | 'orchestrator'>,
  name: string,
  roles: readonly OrchestrationRole[],
): boolean {
  const named = roles.filter((other) => other.name === name)
  const reached = role.orchestrator
    ? [
        named.find((other) => other.orchestrator === role.orchestrator) ??
          named.find((other) => !other.orchestrator),
      ]
    : named
  return reached.some((other) => canFallBackTo(role, other))
}

/** Codex plugin ids, each once; anything Codex could not take as an id is dropped. */
export function pluginIds(values: readonly unknown[]): string[] {
  const ids = values.filter(
    (value): value is string => typeof value === 'string' && isOrchestrationName(value),
  )
  return [...new Set(ids)]
}
