import { describe, expect, it } from 'vitest'

import {
  buildAgentLaunch,
  buildCustomAgentLaunch,
  hasSessionArgs,
  stripSessionArgs,
} from './sessionLaunch'

describe('buildAgentLaunch', () => {
  it('new Claude panes receive distinct deterministic session ids', () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const first = buildAgentLaunch(
      'claude',
      ['--dangerously-skip-permissions'],
      undefined,
      () => ids[0],
    )
    const second = buildAgentLaunch(
      'claude',
      ['--dangerously-skip-permissions'],
      undefined,
      () => ids[1],
    )

    expect(first.sessionId).not.toBe(second.sessionId)
    expect(first.args).toEqual(['--session-id', ids[0], '--dangerously-skip-permissions'])
    expect(second.args).toEqual(['--session-id', ids[1], '--dangerously-skip-permissions'])
  })

  it('Claude resumes only the session assigned to its pane', () => {
    const launch = buildAgentLaunch(
      'claude',
      ['--continue', '--resume', 'stale', '--session-id', 'stale-too', '--model', 'sonnet'],
      'pane-session',
    )

    expect(launch.args).toEqual(['--resume', 'pane-session', '--model', 'sonnet'])
    expect(launch.createdSession).toBe(false)
  })

  it('Codex without a known id starts a new chat instead of resuming last', () => {
    const launch = buildAgentLaunch('codex', ['resume', '--last', '--search'])
    expect(launch.args).toEqual(['--search'])
  })

  it('Codex and OpenCode use their pane-specific resume syntax', () => {
    expect(buildAgentLaunch('codex', ['resume', 'old', '--search'], 'codex-pane').args).toEqual([
      'resume',
      'codex-pane',
      '--search',
    ])
    expect(
      buildAgentLaunch('opencode', ['--continue', '--session', 'old', '--model', 'x'], 'open-pane')
        .args,
    ).toEqual(['--session', 'open-pane', '--model', 'x'])
  })

  it('Cursor resumes the chat its pane owns and drops every stale resume flag', () => {
    expect(
      buildAgentLaunch(
        'cursor',
        ['--continue', '--resume', 'old', '--resume=older', '--force'],
        'cursor-chat',
      ).args,
    ).toEqual(['--resume', 'cursor-chat', '--force'])
  })

  it('Cursor without a chat id starts fresh instead of continuing the last one', () => {
    const launch = buildAgentLaunch('cursor', ['--continue', '--force'])
    expect(launch.args).toEqual(['--force'])
    expect(launch.sessionId).toBeUndefined()
  })

  it('Antigravity keeps agy flags and uses its pane-specific conversation', () => {
    expect(
      buildAgentLaunch(
        'antigravity',
        ['--continue', '--conversation', 'old', '--dangerously-skip-permissions'],
        'agy-pane',
      ).args,
    ).toEqual(['--conversation', 'agy-pane', '--dangerously-skip-permissions'])
  })

  it('Grok Build resumes by --resume when a pane session id is known', () => {
    expect(
      buildAgentLaunch('grok', ['--continue', '--resume', 'old', '--yolo'], 'grok-pane').args,
    ).toEqual(['--resume', 'grok-pane', '--yolo'])
  })

  it('Grok Build without a session id starts fresh instead of continuing last', () => {
    const launch = buildAgentLaunch('grok', ['--continue', '--yolo'])
    expect(launch.args).toEqual(['--yolo'])
    expect(launch.sessionId).toBeUndefined()
  })

  it('Codewhale uses the resume subcommand like Codex', () => {
    expect(
      buildAgentLaunch('codewhale', ['resume', 'old', '--model', 'auto'], 'whale-pane').args,
    ).toEqual(['resume', 'whale-pane', '--model', 'auto'])
  })

  it('Codewhale without a session id drops stale resume/continue flags', () => {
    const launch = buildAgentLaunch('codewhale', ['--continue', '--resume', 'stale'])
    expect(launch.args).toEqual([])
    expect(launch.sessionId).toBeUndefined()
  })
})

describe('stripSessionArgs', () => {
  const uuid = '11111111-1111-4111-8111-111111111111'

  it.each([
    ['claude', ['--resume', uuid, '--model', 'opus'], ['--model', 'opus']],
    ['claude', [`--resume=${uuid}`, '--fork-session', '--model', 'opus'], ['--model', 'opus']],
    ['claude', ['--resume', '--model', 'opus'], ['--model', 'opus']],
    ['claude', ['--model', 'opus', '-r'], ['--model', 'opus']],
    ['claude', ['--continue', 'fix the build'], ['fix the build']],
    ['claude', ['--from-pr', '12', '--model', 'opus'], ['--model', 'opus']],
    ['claude', ['--from-pr=12', '--model', 'opus'], ['--model', 'opus']],
    ['claude', ['--from-pr', '--model', 'opus'], ['--model', 'opus']],
    ['claude', ['--model', 'opus', '--teleport'], ['--model', 'opus']],
    ['claude', ['--teleport', 'session_1', '--verbose'], ['--verbose']],
    ['claude', ['--teleport=session_1'], []],
    ['cursor', ['--from-pr', '12'], ['--from-pr', '12']],
    ['codex', ['resume', uuid, '--full-auto'], ['--full-auto']],
    ['codex', ['--model', 'x', 'resume', '--last', 'go on'], ['--model', 'x', 'go on']],
    ['codex', ['fork', '--all'], []],
    ['codex', ['resume', 'my-thread', 'go on'], ['go on']],
    ['cursor', ['--resume=abc', '--force'], ['--force']],
    ['opencode', ['--session', 'ses_1', '--model', 'm'], ['--model', 'm']],
    ['antigravity', ['--conversation', 'c1'], []],
    ['grok', ['-s', 'g1', '--yolo'], ['--yolo']],
    ['kimi', ['--continue'], ['--continue']],
    ['shell', ['--resume', 'x'], ['--resume', 'x']],
  ])('%s: %j becomes %j', (agent, args, expected) => {
    expect(stripSessionArgs(agent, args)).toEqual(expected)
    expect(hasSessionArgs(agent, args)).toBe(expected.length !== args.length)
  })
})

describe('buildCustomAgentLaunch', () => {
  const uuid = '11111111-1111-4111-8111-111111111111'
  const own = '22222222-2222-4222-8222-222222222222'
  const flags = ['--mcp-config', 'C:/mcp.json', '--settings', 'C:/hooks.json']
  const claude = (args: string[], sessionId?: string) =>
    buildCustomAgentLaunch('claude', args, sessionId, () => own, ['C:/mcp.json'], 'C:/hooks.json')

  it.each([[['--model', 'opus', '--resume', uuid]], [['-r', uuid]], [[`--resume=${uuid}`]]])(
    'opens the typed conversation %j untouched and reports its id',
    (args) => {
      expect(claude(args)).toEqual({
        args: [...args, ...flags],
        sessionId: uuid,
        createdSession: false,
      })
    },
  )

  it.each([
    [['--continue', '--model', 'opus']],
    [['--resume', uuid, '--fork-session']],
    [['--resume', '--model', 'opus']],
    [['--resume', 'some title']],
    [['--from-pr', '12']],
    [['--from-pr']],
    [['--teleport=session_1']],
  ])('passes %j as typed when the id is not known yet', (args) => {
    expect(claude(args)).toEqual({
      args: [...args, ...flags],
      sessionId: undefined,
      createdSession: false,
    })
  })

  it('starts a conversation of its own when the command names none', () => {
    expect(claude(['--model', 'opus'])).toEqual({
      args: ['--session-id', own, ...flags, '--model', 'opus'],
      sessionId: own,
      createdSession: true,
    })
  })

  it.each([
    [['--continue', '--model', 'opus']],
    [['--resume', uuid, '--fork-session', '--model', 'opus']],
    [[`--resume=${uuid}`, '--model', 'opus']],
    [['--resume', '--model', 'opus']],
    [['--from-pr', '12', '--model', 'opus']],
    [['--teleport', '--model', 'opus']],
  ])('follows the tab conversation and drops the session in %j', (args) => {
    expect(claude(args, own)).toEqual({
      args: ['--resume', own, ...flags, '--model', 'opus'],
      sessionId: own,
      createdSession: false,
    })
  })

  it('keeps the Codex subcommand first, then follows the tab', () => {
    // The id stays out of the launch: only the watcher reports a Codex session.
    expect(buildCustomAgentLaunch('codex', ['resume', uuid])).toEqual({
      args: ['resume', uuid],
      sessionId: undefined,
      createdSession: false,
    })
    expect(buildCustomAgentLaunch('codex', ['fork', uuid, '--full-auto'], own).args).toEqual([
      'resume',
      own,
      '--full-auto',
    ])
  })

  it('leaves the launch of a built-in agent as it was', () => {
    expect(buildAgentLaunch('claude', ['--resume', '--model', 'opus'], own).args).toEqual([
      '--resume',
      own,
      'opus',
    ])
    expect(buildAgentLaunch('claude', ['--resume', uuid], undefined, () => own).args).toEqual([
      '--session-id',
      own,
    ])
    for (const args of [['--from-pr', '12'], ['--teleport=session_1']]) {
      expect(buildAgentLaunch('claude', args, own).args).toEqual(['--resume', own, ...args])
    }
  })
})
