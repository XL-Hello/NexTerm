import { describe, expect, it } from 'vitest'
import {
  canPasteIntoTarget,
  formatBytes,
  getParentPath,
  getTargetKey,
  isQuickEditableEntry,
  MAX_QUICK_EDIT_BYTES,
  splitBreadcrumbs
} from '../src/renderer/src/components/fileBrowserUtils'

describe('fileBrowserUtils', () => {
  it('identifies small text/config files for quick editing and rejects dirs or >1MB files', () => {
    expect(isQuickEditableEntry({ name: 'config.yaml', isDir: false, size: 512 })).toBe(true)
    expect(isQuickEditableEntry({ name: 'nginx.conf', isDir: false, size: 1024 })).toBe(true)
    expect(isQuickEditableEntry({ name: 'deploy.sh', isDir: false, size: 200 })).toBe(true)
    expect(isQuickEditableEntry({ name: '.env', isDir: false, size: 120 })).toBe(true)

    expect(isQuickEditableEntry({ name: 'models', isDir: true, size: 0 })).toBe(false)
    expect(isQuickEditableEntry({ name: 'weights.onnx', isDir: false, size: 5000 })).toBe(false)
    expect(
      isQuickEditableEntry({ name: 'huge.log', isDir: false, size: MAX_QUICK_EDIT_BYTES + 1 })
    ).toBe(false)
  })

  it('enforces same-device clipboard paste restriction', () => {
    const sshA = getTargetKey({ kind: 'ssh', serverId: 'srv-1' })
    const sshB = getTargetKey({ kind: 'ssh', serverId: 'srv-2' })
    const adbA = getTargetKey({ kind: 'adb', serial: 'PIXEL123' })

    expect(canPasteIntoTarget(sshA, sshA)).toBe(true)
    expect(canPasteIntoTarget(sshA, sshB)).toBe(false)
    expect(canPasteIntoTarget(sshA, adbA)).toBe(false)
    expect(canPasteIntoTarget(null, sshA)).toBe(false)
  })

  it('computes breadcrumbs, parent paths, and human-readable byte sizes', () => {
    expect(getParentPath('/home/nvidia/workspace')).toBe('/home/nvidia')
    expect(getParentPath('/home')).toBe('/')
    expect(getParentPath('/')).toBe('/')

    expect(splitBreadcrumbs('/sdcard/Download')).toEqual([
      { label: '/', path: '/' },
      { label: 'sdcard', path: '/sdcard' },
      { label: 'Download', path: '/sdcard/Download' }
    ])

    expect(formatBytes(0, true)).toBe('—')
    expect(formatBytes(512, false)).toBe('512 B')
    expect(formatBytes(2048, false)).toBe('2.0 KB')
  })
})
