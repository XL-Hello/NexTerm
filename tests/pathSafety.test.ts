import { describe, expect, it } from 'vitest'
import {
  checkHighRiskMirrorTarget,
  pathsConflict,
  validateSyncItemSafety
} from '@shared/pathSafety'

describe('pathSafety', () => {
  describe('checkHighRiskMirrorTarget (Windows)', () => {
    it('blocks drive roots, user dirs, system dirs, and relative paths', () => {
      const blockedCases = [
        'C:\\',
        'D:\\',
        'C:/',
        'C:',
        'C:\\Users',
        'C:\\Users\\alice',
        'c:/users/bob/',
        'C:\\Windows',
        'C:\\Windows\\System32',
        'C:\\Program Files',
        'C:\\Program Files (x86)',
        'C:\\ProgramData',
        '.',
        '..',
        ''
      ]
      for (const p of blockedCases) {
        const res = checkHighRiskMirrorTarget(p, true)
        expect(res.blocked, `Expected Windows path "${p}" to be blocked`).toBe(true)
        expect(res.reason).toBeTruthy()
      }
    })

    it('allows safe Windows project subdirectories', () => {
      const allowedCases = [
        'D:\\work\\proj',
        'C:\\Users\\alice\\projects\\nexterm',
        'E:\\sync\\output',
        'D:/workspace/demo'
      ]
      for (const p of allowedCases) {
        const res = checkHighRiskMirrorTarget(p, true)
        expect(res.blocked, `Expected Windows path "${p}" to be allowed`).toBe(false)
      }
    })
  })

  describe('checkHighRiskMirrorTarget (Linux)', () => {
    it('blocks root, home roots, system roots, and relative paths', () => {
      const blockedCases = [
        '/',
        '/home',
        '/home/',
        '/root',
        '~',
        '~/',
        '/etc',
        '/usr',
        '/var',
        '/bin',
        '/sbin',
        '/tmp',
        '.',
        '..',
        ''
      ]
      for (const p of blockedCases) {
        const res = checkHighRiskMirrorTarget(p, false)
        expect(res.blocked, `Expected Linux path "${p}" to be blocked`).toBe(true)
        expect(res.reason).toBeTruthy()
      }
    })

    it('allows safe Linux project subdirectories', () => {
      const allowedCases = [
        '/home/nvidia/app',
        '/opt/my-service/dist',
        '/var/www/site',
        '~/workspace/demo'
      ]
      for (const p of allowedCases) {
        const res = checkHighRiskMirrorTarget(p, false)
        expect(res.blocked, `Expected Linux path "${p}" to be allowed`).toBe(false)
      }
    })
  })

  describe('validateSyncItemSafety', () => {
    it('enforces high-risk checks only on DST in mirror mode', () => {
      expect(
        validateSyncItemSafety({
          direction: 'remote-to-local',
          mode: 'mirror',
          remotePath: '/home/nvidia/app',
          localPath: 'C:\\'
        }).blocked
      ).toBe(true)

      expect(
        validateSyncItemSafety({
          direction: 'local-to-remote',
          mode: 'mirror',
          remotePath: '/home',
          localPath: 'D:\\work\\proj'
        }).blocked
      ).toBe(true)

      // Copy mode is allowed even if target is a root-like path
      expect(
        validateSyncItemSafety({
          direction: 'remote-to-local',
          mode: 'copy',
          remotePath: '/home/nvidia/app',
          localPath: 'C:\\Users\\alice'
        }).blocked
      ).toBe(false)
    })
  })

  describe('pathsConflict', () => {
    it('detects identical and parent/child paths on Windows (case-insensitive)', () => {
      expect(pathsConflict('D:\\Work\\Proj', 'd:/work/proj/', true)).toBe(true)
      expect(pathsConflict('D:\\Work\\Proj', 'D:\\work\\proj\\sub', true)).toBe(true)
      expect(pathsConflict('D:\\Work\\Proj\\sub', 'd:\\work\\proj', true)).toBe(true)
      expect(pathsConflict('C:\\', 'C:\\work\\proj', true)).toBe(true)
    })

    it('detects identical and parent/child paths on Linux', () => {
      expect(pathsConflict('/home/dev/app', '/home/dev/app/', false)).toBe(true)
      expect(pathsConflict('/home/dev/app', '/home/dev/app/dist', false)).toBe(true)
      expect(pathsConflict('/home/dev/app/dist', '/home/dev/app', false)).toBe(true)
    })

    it('allows sibling and disjoint paths', () => {
      expect(pathsConflict('D:\\work\\app', 'D:\\work\\app2', true)).toBe(false)
      expect(pathsConflict('D:\\work\\a', 'D:\\work\\b', true)).toBe(false)
      expect(pathsConflict('/home/dev/app', '/home/dev/app2', false)).toBe(false)
      expect(pathsConflict('/home/dev/a', '/home/dev/b', false)).toBe(false)
    })
  })
})
