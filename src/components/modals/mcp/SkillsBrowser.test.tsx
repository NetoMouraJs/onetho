import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { BundledSkill } from '../../../lib/tauri'
import { SkillsBrowser } from './SkillsBrowser'

const offered: BundledSkill = {
  name: 'onetho',
  description: '',
  version: 1,
  repository: '',
  body: 'Body',
  retired: false,
  accountOnly: true,
  agents: [{ agent: 'claude', state: 'available', path: null, error: null }],
}
const summary = {
  name: 'alethe',
  agent: 'claude',
  path: 'C:/skills/alethe',
  resolvedPath: 'C:/skills/alethe',
  description: '',
  linked: false,
  shared: false,
  bundled: false,
  fromAlethe: true,
  entryCount: 1,
}

vi.mock('../../../lib/skillsScan', () => ({
  scanSkills: vi.fn(async () => [
    { agent: 'claude', root: 'C:/skills', exists: true, skills: [summary] },
  ]),
}))
vi.mock('../../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tauri')>()),
  skillsCatalog: vi.fn(async () => [
    {
      ...offered,
      name: 'alethe',
      retired: true,
      accountOnly: false,
      agents: [{ agent: 'claude', state: 'installed', path: 'C:/skills/alethe', error: null }],
    },
    offered,
  ]),
  skillsDetail: vi.fn(async () => null),
}))

describe('SkillsBrowser', () => {
  it('lists a retired skill as installed only, with a way to remove it', async () => {
    render(<SkillsBrowser dark />)

    // One row in the installed list; the offers hold the Onetho skill alone.
    expect(await screen.findAllByRole('button', { name: /^alethe/ })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /^onetho/ })).toHaveLength(1)
    expect(screen.getByText(/no longer offers this skill/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Remove' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /^(Install|Update)$/ })).toBeNull()
  })
})
