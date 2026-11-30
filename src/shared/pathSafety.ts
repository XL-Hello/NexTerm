import type { ServerProfile, SyncDirection, SyncEndpoint, SyncEndpoints, SyncItem, SyncMode } from './types'

const HIGH_RISK_LINUX_PATHS = new Set([
  '/',
  '~',
  '/home',
  '/root',
  '/etc',
  '/usr',
  '/var',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/opt',
  '/run',
  '/srv',
  '/tmp'
])

const HIGH_RISK_WIN_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system volume information',
  '$recycle.bin'
])

export function normalizePathForCompare(rawPath: string, isWindows: boolean): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''

  if (isWindows) {
    let p = trimmed.replace(/\//g, '\\')
    // Collapse repeated backslashes except leading UNC \\
    if (p.startsWith('\\\\')) {
      p = '\\\\' + p.slice(2).replace(/\\+/g, '\\')
    } else {
      p = p.replace(/\\+/g, '\\')
    }
    // Remove trailing slash except drive root like C:\
    if (p.length > 3 && p.endsWith('\\')) {
      p = p.replace(/\\+$/, '')
    } else if (/^[a-zA-Z]:$/.test(p)) {
      p = `${p}\\`
    }
    return p.toLowerCase()
  }

  // POSIX / Linux
  let p = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (p.length > 1 && p.endsWith('/')) {
    p = p.replace(/\/+$/, '')
  }
  return p
}

export interface RiskCheckResult {
  blocked: boolean
  reason?: string
}

/**
 * Checks whether a target path is forbidden as a Mirror (完全同步) destination.
 * Per V1 spec:
 * - Windows: C:\, D:\, C:\Users\xxx, system directories (Windows, Program Files, ProgramData, Users)
 * - Linux: /, /home, /root, ~, and critical system roots
 */
export function checkHighRiskMirrorTarget(
  targetPath: string,
  isWindows: boolean
): RiskCheckResult {
  const raw = targetPath.trim()
  if (!raw) {
    return { blocked: true, reason: '目标路径不能为空' }
  }
  if (raw === '.' || raw === '..' || raw === './' || raw === '../') {
    return { blocked: true, reason: `高危相对路径「${raw}」禁止作为完全同步目标` }
  }

  if (isWindows) {
    const norm = normalizePathForCompare(raw, true)
    // Drive root: c:\ or d:\
    if (/^[a-z]:\\$/.test(norm)) {
      return {
        blocked: true,
        reason: `高危路径拦截：禁止将磁盘根目录「${raw}」作为完全同步目标`
      }
    }
    // Check C:\<systemDir> or C:\Users\<username>
    const match = norm.match(/^([a-z]:)\\(.+)$/)
    if (match) {
      const rest = match[2]
      const segments = rest.split('\\').filter(Boolean)
      if (segments.length === 1 && HIGH_RISK_WIN_DIRS.has(segments[0])) {
        return {
          blocked: true,
          reason: `高危路径拦截：禁止将系统目录「${raw}」作为完全同步目标`
        }
      }
      if (segments.length === 2 && segments[0] === 'users') {
        return {
          blocked: true,
          reason: `高危路径拦截：禁止将用户主目录「${raw}」作为完全同步目标`
        }
      }
      if (segments[0] === 'windows') {
        return {
          blocked: true,
          reason: `高危路径拦截：禁止将 Windows 系统目录「${raw}」作为完全同步目标`
        }
      }
    }
    return { blocked: false }
  }

  // Linux / remote
  const norm = normalizePathForCompare(raw, false)
  if (HIGH_RISK_LINUX_PATHS.has(norm) || norm === '~/' || norm === '$HOME') {
    return {
      blocked: true,
      reason: `高危路径拦截：禁止将远端高危目录「${raw}」作为完全同步目标`
    }
  }
  return { blocked: false }
}

export function validateSyncItemSafety(params: {
  direction: SyncDirection
  mode: SyncMode
  remotePath: string
  localPath: string
}): RiskCheckResult {
  if (!params.remotePath.trim() || !params.localPath.trim()) {
    return { blocked: true, reason: '远端路径与本地路径均不能为空' }
  }
  if (params.mode !== 'mirror') {
    return { blocked: false }
  }
  if (params.direction === 'remote-to-local') {
    return checkHighRiskMirrorTarget(params.localPath, true)
  }
  return checkHighRiskMirrorTarget(params.remotePath, false)
}

/**
 * Returns true if two destination paths are identical or one is a parent/child of the other.
 */
export function pathsConflict(pathA: string, pathB: string, isWindows: boolean): boolean {
  const a = normalizePathForCompare(pathA, isWindows)
  const b = normalizePathForCompare(pathB, isWindows)
  if (!a || !b) return false
  if (a === b) return true

  const sep = isWindows ? '\\' : '/'
  const aWithSep = a.endsWith(sep) ? a : `${a}${sep}`
  const bWithSep = b.endsWith(sep) ? b : `${b}${sep}`
  return b.startsWith(aWithSep) || a.startsWith(bWithSep)
}

export function getSyncEndpoints(item: Pick<SyncItem, 'endpoints' | 'serverId' | 'direction' | 'remotePath' | 'localPath'>): SyncEndpoints {
  if (item.endpoints) return item.endpoints
  const local: SyncEndpoint = { kind: 'local', path: item.localPath }
  const ssh: SyncEndpoint = { kind: 'ssh', path: item.remotePath, deviceId: item.serverId }
  return item.direction === 'remote-to-local' ? { source: ssh, target: local } : { source: local, target: ssh }
}

export function sameSyncDevice(a: SyncEndpoint, b: SyncEndpoint): boolean {
  return a.kind === 'local' ? b.kind === 'local' : b.kind === a.kind && a.deviceId === b.deviceId
}

export function syncUsesSsh(item: SyncItem, serverId: string): boolean {
  const { source, target } = getSyncEndpoints(item)
  return [source, target].some((end) => end.kind === 'ssh' && end.deviceId === serverId)
}

export function getDestinationInfo(item: Pick<SyncItem, 'endpoints' | 'direction' | 'remotePath' | 'localPath'>): {
  isWindows: boolean
  dstPath: string
  srcPath: string
} {
  if (item.endpoints) {
    return { isWindows: item.endpoints.target.kind === 'local', srcPath: item.endpoints.source.path, dstPath: item.endpoints.target.path }
  }
  if (item.direction === 'remote-to-local') {
    return { isWindows: true, srcPath: item.remotePath, dstPath: item.localPath }
  }
  return { isWindows: false, srcPath: item.localPath, dstPath: item.remotePath }
}

export function getServerDisplayName(server: Pick<ServerProfile, 'name' | 'username' | 'primaryHost'>): string {
  const trimmed = server.name?.trim()
  if (trimmed) return trimmed
  return `${server.username}@${server.primaryHost}`
}

export function getSyncItemDisplayName(item: Pick<SyncItem, 'name' | 'remotePath' | 'endpoints'>): string {
  const trimmed = item.name?.trim()
  if (trimmed) return trimmed
  const sourcePath = item.endpoints?.source.path ?? item.remotePath
  const cleaned = sourcePath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = cleaned.split('/').filter(Boolean)
  return parts[parts.length - 1] || sourcePath || '未命名同步项'
}
