import { describe, expect, it } from 'vitest'
import type { SshConfigHostEntry } from '@shared/types'
import {
  getSshImportInput,
  isConcreteSshHost,
  isSshDestination,
  matchesSshConfigEntry,
  parseSshPort
} from '../src/renderer/src/components/sshConfigForm'
import { en } from '../src/renderer/src/i18n/en'
import { zhCN } from '../src/renderer/src/i18n/zh-CN'
import { translate } from '../src/renderer/src/i18n'

const entry: SshConfigHostEntry = {
  blockIndex: 0,
  fileVersion: 'test-version',
  host: 'edge',
  hostName: '  edge.example.test ',
  user: ' ops ',
  port: 2222,
  identityFile: ' ~/.ssh/key with spaces ',
  isManagedCompatible: true,
  rawLineStart: 4,
  rawLineEnd: 9
}

describe('SSH config import', () => {
  it('maps the five visible fields without including backend defaults or NexTerm credentials', () => {
    expect(getSshImportInput(entry)).toEqual({
      name: 'edge',
      primaryHost: 'edge.example.test',
      username: 'ops',
      port: 2222,
      privateKeyPath: '~/.ssh/key with spaces'
    })
  })

  it('uses Host as the default destination and leaves Port, timeout and password settings to Rust', () => {
    expect(getSshImportInput({ ...entry, hostName: ' ', port: undefined, identityFile: ' ' })).toEqual({
      name: 'edge',
      primaryHost: 'edge',
      username: 'ops'
    })
  })

  it('excludes entries without a concrete Host or explicit User', () => {
    for (const unsupported of [
      { ...entry, host: '*.example.test' },
      { ...entry, user: undefined },
      { ...entry, user: '  ' },
      { ...entry, isManagedCompatible: false }
    ]) {
      expect(getSshImportInput(unsupported)).toBeNull()
    }
  })

  it('searches all five config fields', () => {
    for (const query of ['edge', 'example.test', 'ops', '2222', 'key with spaces']) {
      expect(matchesSshConfigEntry(entry, query)).toBe(true)
    }
    expect(matchesSshConfigEntry(entry, 'backup')).toBe(false)
  })
})

describe('SSH config form validation', () => {
  it('accepts one concrete Host and an IPv6 destination', () => {
    expect(isConcreteSshHost('edge-01')).toBe(true)
    expect(isSshDestination('2001:db8::1')).toBe(true)
    expect(isSshDestination('ops')).toBe(true)
  })

  it('rejects multiple aliases, wildcards, control characters and invalid direct destinations', () => {
    for (const host of ['', 'a b', '*.test', 'host?', '!test', 'a\u0000b']) {
      expect(isConcreteSshHost(host)).toBe(false)
    }
    for (const destination of ['', '-test', 'ops@node', 'a b', 'a\u0000b']) {
      expect(isSshDestination(destination)).toBe(false)
    }
  })

  it.each(['', '0', '22.5', '65536', 'abc'])('rejects Port %j', (value) => {
    expect(parseSshPort(value)).toBeUndefined()
  })

  it('accepts both valid Port boundaries', () => {
    expect(parseSshPort('1')).toBe(1)
    expect(parseSshPort('65535')).toBe(65535)
  })
})

describe('SSH translations', () => {
  it('keeps the English and Chinese keys aligned and uses exact OpenSSH field labels', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort())
    const labels = {
      'serverModal.remark': 'Host',
      'serverModal.primaryHost': 'HostName',
      'serverModal.backupHost': 'SubHostName',
      'serverModal.username': 'User',
      'serverModal.port': 'Port',
      'serverModal.privateKey': 'IdentityFile'
    }
    expect(en).toMatchObject(labels)
    expect(zhCN).toMatchObject(labels)
  })

  it('preserves dollar characters when formatting an SSH config path', () => {
    const path = 'C:\\SSH\\$&\\config'
    expect(translate('en', 'sshSync.overwriteBody', { host: 'edge', path })).toContain(path)
  })
})
