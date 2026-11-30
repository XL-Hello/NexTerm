import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import type { BuiltinEnvInfo } from '@shared/types'

export interface BuiltinEnvServiceOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  fileExists?: (filePath: string) => boolean
  wslLister?: () => Promise<string[]>
}

type DiscoveredEnv = Omit<BuiltinEnvInfo, 'visibleInTerminal'>

/**
 * Parse the raw stdout buffer from `wsl.exe -l -q`.
 * Windows `wsl.exe` typically emits UTF-16LE (often with NUL bytes / BOM),
 * while mocked or newer environments may emit UTF-8.
 */
export function parseWslDistroOutput(buf: Buffer): string[] {
  if (!buf || buf.length === 0) {
    return []
  }

  const hasUtf16LeBom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
  const hasNullByte = buf.includes(0x00)
  const text = hasUtf16LeBom || hasNullByte ? buf.toString('utf16le') : buf.toString('utf8')

  const seen = new Set<string>()
  const distros: string[] = []
  for (const rawLine of text.replace(/\uFEFF/g, '').replace(/\0/g, '').split(/\r?\n/)) {
    const name = rawLine.trim()
    if (!name || seen.has(name)) {
      continue
    }
    seen.add(name)
    distros.push(name)
  }
  return distros
}

function defaultFileExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath)
  } catch {
    return false
  }
}

function defaultWslLister(): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        'wsl.exe',
        ['-l', '-q'],
        { encoding: 'buffer', timeout: 1500, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([])
            return
          }
          const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
          resolve(parseWslDistroOutput(buf))
        }
      )
    } catch {
      resolve([])
    }
  })
}

export class BuiltinEnvService {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly fileExists: (filePath: string) => boolean
  private readonly wslLister: () => Promise<string[]>

  constructor(options: BuiltinEnvServiceOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.fileExists = options.fileExists ?? defaultFileExists
    this.wslLister = options.wslLister ?? defaultWslLister
  }

  private discoverLocalShells(): DiscoveredEnv[] {
    if (this.platform !== 'win32') {
      return []
    }

    const shells: DiscoveredEnv[] = [
      {
        id: 'builtin:powershell',
        name: 'PowerShell',
        kind: 'local',
        executable: 'powershell.exe'
      }
    ]

    const pwshCandidates = [
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe'
    ]
    const pwshPath = pwshCandidates.find((candidate) => this.fileExists(candidate))
    if (pwshPath) {
      shells.push({
        id: 'builtin:pwsh',
        name: 'PowerShell 7',
        kind: 'local',
        executable: pwshPath
      })
    }

    shells.push({
      id: 'builtin:cmd',
      name: 'Command Prompt (CMD)',
      kind: 'local',
      executable: 'cmd.exe'
    })

    const gitBashCandidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
    ]
    const localAppData = this.env.LOCALAPPDATA?.trim()
    if (localAppData) {
      gitBashCandidates.push(path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'))
    }
    const gitBashPath = gitBashCandidates.find((candidate) => this.fileExists(candidate))
    if (gitBashPath) {
      shells.push({
        id: 'builtin:git-bash',
        name: 'Git Bash',
        kind: 'local',
        executable: gitBashPath
      })
    }

    return shells
  }

  private async discoverWslDistros(): Promise<DiscoveredEnv[]> {
    if (this.platform !== 'win32') {
      return []
    }

    try {
      const distros = await this.wslLister()
      if (!Array.isArray(distros)) {
        return []
      }
      const envs: DiscoveredEnv[] = []
      const seen = new Set<string>()
      for (const rawName of distros) {
        const distro = typeof rawName === 'string' ? rawName.trim() : ''
        if (!distro || seen.has(distro)) {
          continue
        }
        seen.add(distro)
        envs.push({
          id: `builtin:wsl:${distro}`,
          name: `WSL · ${distro}`,
          kind: 'wsl',
          executable: `wsl.exe -d ${distro}`
        })
      }
      return envs
    } catch {
      return []
    }
  }

  async discover(visibilityMap?: Record<string, boolean>): Promise<BuiltinEnvInfo[]> {
    const localShells = this.discoverLocalShells()
    const wslDistros = await this.discoverWslDistros()
    const all = [...localShells, ...wslDistros]
    return all.map((env) => ({
      ...env,
      visibleInTerminal: visibilityMap?.[env.id] ?? true
    }))
  }
}
