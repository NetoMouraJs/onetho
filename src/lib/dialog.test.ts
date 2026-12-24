import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const plugin = vi.hoisted(() => ({ confirm: vi.fn(), open: vi.fn(), save: vi.fn() }))
vi.mock('@tauri-apps/plugin-dialog', () => plugin)

import { confirmAction } from './dialog'

const browserConfirm = vi.fn()

beforeEach(() => {
  plugin.confirm.mockReset()
  browserConfirm.mockReset()
  vi.stubGlobal('confirm', browserConfirm)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('confirmAction in the app', () => {
  beforeEach(() => vi.stubGlobal('__TAURI_INTERNALS__', {}))

  it.each([true, false])('gives the answer of the person: %s', async (answer) => {
    plugin.confirm.mockResolvedValue(answer)
    await expect(confirmAction('Delete?')).resolves.toBe(answer)
    expect(plugin.confirm).toHaveBeenCalledWith('Delete?', expect.anything())
  })

  it('answers no when the dialog cannot be shown', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    plugin.confirm.mockRejectedValue(new Error('not allowed by ACL'))
    await expect(confirmAction('Delete?')).resolves.toBe(false)
  })

  it('never uses window.confirm, which the plugin replaces with an async one', async () => {
    plugin.confirm.mockResolvedValue(false)
    browserConfirm.mockResolvedValue(true)
    await expect(confirmAction('Delete?')).resolves.toBe(false)
    expect(browserConfirm).not.toHaveBeenCalled()
  })
})

it('asks through the browser outside the app', async () => {
  browserConfirm.mockReturnValue(false)
  await expect(confirmAction('Delete?')).resolves.toBe(false)
  expect(plugin.confirm).not.toHaveBeenCalled()
})
