import type { FileBrowserEntry, FileBrowserTarget } from '@shared/types'

export const MAX_FILE_BROWSER_PANES = 3
export const MAX_QUICK_EDIT_BYTES = 1024 * 1024

const EDITABLE_EXTENSIONS = new Set([
  'conf',
  'cfg',
  'json',
  'yaml',
  'yml',
  'sh',
  'bash',
  'zsh',
  'txt',
  'md',
  'ini',
  'toml',
  'env',
  'py',
  'js',
  'ts',
  'tsx',
  'jsx',
  'css',
  'html',
  'xml',
  'log',
  'prop',
  'properties',
  'service',
  'sql',
  'csv'
])

export function getTargetKey(target: FileBrowserTarget): string {
  return target.kind === 'ssh' ? `ssh:${target.serverId}` : `adb:${target.serial}`
}

export function isQuickEditableEntry(entry: Pick<FileBrowserEntry, 'name' | 'isDir' | 'size'>): boolean {
  if (entry.isDir || entry.size > MAX_QUICK_EDIT_BYTES) {
    return false
  }
  const lower = entry.name.toLowerCase()
  if (lower.startsWith('.') && !lower.includes('.', 1)) {
    return true
  }
  const dotIdx = lower.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === lower.length - 1) {
    return false
  }
  return EDITABLE_EXTENSIONS.has(lower.slice(dotIdx + 1))
}

export function formatBytes(bytes: number, isDir = false): string {
  if (isDir) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatMtime(mtimeMs: number): string {
  if (!mtimeMs || mtimeMs <= 0) return '—'
  const d = new Date(mtimeMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function getParentPath(path: string): string {
  const norm = path.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  if (norm === '/') return '/'
  const idx = norm.lastIndexOf('/')
  if (idx <= 0) return '/'
  return norm.slice(0, idx)
}

export function splitBreadcrumbs(path: string): Array<{ label: string; path: string }> {
  const norm = path.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
  const parts = norm.split('/').filter(Boolean)
  const out: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += '/' + part
    out.push({ label: part, path: acc })
  }
  return out
}

export function canPasteIntoTarget(
  clipboardTargetKey: string | null | undefined,
  currentTargetKey: string | null | undefined
): boolean {
  return Boolean(clipboardTargetKey && currentTargetKey && clipboardTargetKey === currentTargetKey)
}
