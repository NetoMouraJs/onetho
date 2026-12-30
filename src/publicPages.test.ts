import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { BRAND_REPOSITORY_URL, UPSTREAM_REPOSITORY_URL } from './lib/brand'

const read = (path: string) => readFileSync(resolve(path), 'utf8')

const READMES = ['README.md', 'README.pt-BR.md', 'README.zh-CN.md']
const CONTACT_PAGES = ['SECURITY.md', 'CODE_OF_CONDUCT.md']
const UPSTREAM_CONTACT = 'contact@kc1t.com'
const UPSTREAM_SPONSORS = 'github.com/sponsors/Kc1t'

// An upstream merge can bring these pages back without a conflict.
describe('public pages of the fork', () => {
  it.each(READMES)('%s offers the downloads of the fork and credits upstream', (path) => {
    const text = read(path)

    expect(text).toContain(`${BRAND_REPOSITORY_URL}/releases`)
    expect(text).toContain(`(${UPSTREAM_REPOSITORY_URL})`)
    expect(text).not.toContain(`${UPSTREAM_REPOSITORY_URL}/releases`)
    expect(text).not.toContain(`${UPSTREAM_REPOSITORY_URL}/issues`)
  })

  it.each(['README.md', 'CONTRIBUTING.md'])('%s clones the fork', (path) => {
    const text = read(path)

    expect(text).toContain(`git clone ${BRAND_REPOSITORY_URL}.git`)
    expect(text).not.toContain(`git clone ${UPSTREAM_REPOSITORY_URL}`)
  })

  it.each(CONTACT_PAGES)('%s does not send reports to upstream', (path) => {
    expect(read(path)).not.toContain(UPSTREAM_CONTACT)
  })

  it('has no component that opens the sponsor page of upstream', () => {
    const components = resolve('src/components')
    const offenders = readdirSync(components, { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.tsx?$/.test(path))
      .filter((path) => readFileSync(resolve(components, path), 'utf8').includes(UPSTREAM_SPONSORS))

    expect(offenders).toEqual([])
  })
})
