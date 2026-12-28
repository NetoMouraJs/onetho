import { beforeEach, describe, expect, it, vi } from 'vitest'

import { installDownloadedRelease } from './tauri/releases'
import { checkForUpdate, installPendingUpdate, installRelease, updateErrorKey } from './updater'

const order = vi.hoisted(() => [] as string[])
const flush = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(async () => ({ version: '9.9.9', currentVersion: '1.0.0' })),
}))
vi.mock('./tauri/releases', () => ({
  downloadUpdate: vi.fn(async () => {
    order.push('download')
  }),
  downloadRelease: vi.fn(async (version: string) => {
    order.push(`download ${version}`)
  }),
  installDownloadedRelease: vi.fn(async () => {
    order.push('install')
  }),
}))
vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: vi.fn(async () => {
    order.push('relaunch')
  }),
}))
vi.mock('../stores/projectsStore', () => ({ flushProjectsState: flush }))

beforeEach(() => {
  order.length = 0
  flush.mockReset()
  flush.mockImplementation(async () => {
    order.push('flush')
  })
})

describe('installPendingUpdate', () => {
  it('saves the workspace before the installer takes the process down', async () => {
    await checkForUpdate()
    await installPendingUpdate()

    expect(order).toEqual(['download', 'flush', 'install', 'relaunch'])
  })

  it('still installs when the workspace cannot be saved', async () => {
    flush.mockRejectedValueOnce(new Error('disk full'))
    await checkForUpdate()
    await installPendingUpdate()

    expect(order).toEqual(['download', 'install', 'relaunch'])
  })

  it('reports an installer that did not start instead of relaunching', async () => {
    vi.mocked(installDownloadedRelease).mockRejectedValueOnce('installer_not_started')

    const error = await installPendingUpdate().catch(String)

    expect(order).toEqual(['download', 'flush'])
    expect(updateErrorKey(String(error))).toBe('update.installerNotStarted')
    expect(updateErrorKey('no_update_available')).toBe('update.error')
  })
})

describe('installRelease', () => {
  it('downloads the chosen version and installs it through the same teardown', async () => {
    await installRelease('1.7.8')

    expect(order).toEqual(['download 1.7.8', 'flush', 'install', 'relaunch'])
  })
})
