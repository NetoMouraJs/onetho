import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type BundledSkill,
  skillsCatalog,
  skillsInstallBundled,
  skillsRemoveBundled,
} from '../../lib/tauri'
import { OfficialSkillsForProject } from './index'

vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  skillsCatalog: vi.fn(),
  skillsInstallBundled: vi.fn(),
  skillsRemoveBundled: vi.fn(),
}))

const skill = (patch: Partial<BundledSkill>): BundledSkill => ({
  name: 'onetho',
  description: '',
  version: 1,
  repository: '',
  body: '',
  retired: false,
  accountOnly: true,
  agents: [{ agent: 'claude', state: 'available', path: null, error: null }],
  ...patch,
})

const retired = skill({
  name: 'alethe',
  retired: true,
  accountOnly: false,
  agents: [{ agent: 'claude', state: 'installed', path: 'C:/one/alethe', error: null }],
})

beforeEach(() => {
  vi.mocked(skillsCatalog).mockReset()
  vi.mocked(skillsInstallBundled).mockReset().mockResolvedValue([])
  vi.mocked(skillsRemoveBundled).mockReset().mockResolvedValue([])
})

describe('OfficialSkillsForProject', () => {
  it('offers the Onetho skill and says that it installs for the account', async () => {
    vi.mocked(skillsCatalog).mockResolvedValue([skill({})])
    render(<OfficialSkillsForProject projectPath="C:/one" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    expect(screen.getByText(/adds nothing to the repository/)).toBeTruthy()
    await waitFor(() =>
      expect(skillsInstallBundled).toHaveBeenCalledWith('onetho', ['claude'], 'C:/one'),
    )
  })

  it('lets a retired skill be removed, never installed', async () => {
    vi.mocked(skillsCatalog).mockResolvedValue([retired])
    render(<OfficialSkillsForProject projectPath="C:/one" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))

    expect(screen.getByText(/no longer offers this skill/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Install|Update/ })).toBeNull()
    await waitFor(() =>
      expect(skillsRemoveBundled).toHaveBeenCalledWith('alethe', ['claude'], 'C:/one'),
    )
  })
})
