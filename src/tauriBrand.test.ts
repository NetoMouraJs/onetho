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

/** The id minisign gives a key, read from its bytes and not from the comment beside them. */
function keyId(pubkey: string): string {
  const [, key] = atob(pubkey).trim().split('\n')
  const id = Array.from(atob(key).slice(2, 10), (char) => char.charCodeAt(0))
  return id
    .reverse()
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

// An upstream merge once replaced these values, and Onetho offered to install Alethe.
describe('Tauri configuration of the fork', () => {
  it('looks for updates only in the releases of the fork', () => {
    expect(config.plugins.updater.endpoints).toEqual([
      `${BRAND_REPOSITORY_URL}/releases/latest/download/latest.json`,
    ])
    expect(source).not.toContain(UPSTREAM_REPOSITORY_URL)
  })

  // Installed builds only accept updates signed with this key. Changing it strands all of them.
  it('accepts only updates signed with the key of the fork', () => {
    expect(keyId(config.plugins.updater.pubkey)).toBe('3fed1b55672884ef')
  })

  it('carries the name and author of the fork', () => {
    expect(config.productName).toBe(BRAND_NAME)
    expect(config.identifier).toBe(BRAND_IDENTIFIER)
    for (const window of config.app.windows) expect(window.title).toBe(BRAND_NAME)
    expect(config.bundle.publisher).toBe(BRAND_AUTHOR)
    expect(config.bundle.longDescription.startsWith(BRAND_NAME)).toBe(true)
  })
})
