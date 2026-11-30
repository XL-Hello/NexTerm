import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TerminalTabInfo } from '@shared/types'
import { ConfigStore } from '../src/main/services/configStore'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import { TerminalManager } from '../src/main/services/terminalManager'
import { MockSshServer } from './helpers/mockSshServer'

function waitForOutput(
  outputs: Map<string, string>,
  terminalManager: TerminalManager,
  tabId: string,
  expectedSubstring: string,
  timeoutMs = 5000
): Promise<string> {
  const existing = outputs.get(tabId) ?? ''
  if (existing.includes(expectedSubstring)) {
    return Promise.resolve(existing)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('terminalData', listener)
      reject(
        new Error(
          `Timed out waiting for "${expectedSubstring}" in tab ${tabId}; got: ${JSON.stringify(
            outputs.get(tabId) ?? ''
          )}`
        )
      )
    }, timeoutMs)
    const listener = (payload: { tabId: string; data: string }) => {
      if (payload.tabId === tabId && (outputs.get(tabId) ?? '').includes(expectedSubstring)) {
        clearTimeout(timer)
        terminalManager.off('terminalData', listener)
        resolve(outputs.get(tabId) ?? '')
      }
    }
    terminalManager.on('terminalData', listener)
  })
}

function waitForTabStatus(
  terminalManager: TerminalManager,
  serverId: string,
  tabId: string,
  status: TerminalTabInfo['status'],
  timeoutMs = 5000
): Promise<TerminalTabInfo> {
  const found = terminalManager.getTabs(serverId).find((t) => t.id === tabId)
  if (found && found.status === status) {
    return Promise.resolve(found)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('tabChanged', listener)
      reject(new Error(`Timed out waiting for tab ${tabId} to become "${status}"`))
    }, timeoutMs)
    const listener = (tab: TerminalTabInfo) => {
      if (tab.id === tabId && tab.status === status) {
        clearTimeout(timer)
        terminalManager.off('tabChanged', listener)
        resolve(tab)
      }
    }
    terminalManager.on('tabChanged', listener)
  })
}

describe('TerminalManager (multi-tab PTY, presets, rename/resize/close, drop & auto-reopen)', () => {
  let tmpDir: string
  let remoteRoot: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let terminalManager: TerminalManager
  let mockServer: MockSshServer
  let serverId: string
  let outputs: Map<string, string>

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-term-'))
    remoteRoot = path.join(tmpDir, 'remote')
    fs.mkdirSync(path.join(remoteRoot, 'work/app'), { recursive: true })

    mockServer = new MockSshServer({
      host: '127.0.0.1',
      username: 'termuser',
      password: 'termpw',
      rootDir: remoteRoot
    })
    const port = await mockServer.start()

    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    terminalManager = new TerminalManager(configStore, sshManager)

    outputs = new Map<string, string>()
    terminalManager.on('terminalData', (payload: { tabId: string; data: string }) => {
      outputs.set(payload.tabId, (outputs.get(payload.tabId) ?? '') + payload.data)
    })

    const profile = configStore.saveServer({
      name: 'Term Box',
      primaryHost: '127.0.0.1',
      port,
      timeoutSec: 3,
      username: 'termuser',
      rememberPassword: true,
      password: 'termpw'
    })
    serverId = profile.id
    const status = await sshManager.connect(serverId)
    expect(status.state).toBe('connected')
  })

  afterEach(async () => {
    terminalManager.disposeAll()
    sshManager.disposeAll()
    await mockServer.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('routes I/O independently across multiple tabs on the same server', async () => {
    const tab1 = await terminalManager.createTab({ serverId, title: 'Tab One' })
    const tab2 = await terminalManager.createTab({ serverId, title: 'Tab Two' })

    expect(terminalManager.getTabs(serverId)).toHaveLength(2)

    terminalManager.write(tab1.id, 'echo TAB1_UNIQUE\n')
    terminalManager.write(tab2.id, 'echo TAB2_UNIQUE\n')

    const out1 = await waitForOutput(outputs, terminalManager, tab1.id, 'TAB1_UNIQUE')
    const out2 = await waitForOutput(outputs, terminalManager, tab2.id, 'TAB2_UNIQUE')

    expect(out1).toContain('TAB1_UNIQUE')
    expect(out1).not.toContain('TAB2_UNIQUE')
    expect(out2).toContain('TAB2_UNIQUE')
    expect(out2).not.toContain('TAB1_UNIQUE')
  })

  it('changes into existing remotePath preset and warns + falls back to ~ when missing', async () => {
    const existingTab = await terminalManager.createTab({
      serverId,
      title: 'App Dir',
      remotePath: '/work/app'
    })
    terminalManager.write(existingTab.id, 'pwd\n')
    const existingOut = await waitForOutput(outputs, terminalManager, existingTab.id, '/work/app')
    expect(existingOut).toContain('/work/app')

    const missingTab = await terminalManager.createTab({
      serverId,
      title: 'Missing Dir',
      remotePath: '/nonexistent/path'
    })
    const warnOut = await waitForOutput(outputs, terminalManager, missingTab.id, '[WARN]')
    expect(warnOut).toContain('/nonexistent/path')

    terminalManager.write(missingTab.id, 'pwd\n')
    const pwdOut = await waitForOutput(outputs, terminalManager, missingTab.id, '~\r\n')
    expect(pwdOut).toContain('~')
  })

  it('supports renaming, resizing, and closing tabs', async () => {
    const tab = await terminalManager.createTab({ serverId, title: 'Initial' })

    const renamed = terminalManager.renameTab(tab.id, 'Renamed Shell')
    expect(renamed.title).toBe('Renamed Shell')
    expect(terminalManager.getTabs(serverId)[0].title).toBe('Renamed Shell')

    terminalManager.resize(tab.id, 132, 42)
    // Wait briefly for SSH window-change packet to reach server
    await new Promise((r) => setTimeout(r, 150))
    expect(mockServer.windowResizes.some((w) => w.cols === 132 && w.rows === 42)).toBe(true)

    let closedId: string | undefined
    terminalManager.once('tabClosed', (p: { tabId: string }) => {
      closedId = p.tabId
    })
    terminalManager.closeTab(tab.id)
    expect(closedId).toBe(tab.id)
    expect(terminalManager.getTabs(serverId)).toHaveLength(0)
  })

  it('marks tab interrupted on unexpected drop and auto-reopens preserving id and title on reconnect', async () => {
    const tab = await terminalManager.createTab({
      serverId,
      title: 'Persistent Shell',
      remotePath: '/work/app'
    })

    const interruptedWait = waitForTabStatus(terminalManager, serverId, tab.id, 'interrupted')
    mockServer.forceDropConnections()
    await interruptedWait

    const dropOut = await waitForOutput(outputs, terminalManager, tab.id, '[连接已断开')
    expect(dropOut).toContain('[连接已断开')

    const reopenedWait = waitForTabStatus(terminalManager, serverId, tab.id, 'running')
    const reconnected = await sshManager.connect(serverId)
    expect(reconnected.state).toBe('connected')
    const reopened = await reopenedWait

    expect(reopened.id).toBe(tab.id)
    expect(reopened.title).toBe('Persistent Shell')
    expect(reopened.status).toBe('running')

    terminalManager.write(tab.id, 'echo BACK_ONLINE\n')
    const afterOut = await waitForOutput(outputs, terminalManager, tab.id, 'BACK_ONLINE')
    expect(afterOut).toContain('BACK_ONLINE')
  })
})
