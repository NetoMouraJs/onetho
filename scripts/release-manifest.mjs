import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const repository = 'NetoMouraJs/onetho'
const generic = 'windows-x86_64'
const nsis = 'windows-x86_64-nsis'

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Missing minisign data')
  }
  const normalized = value.trim()
  const decoded = Buffer.from(normalized, 'base64')
  if (decoded.toString('base64') !== normalized) {
    throw new Error('Invalid minisign base64')
  }
  return decoded
}

function keyId(value, packetLength) {
  const lines = decodeBase64(value).toString('utf8').split(/\r?\n/)
  const packet = decodeBase64(lines[1])
  if (!lines[0].startsWith('untrusted comment: ') || packet.length !== packetLength) {
    throw new Error('Invalid minisign packet')
  }
  return packet.subarray(2, 10)
}

function validateInstaller(platform, installer, tag, publicKeyId) {
  if (!installer?.signature) {
    throw new Error(`${platform} is unsigned`)
  }
  if (!keyId(installer.signature, 74).equals(publicKeyId)) {
    throw new Error(`${platform} signature key id differs from the updater public key`)
  }
  const prefix = `https://github.com/${repository}/releases/download/${tag}/`
  const url = installer.url
  if (typeof url !== 'string' || !url.startsWith(prefix)) {
    throw new Error(`${platform} URL must be in ${repository} at tag ${tag}`)
  }
  const filename = url.slice(prefix.length)
  if (!/^[\w.-]+\.exe$/.test(filename)) {
    throw new Error(`${platform} URL must point to an NSIS .exe installer`)
  }
}

export function verifyManifest(manifest, config, tag, notes) {
  if (manifest.version !== config.version) {
    throw new Error('Manifest version differs from tauri.conf.json')
  }
  if (manifest.notes !== notes) {
    throw new Error('Manifest notes differ from the release notes')
  }
  const platforms = manifest.platforms ?? {}
  for (const required of [generic, nsis]) {
    if (!platforms[required]) {
      throw new Error(`Missing platform: ${required}`)
    }
  }
  const publicKeyId = keyId(config.plugins.updater.pubkey, 42)
  for (const [platform, installer] of Object.entries(platforms)) {
    if (platform !== generic && platform !== nsis) {
      throw new Error(`Unexpected platform: ${platform}`)
    }
    validateInstaller(platform, installer, tag, publicKeyId)
  }
  if (
    platforms[generic].url !== platforms[nsis].url ||
    platforms[generic].signature !== platforms[nsis].signature
  ) {
    throw new Error('windows-x86_64 must point to the NSIS installer and its signature')
  }
}

export function rewriteManifest(manifest, config, tag, notes) {
  const installer = manifest.platforms?.[nsis]
  if (!installer) {
    throw new Error(`Missing platform: ${nsis}`)
  }
  const updated = {
    ...manifest,
    notes,
    platforms: { ...manifest.platforms, [generic]: installer },
  }
  verifyManifest(updated, config, tag, notes)
  return updated
}

function main() {
  const [command, manifestPath, tag, notesPath] = process.argv.slice(2)
  if (!['rewrite', 'verify'].includes(command) || !manifestPath || !tag || !notesPath) {
    throw new Error(
      'Usage: node scripts/release-manifest.mjs <rewrite|verify> <manifest> <tag> <notes>',
    )
  }
  const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const notes = readFileSync(notesPath, 'utf8')
  if (command === 'rewrite') {
    const updated = rewriteManifest(manifest, config, tag, notes)
    writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + '\n')
  } else {
    verifyManifest(manifest, config, tag, notes)
  }
  console.log(`Updater manifest ${command} OK for ${tag}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
