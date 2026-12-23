import { isWindows, normalizeCwd } from './platform'

export { normalizeCwd }

export function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean)
}

export function basename(path: string): string {
  const segments = pathSegments(path)
  return segments[segments.length - 1] ?? ''
}

export function sameCwd(a: string, b: string): boolean {
  return normalizeCwd(a) === normalizeCwd(b)
}

type LexicalCwd = { root: string; segments: string[] }

// A UNC path starts with exactly two separators; POSIX allows any number of leading slashes.
const WINDOWS_DRIVE = /^[a-z]:/i
const UNC_CWD = /^[\\/]{2}[^\\/]/

function isExplicitWindowsCwd(path: string): boolean {
  return WINDOWS_DRIVE.test(path) || (UNC_CWD.test(path) && path.slice(0, 2).includes('\\'))
}

// Purely lexical: `.` and `..` resolve without touching the filesystem, and `..` never climbs past a
// drive, a UNC share or the POSIX root. Windows compares case-insensitively; POSIX keeps case and
// treats a backslash as an ordinary character.
function lexicalCwd(path: string, forwardSlashUnc: boolean): LexicalCwd {
  if (!isExplicitWindowsCwd(path) && !(forwardSlashUnc && UNC_CWD.test(path))) {
    return {
      root: path.startsWith('/') ? '/' : '',
      segments: resolveDots(path.split('/')),
    }
  }
  const windows = normalizeCwd(path.replace(/\//g, '\\')).toLowerCase()
  if (WINDOWS_DRIVE.test(windows)) {
    return { root: windows.slice(0, 2), segments: resolveDots(windows.slice(2).split(/[\\/]/)) }
  }
  const [server = '', share = '', ...rest] = windows.split(/[\\/]+/).filter(Boolean)
  return { root: `\\\\${server}\\${share}`, segments: resolveDots(rest) }
}

function resolveDots(parts: string[]): string[] {
  return parts.reduce<string[]>((segments, part) => {
    if (part === '' || part === '.') return segments
    if (part === '..') return segments.slice(0, -1)
    return [...segments, part]
  }, [])
}

/** Whether `cwd` is `root` or lies under it, by lexical path comparison only. */
export function isCwdWithin(cwd: string, root: string): boolean {
  const directoryPath = cwd.trim()
  const rootPath = root.trim()
  if (!directoryPath || !rootPath) return false
  // A forward-slash UNC prefix is also valid POSIX syntax. Use the project's path style first.
  const forwardSlashUnc =
    isExplicitWindowsCwd(rootPath) ||
    (rootPath.startsWith('//') && (isExplicitWindowsCwd(directoryPath) || isWindows()))
  const directory = lexicalCwd(directoryPath, forwardSlashUnc)
  const parent = lexicalCwd(rootPath, forwardSlashUnc)
  if (directory.root !== parent.root) return false
  if (directory.segments.length < parent.segments.length) return false
  return parent.segments.every((segment, index) => directory.segments[index] === segment)
}
