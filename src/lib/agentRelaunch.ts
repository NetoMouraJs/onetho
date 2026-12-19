import { useProjectsStore } from '../stores/projectsStore'
import { useTerminalsStore } from '../stores/terminalsStore'
import { preparePtyRuntimeLaunch } from './agentRuntimeAdapter'
import { aiMemoryTerminalArgs } from './aiMemoryLaunch'
import { claudeLaunchExtras, plannerLabelFor, recordClaudeLaunch } from './claudeMcpConfigs'
import { openAgentLinkTerminalArgs } from './openAgentLinkLaunch'
import { resolveCustomLaunchTarget } from './projectCustomAgents'
import { ptyLaunchTarget } from './ptyLaunchTarget'
import { type AgentLaunch, buildAgentLaunch, buildCustomAgentLaunch } from './sessionLaunch'
import {
  codexMcpConfigWrite,
  cursorMcpConfigWrite,
  findCliLauncher,
  grokMcpConfigWrite,
  restartPty,
} from './tauri'
import type { AgentRuntimeProfile, AgentType, TabCustomLaunch } from './types'

/**
 * Replaces the process in a pane's pty with a fresh launch of its agent. Every relaunch goes
 * through here so a Claude pane always gets its MCP servers and hooks back, which it only reads at
 * launch (#248). Throws when the restart fails; the launch is only recorded once it went through.
 */
export async function relaunchAgentPty({
  ptyId,
  agent,
  runtimeProfile,
  extraArgs,
  sessionId,
  cwd,
  graphifyRepo,
  runAsAdmin,
  customLaunch,
}: {
  ptyId: string
  agent: AgentType
  runtimeProfile?: AgentRuntimeProfile
  extraArgs?: string[]
  sessionId?: string
  cwd?: string
  graphifyRepo?: string | null
  runAsAdmin?: boolean
  customLaunch?: TabCustomLaunch
}): Promise<AgentLaunch> {
  const prepared = preparePtyRuntimeLaunch(agent, runtimeProfile, extraArgs ?? [], undefined, {
    claudeFullscreen: useProjectsStore.getState().preferences.claudeFullscreen,
  })
  const extras =
    agent === 'claude' ? await claudeLaunchExtras({ ptyId, cwd, graphifyRepo }) : undefined
  const memoryArgs = await aiMemoryTerminalArgs(agent, cwd)

  const orchestratorEnabled =
    useProjectsStore.getState().preferences.enabledFeatures.orchestrator
  if (orchestratorEnabled && cwd) {
    const label = plannerLabelFor(ptyId, agent)
    if (agent === 'codex') {
      await codexMcpConfigWrite(cwd, ptyId, label, agent).catch(() => undefined)
    } else if (agent === 'cursor') {
      await cursorMcpConfigWrite(cwd, ptyId, label, agent).catch(() => undefined)
    } else if (agent === 'grok') {
      await grokMcpConfigWrite(cwd, ptyId, label, agent).catch(() => undefined)
    }
  }

  const openAgentLinkArgs = await openAgentLinkTerminalArgs(agent, cwd)
  const launchArgs =
    agent === 'cursor' && orchestratorEnabled && !prepared.args.includes('--approve-mcps')
      ? [...prepared.args, '--approve-mcps']
      : prepared.args

  const buildLaunch = customLaunch ? buildCustomAgentLaunch : buildAgentLaunch
  const launch = buildLaunch(
    agent,
    launchArgs,
    sessionId,
    undefined,
    extras?.mcpConfigPaths,
    extras?.hooksSettingsPath,
  )
  const customTarget = await resolveCustomLaunchTarget(agent, customLaunch, findCliLauncher)
  const { command, launcherOverride } = customTarget ?? ptyLaunchTarget(agent)
  useTerminalsStore.getState().beginRestart(ptyId)
  await restartPty({
    id: ptyId,
    cols: 80,
    rows: 24,
    // A plain shell tab has no CLI and restarts on the shell chosen in Preferences, if any.
    command,
    launcherOverride,
    cwd: cwd || undefined,
    // Codex's `-c` overrides are root options, so they go before any subcommand (`resume`).
    extraArgs: [...memoryArgs, ...openAgentLinkArgs, ...launch.args],
    runAsAdmin: agent === 'shell' && !customTarget && runAsAdmin,
    env: { ...(prepared.env ?? {}), ALETHE_PLANNER: ptyId },
  })
  if (extras) recordClaudeLaunch(ptyId, extras.orchestrator)
  return launch
}
