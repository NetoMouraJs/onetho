import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  BRAND_AUTHOR,
  BRAND_IDENTIFIER,
  BRAND_NAME,
  BRAND_REPOSITORY_URL,
  UPSTREAM_REPOSITORY_URL,
} from './lib/brand'

const source = readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8')
const config = JSON.parse(source)

// An upstream merge once replaced these values, and Onetho offered to install Alethe.
describe('Tauri configuration of the fork', () => {
  it('looks for updates only in the releases of the fork', () => {
    expect(config.plugins.updater.endpoints).toEqual([
      `${BRAND_REPOSITORY_URL}/releases/latest/download/latest.json`,
    ])
    expect(source).not.toContain(UPSTREAM_REPOSITORY_URL)
  })

  it('carries the name and author of the fork', () => {
    expect(config.productName).toBe(BRAND_NAME)
    expect(config.identifier).toBe(BRAND_IDENTIFIER)
    for (const window of config.app.windows) expect(window.title).toBe(BRAND_NAME)
    expect(config.bundle.publisher).toBe(BRAND_AUTHOR)
    expect(config.bundle.longDescription.startsWith(BRAND_NAME)).toBe(true)
  })
})
