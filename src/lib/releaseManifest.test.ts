import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { rewriteManifest, verifyManifest } from '../../scripts/release-manifest.mjs'

const tag = 'v0.1.0-rc09'
const notes = '# Onetho\n\n- Example change.\n'
const id = Buffer.from('0102030405060708', 'hex')

function minisign(keyId: Buffer, packetLength: number) {
  const packet = Buffer.alloc(packetLength)
  packet.write('Ed')
  keyId.copy(packet, 2)
  return Buffer.from(
    `untrusted comment: fictional test data\n${packet.toString('base64')}\n`,
  ).toString('base64')
}

const config = {
  version: '0.1.0-rc09',
  plugins: { updater: { pubkey: minisign(id, 42) } },
}

function fixture() {
  const nsis = {
    url: `https://github.com/NetoMouraJs/onetho/releases/download/${tag}/Onetho_0.1.0-rc09_x64-setup.exe`,
    signature: minisign(id, 74),
  }
  return {
    version: config.version,
    notes,
    platforms: {
      'windows-x86_64': { ...nsis },
      'windows-x86_64-nsis': { ...nsis },
    } as Record<string, { url: string; signature: string }>,
  }
}

describe('Onetho updater manifest', () => {
  it('rewrites notes and the generic Windows target to NSIS, then verifies', () => {
    const manifest = fixture()
    manifest.notes = 'Generic placeholder'
    manifest.platforms['windows-x86_64'].url = 'https://example.com/previous.msi'
    const rewritten = rewriteManifest(manifest, config, tag, notes)
    expect(rewritten.notes).toBe(notes)
    expect(rewritten.platforms['windows-x86_64']).toEqual(
      rewritten.platforms['windows-x86_64-nsis'],
    )
    expect(() => verifyManifest(rewritten, config, tag, notes)).not.toThrow()
    expect(manifest.notes).toBe('Generic placeholder')
  })

  it('rejects a signature from a different key', () => {
    const manifest = fixture()
    manifest.platforms['windows-x86_64-nsis'].signature = minisign(Buffer.alloc(8, 255), 74)
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('key id')
  })

  it('rejects an unsigned platform', () => {
    const manifest = fixture()
    manifest.platforms['windows-x86_64'].signature = ''
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('unsigned')
  })

  it.each([
    [
      'another repository',
      'https://github.com/other/onetho/releases/download/v0.1.0-rc09/setup.exe',
    ],
    [
      'another tag',
      'https://github.com/NetoMouraJs/onetho/releases/download/v0.1.0-rc08/setup.exe',
    ],
    [
      'a non-NSIS URL',
      'https://github.com/NetoMouraJs/onetho/releases/download/v0.1.0-rc09/setup.msi',
    ],
  ])('rejects %s', (_, url) => {
    const manifest = fixture()
    manifest.platforms['windows-x86_64-nsis'].url = url
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('URL')
  })

  it('rejects the wrong version', () => {
    const manifest = fixture()
    manifest.version = '0.1.0-rc08'
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('version')
  })

  it.each(['windows-x86_64-msi', 'linux-x86_64'])('rejects extra platform %s', (platform) => {
    const manifest = fixture()
    manifest.platforms[platform] = manifest.platforms['windows-x86_64-nsis']
    expect(() => rewriteManifest(manifest, config, tag, notes)).toThrow('Unexpected platform')
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('Unexpected platform')
  })

  it('rejects a missing NSIS installer', () => {
    const manifest = fixture()
    delete manifest.platforms['windows-x86_64-nsis']
    expect(() => rewriteManifest(manifest, config, tag, notes)).toThrow('Missing platform')
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('Missing platform')
  })

  it('rejects a missing generic installer or different notes on verification', () => {
    const manifest = fixture()
    expect(() => verifyManifest(manifest, config, tag, 'Different notes')).toThrow('notes')
    delete manifest.platforms['windows-x86_64']
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('Missing platform')
  })

  it('rejects a different generic installer even if it is signed with the same key', () => {
    const manifest = fixture()
    manifest.platforms['windows-x86_64'].url = manifest.platforms['windows-x86_64'].url.replace(
      '-setup.exe',
      '-other.exe',
    )
    expect(() => verifyManifest(manifest, config, tag, notes)).toThrow('must point to the NSIS')
  })
})
