import type { TerminalSourceKind } from './types'

export function adbTargetId(serial: string): string {
  return `adb:${serial}`
}

/**
 * Resolves the source kind of a terminal tab from its serverId.
 */
export function resolveTerminalSourceKind(serverId: string): TerminalSourceKind {
  if (serverId.startsWith('adb:')) return 'adb'
  if (serverId.startsWith('builtin:wsl:')) return 'wsl'
  if (serverId.startsWith('builtin:')) return 'local'
  return 'ssh'
}

/**
 * Extracts the latest working directory reported by a shell via standard OSC sequences:
 * - OSC 7: `ESC ] 7 ; file://hostname/path (BEL | ESC \)`
 * - Windows Terminal OSC 9;9: `ESC ] 9 ; 9 ; path (BEL | ESC \)`
 *
 * Returns the last reported directory found in `chunk`, or `null` if none.
 */
export function extractCwdFromTerminalOutput(chunk: string): string | null {
  if (!chunk || !chunk.includes('\x1b]')) return null

  let latestPath: string | null = null

  // Match both OSC 7 (file://...) and OSC 9;9;path in order of appearance
  const oscRegex = /\x1b\](?:7;file:\/\/[^/\x07\x1b]*([^\x07\x1b]+)|9;9;([^\x07\x1b]+))(?:\x07|\x1b\\)/g
  let match: RegExpExecArray | null
  while ((match = oscRegex.exec(chunk)) !== null) {
    if (match[1]) {
      let decoded = match[1]
      try {
        decoded = decodeURIComponent(decoded)
      } catch {
        // Keep raw if malformed percent-encoding
      }
      // Windows file URI form: /C:/Users/foo -> C:\Users\foo
      if (/^\/[a-zA-Z]:\//.test(decoded)) {
        decoded = decoded.slice(1).replace(/\//g, '\\')
      }
      const trimmed = decoded.trim()
      if (trimmed) latestPath = trimmed
    } else if (match[2]) {
      const trimmed = match[2].trim()
      if (trimmed) latestPath = trimmed
    }
  }

  return latestPath
}

/**
 * Returns the line ending character to submit a command line in the target terminal:
 * - PowerShell / PowerShell 7 / CMD -> '\r'
 * - WSL / Git Bash / SSH -> '\n'
 */
export function getLineEndingForTerminal(
  sourceKind: TerminalSourceKind,
  serverId: string
): '\r' | '\n' {
  if (sourceKind === 'adb') return '\r'
  if (
    sourceKind === 'local' &&
    (serverId === 'builtin:powershell' ||
      serverId === 'builtin:pwsh' ||
      serverId === 'builtin:cmd')
  ) {
    return '\r'
  }
  return '\n'
}
