import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectsStore } from '../stores/projectsStore'
import { relaunchAgentPty } from './agentRelaunch'
import { hasOrchestratorTools, recordClaudeLaunch } from './claudeMcpConfigs'
import { cursorMcpConfigWrite, findCliLauncher, grokMcpConfigWrite, restartPty } from './tauri'
import { openAgentLinkTerminalSetup } from './tauri/orchestrator'

vi.mock('./tauri/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri/orchestrator')>()),
  openAgentLinkTerminalSetup: vi.fn(async () => []),
}))

vi.mock('./tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tauri')>()),
  agentHooksSettingsPath: vi.fn(async () => 'C:\\Temp\\hooks.json'),
  restartPty: vi.fn(async ({ id }: { id: string }) => ({ id })),
  orchestratorMcpConfigPath: vi.fn(async () => 'C:\\Temp\\orchestrator-mcp.json'),
  playwrightMcpConfigPath: vi.fn(async () => 'C:\\Temp\\playwright-mcp.json'),
  aiMemoryDetect: vi.fn(async () => ({ installed: false })),
  codexMcpConfigWrite: vi.fn(async () => undefined),
  cursorMcpConfigWrite: vi.fn(async () => undefined),
  grokMcpConfigWrite: vi.fn(async () => undefined),
  findCliLauncher: vi.fn(async (name: string) => `C:\\bin\\${name}.cmd`),
}))

beforeEach(() => {
  vi.mocked(restartPty).mockClear()
  vi.mocked(openAgentLinkTerminalSetup).mockClear()
  recordClaudeLaunch('pty-1', false)
  const { preferences } = useProjectsStore.getState()
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: {
        ...preferences.enabledFeatures,
        orchestrator: true,
        openAgentLink: false,
      },
    },
  })
})

// Every relaunch of a Claude pane keeps its MCP servers and hooks, and only a launch that went
// through counts as the pane having the orchestrator tools (#248).
describe('relaunchAgentPty', () => {
  it('relaunches Claude with its MCP servers and hooks and records the tools', async () => {
    await relaunchAgentPty({ ptyId: 'pty-1', agent: 'claude', cwd: 'C:\\repo' })

    const args = vi.mocked(restartPty).mock.calls[0][0].extraArgs ?? []
    expect(args).toEqual(
      expect.arrayContaining(['--mcp-config', 'C:\\Temp\\orchestrator-mcp.json']),
    )
    expect(args).toEqual(expect.arrayContaining(['--settings', 'C:\\Temp\\hooks.json']))
    expect(hasOrchestratorTools('pty-1')).toBe(true)
  })

  it('hands a Claude inside WSL its MCP servers and hooks in guest form', async () => {
    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'claude',
      cwd: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo',
    })

    const args = vi.mocked(restartPty).mock.calls[0][0].extraArgs ?? []
    expect(args).toEqual(
      expect.arrayContaining(['--mcp-config', '/mnt/c/Temp/orchestrator-mcp.json']),
    )
    expect(args).toEqual(expect.arrayContaining(['--settings', '/mnt/c/Temp/hooks.json']))
    expect(args.some((arg) => arg.includes('C:\\'))).toBe(false)
  })

  it('records nothing when the restart fails', async () => {
    vi.mocked(restartPty).mockRejectedValueOnce(new Error('spawn failed'))

    await expect(
      relaunchAgentPty({ ptyId: 'pty-1', agent: 'claude', cwd: 'C:\\repo' }),
    ).rejects.toThrow('spawn failed')

    expect(hasOrchestratorTools('pty-1')).toBe(false)
  })

  it('registers Cursor planner MCP and auto-approves MCP servers', async () => {
    await relaunchAgentPty({ ptyId: 'pty-1', agent: 'cursor', cwd: 'C:\\repo' })

    expect(vi.mocked(cursorMcpConfigWrite)).toHaveBeenCalledWith(
      'C:\\repo',
      'pty-1',
      expect.any(String),
      'cursor',
    )
    const args = vi.mocked(restartPty).mock.calls[0][0].extraArgs ?? []
    expect(args).toEqual(expect.arrayContaining(['--approve-mcps']))
  })

  it('registers Grok planner MCP on relaunch', async () => {
    await relaunchAgentPty({ ptyId: 'pty-1', agent: 'grok', cwd: 'C:\\repo' })

    expect(vi.mocked(grokMcpConfigWrite)).toHaveBeenCalledWith(
      'C:\\repo',
      'pty-1',
      expect.any(String),
      'grok',
    )
    expect(vi.mocked(openAgentLinkTerminalSetup)).toHaveBeenCalledWith(
      'grok',
      'C:\\repo',
      false,
    )
  })

  it('passes the OpenAgentLink override before the Codex resume subcommand', async () => {
    const { preferences } = useProjectsStore.getState()
    useProjectsStore.setState({
      preferences: {
        ...preferences,
        enabledFeatures: { ...preferences.enabledFeatures, openAgentLink: true },
      },
    })
    const override = 'mcp_servers.openagentlink={command="node.exe"}'
    vi.mocked(openAgentLinkTerminalSetup).mockResolvedValueOnce(['-c', override])

    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'codex',
      cwd: 'C:\\repo',
      sessionId: 'session-1',
    })

    expect(vi.mocked(openAgentLinkTerminalSetup)).toHaveBeenCalledWith('codex', 'C:\\repo', true)
    expect(vi.mocked(restartPty).mock.calls[0][0].extraArgs).toEqual([
      '-c',
      override,
      'resume',
      'session-1',
    ])
  })
})

describe('relaunchAgentPty for a project custom agent', () => {
  const uuid = '11111111-1111-4111-8111-111111111111'
  const customLaunch = { agentId: 'a1' }
  const launched = () => vi.mocked(restartPty).mock.calls[0][0]

  it('honors the typed session until the tab has a conversation', async () => {
    const launch = await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'claude',
      cwd: 'C:\\repo',
      extraArgs: ['--resume', uuid, '--model', 'opus'],
      customLaunch,
    })

    expect(launch.sessionId).toBe(uuid)
    expect(launched().command).toBe('claude')
    expect(launched().extraArgs?.slice(0, 4)).toEqual(['--resume', uuid, '--model', 'opus'])
    expect(launched().extraArgs).toContain('--settings')
    expect(hasOrchestratorTools('pty-1')).toBe(true)
  })

  it('follows the tab conversation afterwards', async () => {
    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'claude',
      cwd: 'C:\\repo',
      extraArgs: ['--continue', '--fork-session', '--model', 'opus'],
      sessionId: 'session-1',
      customLaunch,
    })

    const args = launched().extraArgs ?? []
    expect(args.slice(0, 2)).toEqual(['--resume', 'session-1'])
    expect(args.slice(-2)).toEqual(['--model', 'opus'])
    expect(args).not.toContain('--continue')
    expect(args).not.toContain('--fork-session')
  })

  it('runs a plain command as typed instead of the shell from Preferences', async () => {
    const { preferences } = useProjectsStore.getState()
    useProjectsStore.setState({ preferences: { ...preferences, shellPath: 'C:\\pwsh.exe' } })

    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'shell',
      cwd: 'C:\\repo',
      extraArgs: ['agents', '--cwd', '.'],
      runAsAdmin: true,
      customLaunch: { agentId: 'a1', command: 'claude' },
    })
    useProjectsStore.setState({ preferences })

    expect(findCliLauncher).toHaveBeenCalledWith('claude')
    expect(launched()).toMatchObject({
      command: 'claude',
      launcherOverride: 'C:\\bin\\claude.cmd',
      extraArgs: ['agents', '--cwd', '.'],
      runAsAdmin: false,
    })
  })

  it('runs the CLI at the path the user typed', async () => {
    vi.mocked(findCliLauncher).mockResolvedValueOnce('D:\\tools\\codex.cmd')
    await relaunchAgentPty({
      ptyId: 'pty-1',
      agent: 'codex',
      customLaunch: { agentId: 'a1', launcherPath: 'D:\\tools\\codex' },
    })

    expect(findCliLauncher).toHaveBeenCalledWith('D:\\tools\\codex')
    expect(launched()).toMatchObject({
      command: 'codex',
      launcherOverride: 'D:\\tools\\codex.cmd',
    })
  })
})
