import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, expect, it } from 'vitest'
import { ConfigStore } from '../src/main/services/configStore'
import {
  MacLookupService,
  expandCidrsToTargets,
  formatMacColon,
  normalizeMacAddress
} from '../src/main/services/macLookupService'
import type { MacLookupProgress } from '@shared/types'

describe('macLookupService (v1.0.1 CHG-02)', () => {
  it('validates and normalizes colon, hyphen, and plain 12-hex MAC formats', () => {
    expect(normalizeMacAddress('14:78:30:1e:46:86')).toBe('1478301E4686')
    expect(normalizeMacAddress(' 14-78-30-1E-46-86 ')).toBe('1478301E4686')
    expect(normalizeMacAddress('1478301e4686')).toBe('1478301E4686')
    expect(formatMacColon('1478301E4686')).toBe('14:78:30:1E:46:86')

    expect(normalizeMacAddress('')).toBeNull()
    expect(normalizeMacAddress('14:78:30:1e:46')).toBeNull()
    expect(normalizeMacAddress('ZZ:78:30:1e:46:86')).toBeNull()
    expect(normalizeMacAddress('14:78:30:1e:46:86:00')).toBeNull()
  })

  it('expands CIDRs, excludes local IPs, and skips oversized subnets (> 4096 hosts)', () => {
    const { targets, skippedCidrs } = expandCidrsToTargets(
      ['192.168.10.5/29', '169.254.1.2/16'],
      ['192.168.10.5'],
      4096
    )
    expect(skippedCidrs).toEqual(['169.254.1.2/16'])
    // /29 network 192.168.10.0 -> usable .1 .. .6, minus local .5 => 5 hosts
    expect(targets).toEqual([
      '192.168.10.1',
      '192.168.10.2',
      '192.168.10.3',
      '192.168.10.4',
      '192.168.10.6'
    ])
  })

  it('rejects invalid MAC immediately without invoking runner', async () => {
    let called = false
    const svc = new MacLookupService(async () => {
      called = true
      return { ok: true }
    })
    const res = await svc.findIpByMac('not-a-mac')
    expect(res.ok).toBe(false)
    expect(called).toBe(false)
  })

  it('emits progress events and returns matches from runner', async () => {
    const events: MacLookupProgress[] = []
    const svc = new MacLookupService(async (ctx) => {
      ctx.onProgress({ stage: 'cache', message: '正在查询本机 ARP 缓存...', percent: 5 })
      ctx.onProgress({ stage: 'scan', message: '正在扫描物理网卡网段 (64/254)...', percent: 35 })
      return {
        ok: true,
        data: {
          mac: ctx.displayMac,
          matches: [
            {
              ip: '192.168.2.88',
              mac: ctx.displayMac,
              interfaceIndex: 12,
              interfaceAlias: '以太网',
              state: 'Reachable'
            }
          ],
          fromCache: false,
          elapsedMs: 420,
          scannedHosts: 64
        }
      }
    })
    svc.on('progress', (p: MacLookupProgress) => events.push(p))

    const res = await svc.findIpByMac('14-78-30-1e-46-86')
    expect(res.ok).toBe(true)
    expect(res.data?.mac).toBe('14:78:30:1E:46:86')
    expect(res.data?.matches[0].ip).toBe('192.168.2.88')
    expect(events).toHaveLength(2)
  })

  it('cancels an in-flight lookup cleanly via AbortSignal', async () => {
    const svc = new MacLookupService(
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve({ ok: false, error: '已取消查询' })
          })
        })
    )

    const promise = svc.findIpByMac('14:78:30:1e:46:86')
    svc.cancel()
    const res = await promise
    expect(res.ok).toBe(false)
    expect(res.error).toContain('取消')
  })

  it('persists optional macAddress in ConfigStore and clears it when saved blank', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-v101-'))
    try {
      const store = new ConfigStore(tmpDir)
      const saved = store.saveServer({
        name: 'Orin',
        primaryHost: '192.168.2.68',
        macAddress: '14:78:30:1e:46:86',
        port: 22,
        timeoutSec: 3,
        username: 'nvidia',
        rememberPassword: false
      })
      expect(saved.macAddress).toBe('14:78:30:1e:46:86')

      // Reload from disk to verify persistence
      const reloaded = new ConfigStore(tmpDir)
      expect(reloaded.getServer(saved.id)?.macAddress).toBe('14:78:30:1e:46:86')

      // Clear when blank
      const cleared = reloaded.saveServer({
        id: saved.id,
        name: 'Orin',
        primaryHost: '192.168.2.68',
        macAddress: '   ',
        port: 22,
        timeoutSec: 3,
        username: 'nvidia',
        rememberPassword: false
      })
      expect(cleared.macAddress).toBeUndefined()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
