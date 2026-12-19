import { splitCustomCliCommand } from './customAgents'
import { stripSessionArgs } from './sessionLaunch'
import {
  agentCliCommand,
  type AgentType,
  ALL_AGENT_TYPES,
  isShellAgentType,
  type ProjectCustomAgent,
  type SubTab,
  type TabCustomLaunch,
} from './types'

export const PROJECT_CUSTOM_AGENT_LABEL_MAX = 48

export type ProjectCustomAgentInput = Omit<ProjectCustomAgent, 'id'>

export type ProjectCustomAgentError =
  'labelEmpty' | 'labelTooLong' | 'commandEmpty' | 'commandInvalid'

const EXECUTABLE_SUFFIX = /\.(exe|cmd|bat|ps1)$/i

/** First arguments that run something other than a conversation. Anything else is a prompt. */
const SUBCOMMANDS: Partial<Record<string, ReadonlySet<string>>> = {
  claude: new Set(
    (
      'accept-program agents attach auth auto-mode doctor gateway import install logs mcp plugin ' +
      'plugins purge respawn rm setup-token stop kill ultrareview update upgrade'
    ).split(' '),
  ),
  // `resume` and `fork` open a conversation, so they are left out.
  codex: new Set(
    (
      'agents exec review login logout mcp plugin app-server remote-control app completion update ' +
      'doctor sandbox debug queue archive delete migrate-rollouts migrate-nfs-db unarchive ' +
      'exec-server features help'
    ).split(' '),
  ),
}

const AGENT_BY_CLI = new Map(
  ALL_AGENT_TYPES.filter((type) => !isShellAgentType(type)).map((type) => [
    agentCliCommand(type)?.toLowerCase(),
    type,
  ]),
)

function isPath(binary: string): boolean {
  return /[\\/]/.test(binary)
}

function agentOfBinary(binary: string): AgentType | undefined {
  const name = binary.split(/[\\/]/).at(-1) ?? binary
  return AGENT_BY_CLI.get(name.replace(EXECUTABLE_SUFFIX, '').toLowerCase())
}

function startsWithSubcommand(agent: AgentType, args: readonly string[]): boolean {
  const [first] = args
  if (first === undefined) return false
  return SUBCOMMANDS[agent]?.has(first) ?? !first.startsWith('-')
}

export function validateProjectCustomAgent(
  input: Pick<ProjectCustomAgentInput, 'label' | 'command'>,
): ProjectCustomAgentError | null {
  const label = input.label.trim()
  if (!label) return 'labelEmpty'
  if (label.length > PROJECT_CUSTOM_AGENT_LABEL_MAX) return 'labelTooLong'
  const command = input.command.trim()
  if (!command) return 'commandEmpty'
  return splitCustomCliCommand(command) ? null : 'commandInvalid'
}

/** The entry as it is stored, or null when it is not valid. */
export function toProjectCustomAgent(
  id: string,
  input: ProjectCustomAgentInput,
): ProjectCustomAgent | null {
  if (validateProjectCustomAgent(input)) return null
  const cwd = input.cwd?.trim()
  return {
    id,
    label: input.label.trim(),
    command: input.command.trim(),
    ...(cwd ? { cwd } : {}),
  }
}

const asString = (value: unknown) => (typeof value === 'string' ? value : '')

export function sanitizeProjectCustomAgents(raw: unknown): ProjectCustomAgent[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  return raw.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Partial<Record<keyof ProjectCustomAgent, unknown>>
    const id = asString(entry.id).trim()
    if (!id || seen.has(id)) return []
    const agent = toProjectCustomAgent(id, {
      label: asString(entry.label),
      command: asString(entry.command),
      cwd: asString(entry.cwd),
    })
    if (!agent) return []
    seen.add(id)
    return [agent]
  })
}

/** `Name (2)`, or the next free number, within the length limit. */
export function duplicateLabel(label: string, taken: readonly string[]): string {
  for (let copy = 2; ; copy++) {
    const suffix = ` (${copy})`
    const name = label.slice(0, PROJECT_CUSTOM_AGENT_LABEL_MAX - suffix.length) + suffix
    if (!taken.includes(name)) return name
  }
}

/**
 * What a tab needs to run the command, or null when the command is not valid. An agent's CLI opens
 * a tab of that agent; a subcommand or any other program runs as typed, in a tab with no session.
 */
export function customAgentTab({
  id,
  command,
}: Pick<ProjectCustomAgent, 'id' | 'command'>): Required<
  Pick<SubTab, 'type' | 'extraArgs' | 'customLaunch'>
> | null {
  const split = splitCustomCliCommand(command)
  if (!split) return null
  const { binary, args } = split
  const agent = agentOfBinary(binary)
  if (!agent || startsWithSubcommand(agent, args)) {
    return { type: 'shell', extraArgs: args, customLaunch: { agentId: id, command: binary } }
  }
  return {
    type: agent,
    extraArgs: args,
    customLaunch: { agentId: id, ...(isPath(binary) ? { launcherPath: binary } : {}) },
  }
}

/** The binary the user's command names, when the tab's type alone does not decide it. */
export function customLaunchBinary(customLaunch: TabCustomLaunch | undefined): string | undefined {
  return customLaunch?.command ?? customLaunch?.launcherPath
}

/**
 * Finds a typed binary with the app's CLI lookup. On Windows that lookup adds the extension itself,
 * so a name that already has one is looked up without it. A path keeps the file the user named.
 */
async function findCustomLauncher(
  binary: string,
  find: (command: string) => Promise<string | null>,
): Promise<string | null> {
  const found = await find(binary)
  if (found || !EXECUTABLE_SUFFIX.test(binary)) return found
  const withoutSuffix = await find(binary.replace(EXECUTABLE_SUFFIX, ''))
  return withoutSuffix && isPath(binary) ? binary : withoutSuffix
}

export type CustomLaunchTarget = {
  command: string
  launcherOverride: string | undefined
  found: boolean
}

/**
 * What to spawn for a tab whose command names its own binary; null when the tab's type decides.
 * When nothing is found, the binary itself is the command: the launch then fails by its name
 * instead of running another install of the same CLI.
 *
 * Inside WSL the backend ignores launcher overrides and its lookup only takes bare names, so there
 * the binary is always the command and a path is trusted as typed.
 */
export async function resolveCustomLaunchTarget(
  type: AgentType,
  customLaunch: TabCustomLaunch | undefined,
  find: (command: string) => Promise<string | null>,
  inWsl = false,
): Promise<CustomLaunchTarget | null> {
  const binary = customLaunchBinary(customLaunch)
  if (!binary) return null
  if (inWsl) {
    const found = isPath(binary) || Boolean(await find(binary))
    return { command: binary, launcherOverride: undefined, found }
  }
  const launcher = await findCustomLauncher(binary, find)
  if (!launcher) return { command: binary, launcherOverride: undefined, found: false }
  return { command: agentCliCommand(type) ?? binary, launcherOverride: launcher, found: true }
}

/**
 * The tab's arguments once the conversation the user asked for no longer applies, such as after
 * moving to another folder. Tabs that did not come from a custom agent keep theirs.
 */
export function argsWithoutTypedSession(
  tab: Pick<SubTab, 'type' | 'extraArgs' | 'customLaunch'>,
): string[] | undefined {
  if (!tab.customLaunch || !tab.extraArgs) return tab.extraArgs
  return stripSessionArgs(tab.type, tab.extraArgs)
}
