import { type AgentType, isShellAgentType } from './types'

export type AgentLaunch = {
  args: string[]
  sessionId?: string
  createdSession: boolean
}

/** Flags that name a conversation, by agent. Each one takes a value. */
const SESSION_VALUE_FLAGS = {
  claude: new Set(['--resume', '-r', '--session-id']),
  opencode: new Set(['--session', '-s']),
  antigravity: new Set(['--conversation']),
  grok: new Set(['--resume', '-r', '--session-id', '-s']),
  codewhale: new Set(['--resume', '-r']),
  cursor: new Set(['--resume']),
} satisfies Record<string, ReadonlySet<string>>

function sessionValueFlags(agent: AgentType): ReadonlySet<string> {
  return (SESSION_VALUE_FLAGS as Partial<Record<string, ReadonlySet<string>>>)[agent] ?? new Set()
}

function stripFlagWithValue(args: string[], flags: ReadonlySet<string>): string[] {
  const clean: string[] = []
  for (let index = 0; index < args.length; index++) {
    if (flags.has(args[index])) {
      index++
      continue
    }
    clean.push(args[index])
  }
  return clean
}

function stripClaudeSessionArgs(args: string[]): string[] {
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.claude).filter(
    (arg) => arg !== '--continue' && arg !== '-c',
  )
}

function stripCodexSessionArgs(args: string[]): string[] {
  if (args[0] !== 'resume') return [...args]
  const rest = args.slice(1)
  if (rest[0] === '--last' || (rest[0] && !rest[0].startsWith('-'))) rest.shift()
  return rest
}

function stripOpenCodeSessionArgs(args: string[]): string[] {
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.opencode).filter(
    (arg) => arg !== '--continue' && arg !== '-c' && arg !== '--resume',
  )
}

function stripAntigravitySessionArgs(args: string[]): string[] {
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.antigravity).filter(
    (arg) => arg !== '--continue' && arg !== '-c',
  )
}

function stripGrokSessionArgs(args: string[]): string[] {
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.grok).filter(
    (arg) => arg !== '--continue' && arg !== '-c',
  )
}

function stripCodewhaleSessionArgs(args: string[]): string[] {
  // Prefer the `resume` subcommand (codex-style). Also drop flag forms.
  if (args[0] === 'resume') {
    const rest = args.slice(1)
    if (rest[0] === '--last' || (rest[0] && !rest[0].startsWith('-'))) rest.shift()
    return stripFlagWithValue(rest, SESSION_VALUE_FLAGS.codewhale).filter(
      (arg) => arg !== '--continue' && arg !== '-c',
    )
  }
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.codewhale).filter(
    (arg) => arg !== '--continue' && arg !== '-c',
  )
}

function stripCursorSessionArgs(args: string[]): string[] {
  return stripFlagWithValue(args, SESSION_VALUE_FLAGS.cursor).filter(
    (arg) => arg !== '--continue' && !arg.startsWith('--resume='),
  )
}

const STRIP_BY_AGENT: Partial<Record<string, (args: string[]) => string[]>> = {
  claude: stripClaudeSessionArgs,
  opencode: stripOpenCodeSessionArgs,
  antigravity: stripAntigravitySessionArgs,
  grok: stripGrokSessionArgs,
  codewhale: stripCodewhaleSessionArgs,
  cursor: stripCursorSessionArgs,
}

/**
 * Claude flags with an optional value that also resume a conversation. Kept out of
 * `SESSION_VALUE_FLAGS` so that built-in tabs, which share it, launch as before.
 */
const CLAUDE_TYPED_SESSION_FLAGS: readonly string[] = ['--from-pr', '--teleport']

const FORK_FLAGS: ReadonlySet<string> = new Set(['--fork-session', '--fork'])
const CODEX_SESSION_SUBCOMMANDS: ReadonlySet<string> = new Set(['resume', 'fork'])
/** Options that Codex accepts only under `resume` and `fork`. */
const CODEX_SESSION_FLAGS: ReadonlySet<string> = new Set([
  '--last',
  '--all',
  '--include-non-interactive',
])
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Typed by the user, the subcommand may follow root options (`codex --model x resume <id>`). */
function stripTypedCodexSessionArgs(args: string[]): string[] {
  const index = args.findIndex((arg) => CODEX_SESSION_SUBCOMMANDS.has(arg))
  if (index === -1) return args
  const rest = args.slice(index + 1)
  const namesSession = rest.some((arg) => arg === '--last' || UUID_RE.test(arg))
  const clean = rest.filter((arg) => !CODEX_SESSION_FLAGS.has(arg) && !UUID_RE.test(arg))
  // Without an id, the first positional is the session's name; otherwise it is a prompt.
  if (!namesSession && clean[0] && !clean[0].startsWith('-')) clean.shift()
  return [...args.slice(0, index), ...clean]
}

/**
 * Removes every argument that picks a conversation from a command the user typed. On top of the
 * agent's own `strip…`, it covers `--flag=value`, a flag whose optional value is missing, and forks.
 */
export function stripSessionArgs(agent: AgentType, args: readonly string[]): string[] {
  if (agent === 'codex') return stripTypedCodexSessionArgs([...args])
  const strip = STRIP_BY_AGENT[agent]
  if (!strip) return [...args]
  const flags = new Set([
    ...sessionValueFlags(agent),
    ...(agent === 'claude' ? CLAUDE_TYPED_SESSION_FLAGS : []),
  ])
  const withoutFlags = args.filter((arg, index) => {
    if (FORK_FLAGS.has(arg) || flags.has(arg.split('=')[0])) return false
    // A value is optional: what follows the flag is its value only when it is not another option.
    return index === 0 || !flags.has(args[index - 1]) || arg.startsWith('-')
  })
  return strip(withoutFlags)
}

export function hasSessionArgs(agent: AgentType, args: readonly string[]): boolean {
  return stripSessionArgs(agent, args).length !== args.length
}

export function forksSession(args: readonly string[]): boolean {
  return args.some((arg) => FORK_FLAGS.has(arg))
}

/** The conversation `--resume <uuid>` reopens, when the arguments alone settle it. */
function resumedSessionId(agent: AgentType, args: readonly string[]): string | undefined {
  if (!sessionValueFlags(agent).has('--resume') || forksSession(args)) return undefined
  const candidates = args.map((arg, index) => {
    if (arg === '--resume' || arg === '-r') return args[index + 1]
    return arg.startsWith('--resume=') ? arg.slice('--resume='.length) : undefined
  })
  return candidates.find((value) => value !== undefined && UUID_RE.test(value))
}

/** Flags that open a list to choose from when they come without a value. */
const PICKER_FLAGS: ReadonlySet<string> = new Set(['--resume', '-r', ...CLAUDE_TYPED_SESSION_FLAGS])

function opensSessionPicker(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    const [flag, value] = arg.split('=', 2)
    if (!PICKER_FLAGS.has(flag)) return false
    if (value !== undefined) return value === ''
    const next = args[index + 1]
    return next === undefined || next.startsWith('-')
  })
}

/** What follows `codex resume`, or null when the command does something else. */
function codexResumeArgs(args: readonly string[]): string[] | null {
  const index = args.findIndex((arg) => CODEX_SESSION_SUBCOMMANDS.has(arg))
  return args[index] === 'resume' ? args.slice(index + 1) : null
}

/**
 * The session id a typed command reopens, for finding the tab that already follows it. Kept apart
 * from the launch, where Codex session ids only come from its watcher.
 */
export function typedSessionId(agent: AgentType, args: readonly string[]): string | undefined {
  if (agent !== 'codex') return resumedSessionId(agent, args)
  const rest = codexResumeArgs(args)
  // With `--last`, an id is part of the prompt.
  if (!rest || rest.includes('--last') || forksSession(args)) return undefined
  return rest.find((arg) => UUID_RE.test(arg))
}

/** `codex resume` with a session id, a name or `--last`; on its own it opens a list. */
function codexResumesFixedSession(args: readonly string[]): boolean {
  const rest = codexResumeArgs(args)
  if (!rest) return false
  if (rest.some((arg) => arg === '--last' || UUID_RE.test(arg))) return true
  const [name] = rest.filter((arg) => !CODEX_SESSION_FLAGS.has(arg))
  return name !== undefined && !name.startsWith('-')
}

/** Whether the typed arguments always lead to the same conversation: no fork, nothing to choose. */
export function namesFixedConversation(agent: AgentType, args: readonly string[]): boolean {
  if (!hasSessionArgs(agent, args) || forksSession(args)) return false
  return agent === 'codex' ? codexResumesFixedSession(args) : !opensSessionPicker(args)
}

/** Claude's per-launch flags for its MCP servers and hooks settings. */
export function claudeLaunchFlags(
  mcpConfigPaths?: readonly string[],
  hooksSettingsPath?: string,
): string[] {
  return [
    ...(mcpConfigPaths ?? []).flatMap((path) => ['--mcp-config', path]),
    ...(hooksSettingsPath ? ['--settings', hooksSettingsPath] : []),
  ]
}

export function buildAgentLaunch(
  agent: AgentType,
  baseArgs: readonly string[] = [],
  sessionId?: string,
  createUuid: () => string = () => crypto.randomUUID(),

  mcpConfigPaths?: readonly string[],
  hooksSettingsPath?: string,
): AgentLaunch {
  if (isShellAgentType(agent)) {
    return { args: [...baseArgs], sessionId: undefined, createdSession: false }
  }

  if (agent === 'claude') {
    const clean = stripClaudeSessionArgs([...baseArgs])
    const flags = claudeLaunchFlags(mcpConfigPaths, hooksSettingsPath)
    if (sessionId) {
      return {
        args: ['--resume', sessionId, ...flags, ...clean],
        sessionId,
        createdSession: false,
      }
    }
    const createdId = createUuid()
    return {
      args: ['--session-id', createdId, ...flags, ...clean],
      sessionId: createdId,
      createdSession: true,
    }
  }

  if (agent === 'codex') {
    const clean = stripCodexSessionArgs([...baseArgs])
    return {
      args: sessionId ? ['resume', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  if (agent === 'opencode') {
    const clean = stripOpenCodeSessionArgs([...baseArgs])

    return {
      args: sessionId ? ['--session', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  if (agent === 'antigravity') {
    const clean = stripAntigravitySessionArgs([...baseArgs])
    return {
      args: sessionId ? ['--conversation', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  if (agent === 'kiro') {
    // kiro-cli only accepts flags like --trust-all-tools under the `chat`
    // subcommand — passed bare, it rejects them before falling back to it.
    return { args: ['chat', ...baseArgs], sessionId: undefined, createdSession: false }
  }

  // Cursor mints its own chat IDs (`cursor-agent create-chat`), so the pane arrives here already
  // holding one: there is nothing to generate, only a `--resume` to attach.
  if (agent === 'cursor') {
    const clean = stripCursorSessionArgs([...baseArgs])
    return {
      args: sessionId ? ['--resume', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  // Grok Build resumes by ID (`--resume`); interactive TUI does not mint IDs via --session-id.
  if (agent === 'grok') {
    const clean = stripGrokSessionArgs([...baseArgs])
    return {
      args: sessionId ? ['--resume', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  // Codewhale uses the `resume` subcommand (same shape as Codex).
  if (agent === 'codewhale') {
    const clean = stripCodewhaleSessionArgs([...baseArgs])
    return {
      args: sessionId ? ['resume', sessionId, ...clean] : clean,
      sessionId,
      createdSession: false,
    }
  }

  return { args: [...baseArgs], sessionId: undefined, createdSession: false }
}

/**
 * `buildAgentLaunch` for a tab opened from a project custom agent. Until the tab has a conversation
 * the user's session arguments win, untouched; from then on the tab follows its own.
 */
export function buildCustomAgentLaunch(
  agent: AgentType,
  baseArgs: readonly string[] = [],
  sessionId?: string,
  createUuid?: () => string,
  mcpConfigPaths?: readonly string[],
  hooksSettingsPath?: string,
): AgentLaunch {
  if (!sessionId && hasSessionArgs(agent, baseArgs)) {
    return {
      // Last, because `--mcp-config` takes several values and would swallow a prompt after it.
      args: [...baseArgs, ...claudeLaunchFlags(mcpConfigPaths, hooksSettingsPath)],
      sessionId: resumedSessionId(agent, baseArgs),
      createdSession: false,
    }
  }
  return buildAgentLaunch(
    agent,
    stripSessionArgs(agent, baseArgs),
    sessionId,
    createUuid,
    mcpConfigPaths,
    hooksSettingsPath,
  )
}
